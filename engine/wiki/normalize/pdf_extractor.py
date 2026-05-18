from __future__ import annotations
"""
pdf_extractor.py – 智能 PDF → Markdown 核心引擎

特性：
  • 三级诊断：元数据预判 → 页面采样 → 综合分级（T1/T1+/T2/T3）
  • 三轨路由：text_direct / text_llm / image_ocr
  • 并发 OCR：image_workers=3，text_llm_workers=6
  • 上下文 OCR Prompt：注入文档标题 + 前后页摘要，提升识别语义
  • 可独立调用，也被 compile.py 调用
"""

import base64
import logging
import re
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Callable, Iterator

log = logging.getLogger(__name__)

# ── 并发配置 ──────────────────────────────────────────────────────
_TEXT_LLM_WORKERS  = 6
_IMAGE_OCR_WORKERS = 3
_LLM_RETRY_BASE    = 2.0
_LLM_MAX_RETRIES   = 4

# ── 分级阈值 ──────────────────────────────────────────────────────
_TEXT_DIRECT_CHARS = 120   # ≥120 字符 → text_direct
_TEXT_LLM_CHARS    = 30    # 30-119 字符 → text_llm（稀疏页）
# <30 字符 → image_ocr

# 元数据关键字：演示/设计型工具
_PRESENTATION_KEYWORDS = (
    "powerpoint", "keynote", "indesign", "canva", "illustrator",
    "photoshop", "sketch", "figma", "affinity", "coreldraw",
    "wps presentation", "金山", "幻灯片",
)
_SCAN_KEYWORDS = (
    "scansoft", "nuance", "acrobat scan", "scanner", "scan",
    "paperport", "finescanner",
)


# ════════════════════════════════════════════════════════════════
# 工具函数
# ════════════════════════════════════════════════════════════════

_MAX_OCR_PIXELS = 30_000_000   # safe below typical 36 MP API limit

def _compress_image(png_bytes: bytes, max_dim: int = 2200, quality: int = 85) -> tuple[str, str]:
    """PNG bytes → JPEG base64 + ext（失败回退 PNG）。
    Enforces both max_dim (largest side) and _MAX_OCR_PIXELS (total pixel budget).
    """
    try:
        import io
        from PIL import Image
        img = Image.open(io.BytesIO(png_bytes))
        w, h = img.width, img.height
        scale = 1.0
        if max(w, h) > max_dim:
            scale = min(scale, max_dim / max(w, h))
        if w * h * scale * scale > _MAX_OCR_PIXELS:
            scale = min(scale, (_MAX_OCR_PIXELS / (w * h)) ** 0.5)
        if scale < 1.0:
            img = img.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
        if img.mode != "RGB":
            img = img.convert("RGB")
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=quality, optimize=True)
        return base64.b64encode(buf.getvalue()).decode(), "jpeg"
    except Exception as e:
        log.debug(f"[pdf_extractor] Pillow 压缩失败，回退 PNG: {e}")
        return base64.b64encode(png_bytes).decode(), "png"


def _llm_retry(call_fn: Callable, max_retries: int = _LLM_MAX_RETRIES):
    """指数退避重试：覆盖 429 限速 + 连接错误。"""
    for attempt in range(max_retries + 1):
        try:
            return call_fn()
        except Exception as e:
            err = str(e).lower()
            is_rate = any(k in err for k in (
                "ratelimit", "rate_limit", "rate limit", "toomanyrequests",
                "requestbursttoofast", "429",
            ))
            is_conn = any(k in err for k in (
                "connection", "apiconnection", "timeout", "timed out",
                "network", "socket", "broken pipe",
            ))
            if (is_rate or is_conn) and attempt < max_retries:
                wait = (_LLM_RETRY_BASE ** attempt) + 0.5
                reason = "限速" if is_rate else "连接错误"
                log.warning(f"[pdf_extractor] {reason}，{wait:.1f}s 后重试 #{attempt+1}")
                time.sleep(wait)
            else:
                raise


def _fitz_page_to_md(page_obj) -> str:
    """
    PyMuPDF 页面 → Markdown，零 LLM，保留所有文字。
    优先：get_text("markdown") → 启发式字号检测 → 纯文本。
    """
    import fitz
    from collections import Counter

    # 1. 原生 Markdown（PyMuPDF ≥ 1.24）
    try:
        md = page_obj.get_text("markdown")
        if md and len(md.strip()) > 20:
            return md.strip()
    except Exception:
        pass

    # 2. 启发式：字号检测 + 表格
    try:
        blocks = page_obj.get_text("dict", sort=True).get("blocks", [])
        table_rects, table_mds = [], []
        try:
            for tab in page_obj.find_tables().tables:
                table_rects.append(fitz.Rect(tab.bbox))
                rows = tab.extract()
                lines = []
                for i, row in enumerate(rows):
                    cells = [(str(c) if c else "").strip().replace("\n", " ") for c in row]
                    lines.append("| " + " | ".join(cells) + " |")
                    if i == 0:
                        lines.append("|" + "|".join([" --- "] * len(cells)) + "|")
                table_mds.append("\n".join(lines))
        except Exception:
            pass

        def _in_table(bbox):
            r = fitz.Rect(bbox)
            return any(r.intersects(tr) for tr in table_rects)

        span_sizes = []
        for b in blocks:
            if b.get("type") != 0 or _in_table(b.get("bbox", [0, 0, 0, 0])):
                continue
            for line in b.get("lines", []):
                for span in line.get("spans", []):
                    sz = span.get("size", 0)
                    if sz > 0:
                        span_sizes.append(round(sz, 1))
        body_sz = Counter(span_sizes).most_common(1)[0][0] if span_sizes else 11.0

        items = []
        for tr, tmd in zip(table_rects, table_mds):
            items.append((tr.y0, tmd))
        for b in blocks:
            if b.get("type") != 0:
                continue
            bbox = b.get("bbox", [0, 0, 0, 0])
            if _in_table(bbox):
                continue
            block_lines = []
            for line in b.get("lines", []):
                spans = [s for s in line.get("spans", []) if s.get("text", "").strip()]
                if not spans:
                    continue
                max_sz  = max(s.get("size", body_sz) for s in spans)
                is_bold = any(s.get("flags", 0) & (1 << 4) for s in spans)
                raw_txt = "".join(s.get("text", "") for s in spans).strip()
                if not raw_txt:
                    continue
                ratio = max_sz / body_sz if body_sz else 1.0
                if   ratio >= 1.5:                     block_lines.append(f"# {raw_txt}")
                elif ratio >= 1.3:                     block_lines.append(f"## {raw_txt}")
                elif ratio >= 1.1:                     block_lines.append(f"### {raw_txt}")
                elif is_bold and len(raw_txt) < 100:   block_lines.append(f"**{raw_txt}**")
                else:                                  block_lines.append(raw_txt)
            if block_lines:
                items.append((bbox[1], "\n".join(block_lines)))
        items.sort(key=lambda x: x[0])
        result = "\n\n".join(txt for _, txt in items)
        if result.strip():
            return result.strip()
    except Exception:
        pass

    # 3. 兜底
    return page_obj.get_text().strip()


# ════════════════════════════════════════════════════════════════
# 分级诊断
# ════════════════════════════════════════════════════════════════

class PdfProfile:
    """PDF 文档属性分析结果。"""

    def __init__(self, total: int, page_profiles: list[dict],
                 meta_hint: str, tier: str, sub_tier: str):
        self.total         = total          # 总页数
        self.page_profiles = page_profiles  # [{page:int, text_chars:int, mode:str}]
        self.meta_hint     = meta_hint      # "presentation" | "scan" | "doc" | "unknown"
        self.tier          = tier           # "T1" | "T1+" | "T2" | "T3"
        self.sub_tier      = sub_tier       # 人类可读标签

    @property
    def image_pages(self) -> int:
        return sum(1 for p in self.page_profiles if p["mode"] == "image")

    @property
    def text_pages(self) -> int:
        return sum(1 for p in self.page_profiles if p["mode"] != "image")

    def __repr__(self) -> str:
        return (f"PdfProfile({self.sub_tier}, {self.total}页, "
                f"图片{self.image_pages}/{self.total})")


def classify_pdf(fp: Path | None = None, pdf_bytes: bytes | None = None) -> PdfProfile:
    """
    三级诊断 → 返回 PdfProfile。
    fp 或 pdf_bytes 二选一。
    """
    import fitz

    if fp is not None:
        doc = fitz.open(str(fp))
    else:
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")

    total = len(doc)

    # ── 第一级：元数据预判 ─────────────────────────────────────
    meta = doc.metadata or {}
    creator  = (meta.get("creator",  "") or "").lower()
    producer = (meta.get("producer", "") or "").lower()
    meta_str = creator + " " + producer

    if any(k in meta_str for k in _PRESENTATION_KEYWORDS):
        meta_hint = "presentation"
    elif any(k in meta_str for k in _SCAN_KEYWORDS):
        meta_hint = "scan"
    elif creator or producer:
        meta_hint = "doc"
    else:
        meta_hint = "unknown"

    # 页面方向：横版占比 > 60% 也是演示型信号
    landscape_cnt = sum(1 for pg in doc if pg.rect.width > pg.rect.height)
    if landscape_cnt / max(total, 1) > 0.6 and meta_hint != "scan":
        if meta_hint != "presentation":
            meta_hint = "presentation"

    # ── 第二级：全页扫描（字符数 + 图片覆盖率） ─────────────────
    page_profiles: list[dict] = []
    for i, pg in enumerate(doc):
        txt_chars  = len(pg.get_text("text").strip())
        img_list   = pg.get_images(full=False)
        page_rect  = pg.rect
        page_area  = page_rect.width * page_rect.height or 1.0

        # 图片覆盖率
        img_area = 0.0
        for img in img_list:
            try:
                rects = pg.get_image_rects(img[0])
                for r in rects:
                    img_area += abs(fitz.Rect(r).get_area())
            except Exception:
                img_area += page_area * 0.5  # 估算
        img_coverage = min(img_area / page_area, 1.0)

        # 单页模式初判
        if txt_chars >= _TEXT_DIRECT_CHARS:
            mode = "text_direct"
        elif txt_chars >= _TEXT_LLM_CHARS:
            mode = "text_llm"
        else:
            mode = "image"

        page_profiles.append({
            "page":         i + 1,
            "text_chars":   txt_chars,
            "img_coverage": img_coverage,
            "mode":         mode,
        })

    doc.close()

    # ── 第三级：综合分级 ──────────────────────────────────────────
    image_cnt  = sum(1 for p in page_profiles if p["mode"] == "image")
    direct_cnt = sum(1 for p in page_profiles if p["mode"] == "text_direct")
    image_ratio = image_cnt / max(total, 1)
    text_ratio  = direct_cnt / max(total, 1)

    # 元数据强信号：presentation/scan → 直接升级
    if meta_hint in ("presentation", "scan") and image_ratio > 0.3:
        # 即使有些页有少量文字，也强制全部走 OCR
        for p in page_profiles:
            if p["text_chars"] < _TEXT_DIRECT_CHARS:
                p["mode"] = "image"
        image_cnt   = sum(1 for p in page_profiles if p["mode"] == "image")
        image_ratio = image_cnt / max(total, 1)

    if image_ratio >= 0.9:
        tier, sub_tier = "T3", "T3 扫描件/全图型"
    elif image_ratio >= 0.4:
        tier, sub_tier = "T2", "T2 图密混合型"
    elif text_ratio < 0.5:
        tier, sub_tier = "T1+", "T1+ 混合型"
    else:
        tier, sub_tier = "T1", "T1 文字型"

    return PdfProfile(
        total=total,
        page_profiles=page_profiles,
        meta_hint=meta_hint,
        tier=tier,
        sub_tier=sub_tier,
    )


# ════════════════════════════════════════════════════════════════
# 提取核心
# ════════════════════════════════════════════════════════════════

_OCR_SYS_PROMPT = (
    "你是专业文档 OCR 专家。识别图片中全部文字，输出要求：\n"
    "1. 原封不动输出所有可见文字，不遗漏任何内容\n"
    "2. 识别文档结构，添加对应 Markdown 标记（标题用 #/##/###）\n"
    "3. 若有表格，转换为 Markdown 表格，文字完全不变\n"
    "4. 段落间添加空行\n"
    "5. 不添加任何自己的描述或解释\n"
    "6. 直接输出 Markdown，不加代码块标记"
)

_FMT_SYS_PROMPT = (
    "你是文档格式化专家，严格保留原文所有字符，"
    "只添加 Markdown 标题/列表/加粗等结构标记，不增减任何字符。"
)


def _build_ocr_prompt(doc_title: str, page_num: int, total: int,
                      prev_snippet: str = "", next_snippet: str = "") -> str:
    """构建带文档上下文的 OCR Prompt。"""
    parts = [
        f"文档标题：《{doc_title}》",
        f"当前页：第 {page_num}/{total} 页",
    ]
    if prev_snippet:
        parts.append(f"前页摘要（供上下文参考）：{prev_snippet[:120]}")
    if next_snippet:
        parts.append(f"后页摘要（供上下文参考）：{next_snippet[:120]}")
    parts.append("")
    parts.append(_OCR_SYS_PROMPT)
    return "\n".join(parts)


def extract_pdf_full(
    fp: Path | None = None,
    pdf_bytes: bytes | None = None,
    doc_title: str = "",
    ocr_client=None,
    ocr_model: str | None = None,
    llm_client=None,
    llm_model: str | None = None,
    log_fn: Callable[[str], None] | None = None,
    progress_fn: Callable[[int, int, str], None] | None = None,
    event_fn: Callable[[dict], None] | None = None,
    force_tier: str | None = None,
) -> str:
    """
    主入口：PDF → Markdown 全流程。

    参数：
        fp / pdf_bytes     — 文件路径或字节（二选一）
        doc_title          — 文档标题，注入 OCR Prompt 以增强语义
        ocr_client         — 多模态 LLM 客户端（用于图片页 OCR）
        ocr_model          — 多模态模型名
        llm_client         — 文本 LLM 客户端（用于 text_llm 格式化，可与 ocr_client 相同）
        llm_model          — 文本模型名
        log_fn             — 日志回调 fn(msg:str)
        progress_fn        — 进度回调 fn(done:int, total:int, mode:str)
        event_fn           — SSE 事件回调 fn(event:dict)，用于实时推送页级进度
        force_tier         — 手动强制分级："T1"/"T2"/"T3"（None=自动检测）
                             T1=文字型（自动路由）T2=图密型（降低文字阈值）T3=全图/扫描件（全部 OCR）

    返回完整 Markdown 字符串。
    """
    import fitz

    def _log(msg: str):
        if log_fn:
            log_fn(msg)
        log.info(f"[pdf_extractor] {msg}")

    def _emit(ev: dict):
        if event_fn:
            try:
                event_fn(ev)
            except Exception:
                pass

    if fp is not None:
        _title = doc_title or fp.stem
        doc = fitz.open(str(fp))
    else:
        _title = doc_title or "文档"
        doc = fitz.open(stream=pdf_bytes, filetype="pdf")

    try:
        # ── 分级诊断 ──────────────────────────────────────────────
        total = len(doc)
        _log(f"PDF 共 {total} 页，开始分类分析…")

        meta  = doc.metadata or {}
        creator  = (meta.get("creator",  "") or "").lower()
        producer = (meta.get("producer", "") or "").lower()
        meta_str = creator + " " + producer

        if any(k in meta_str for k in _PRESENTATION_KEYWORDS):
            meta_hint = "presentation"
            _log(f"元数据预判：演示/设计型（Creator: {meta.get('creator','')!r}）")
        elif any(k in meta_str for k in _SCAN_KEYWORDS):
            meta_hint = "scan"
            _log(f"元数据预判：扫描件（Producer: {meta.get('producer','')!r}）")
        else:
            meta_hint = "doc"

        # 页面路由（force_tier 覆盖自动路由）
        if force_tier == "T3":
            _log("⚡ 强制分级 T3：所有页面均走 OCR 识别")
            meta_hint = "scan"   # 借用 scan 路径，统一降低阈值
        elif force_tier == "T2":
            _log("⚡ 强制分级 T2：提升图片页识别率（降低文字阈值）")
            meta_hint = "scan"   # 用 scan 逻辑：只要有图、文字少就进 OCR

        page_data: list[dict] = []  # {page, mode, text, b64, ext}
        for i, pg in enumerate(doc):
            txt = pg.get_text("text").strip()
            txt_chars = len(txt)

            # force_tier=T3：强制全部 OCR
            if force_tier == "T3":
                mode = "image"
            else:
                is_image_page = False
                if meta_hint in ("presentation", "scan"):
                    is_image_page = txt_chars < _TEXT_DIRECT_CHARS
                else:
                    is_image_page = txt_chars < _TEXT_LLM_CHARS

                if not is_image_page and txt_chars < _TEXT_DIRECT_CHARS:
                    mode = "text_llm"
                elif not is_image_page:
                    mode = "text_direct"
                else:
                    mode = "image"

            entry: dict = {"page": i + 1, "mode": mode, "text": txt, "b64": "", "ext": ""}

            if mode == "image" and ocr_client and ocr_model:
                try:
                    # 演示/设计型用更高 DPI 保证清晰度
                    dpi = 180 if meta_hint == "presentation" else 150
                    pix = pg.get_pixmap(dpi=dpi)
                    b64, ext = _compress_image(pix.tobytes("png"))
                    entry["b64"] = b64
                    entry["ext"] = ext
                except Exception as e:
                    _log(f"  第 {i+1} 页截图失败: {e}")

            page_data.append(entry)

        # 预构建文字摘要（供 OCR context 注入）
        text_snippets: list[str] = []
        for entry in page_data:
            if entry["mode"] != "image":
                text_snippets.append(entry["text"][:150])
            else:
                text_snippets.append("")

        image_cnt = sum(1 for p in page_data if p["mode"] == "image")
        direct_cnt = sum(1 for p in page_data if p["mode"] == "text_direct")
        llm_cnt    = sum(1 for p in page_data if p["mode"] == "text_llm")
        text_cnt   = total - image_cnt
        _log(f"路由结果：{text_cnt} 文字页（含 text_llm），{image_cnt} 图片页")

        # ── 发送分级事件 ─────────────────────────────────────────
        # 根据路由结果推断 tier
        image_ratio = image_cnt / max(total, 1)
        if image_ratio >= 0.9:
            _tier = "T3"
        elif image_ratio >= 0.4:
            _tier = "T2"
        elif direct_cnt / max(total, 1) < 0.5:
            _tier = "T1+"
        else:
            _tier = "T1"
        _emit({
            "type": "classify",
            "tier": _tier,
            "meta_hint": meta_hint,
            "total": total,
            "text_pages": text_cnt,
            "image_pages": image_cnt,
            "direct_pages": direct_cnt,
            "llm_pages": llm_cnt,
        })

        # ── 广播所有页面的 page_start ────────────────────────────
        for entry in page_data:
            _emit({"type": "page_start", "page": entry["page"],
                   "mode": entry["mode"], "total": total})

        if image_cnt > 0 and not (ocr_client and ocr_model):
            _log("⚠️ 无 OCR 客户端，图片页将跳过，建议配置多模态模型")

        # ── 并发处理 ──────────────────────────────────────────────
        text_sem  = threading.Semaphore(_TEXT_LLM_WORKERS)
        image_sem = threading.Semaphore(_IMAGE_OCR_WORKERS)

        results: dict[int, str] = {}  # page → markdown

        def _process(entry: dict) -> tuple[int, str]:
            pg_num = entry["page"]
            mode   = entry["mode"]

            if mode == "text_direct":
                # 重新走 smart 提取（支持表格 + 标题）
                import fitz as _fitz
                if fp is not None:
                    _doc = _fitz.open(str(fp))
                else:
                    _doc = _fitz.open(stream=pdf_bytes, filetype="pdf")
                try:
                    content = _fitz_page_to_md(_doc[pg_num - 1])
                finally:
                    _doc.close()
                if not content:
                    content = entry["text"]
                return pg_num, content

            if mode == "text_llm" and llm_client and llm_model:
                prompt = (
                    f"以下是《{_title}》第 {pg_num}/{total} 页的原始文字，"
                    "严格保留所有字符，只添加 Markdown 结构标记。\n\n"
                    f"{entry['text']}"
                )
                with text_sem:
                    resp = _llm_retry(lambda: llm_client.chat.completions.create(
                        model=llm_model,
                        messages=[
                            {"role": "system", "content": _FMT_SYS_PROMPT},
                            {"role": "user",   "content": prompt},
                        ],
                        temperature=0.05, max_tokens=4096,
                    ))
                return pg_num, resp.choices[0].message.content or entry["text"]

            if mode == "text_llm":
                # 无 LLM → 直接返回原文
                return pg_num, entry["text"]

            if mode == "image" and entry["b64"] and ocr_client and ocr_model:
                prev_snip = text_snippets[pg_num - 2] if pg_num >= 2 else ""
                next_snip = text_snippets[pg_num]     if pg_num < total else ""
                ocr_prompt = _build_ocr_prompt(_title, pg_num, total, prev_snip, next_snip)
                img_ext = entry.get("ext", "jpeg") or "jpeg"
                with image_sem:
                    resp = _llm_retry(lambda: ocr_client.chat.completions.create(
                        model=ocr_model,
                        messages=[{"role": "user", "content": [
                            {"type": "image_url",
                             "image_url": {"url": f"data:image/{img_ext};base64,{entry['b64']}"}},
                            {"type": "text", "text": ocr_prompt},
                        ]}],
                        temperature=0.05, max_tokens=4096,
                    ))
                ocr_text = resp.choices[0].message.content or ""
                return pg_num, ocr_text.strip() if ocr_text.strip() else f"[第 {pg_num} 页，OCR 无输出]"

            # 无 OCR 客户端时的降级
            return pg_num, f"[第 {pg_num} 页，图片页，需配置多模态 OCR 模型]"

        # text_direct 立即本地处理
        direct_entries = [e for e in page_data if e["mode"] == "text_direct"]
        async_entries  = [e for e in page_data if e["mode"] != "text_direct"]

        for entry in direct_entries:
            try:
                pn, content = _process(entry)
                results[pn] = content
                _emit({"type": "page_done", "page": pn,
                       "mode": entry["mode"], "chars": len(content), "total": total})
                if progress_fn:
                    progress_fn(len(results), total, "text_direct")
            except Exception as ex:
                results[entry["page"]] = f"[第 {entry['page']} 页提取失败: {ex}]"
                _emit({"type": "page_done", "page": entry["page"],
                       "mode": "error", "chars": 0, "total": total})

        # LLM / OCR 并发
        max_workers = max(_TEXT_LLM_WORKERS, _IMAGE_OCR_WORKERS)
        if async_entries:
            with ThreadPoolExecutor(max_workers=max_workers) as executor:
                future_map = {executor.submit(_process, e): e for e in async_entries}
                for fut in as_completed(future_map):
                    entry = future_map[fut]
                    try:
                        pn, content = fut.result()
                        results[pn] = content
                        _emit({"type": "page_done", "page": pn,
                               "mode": entry["mode"], "chars": len(content), "total": total})
                    except Exception as ex:
                        results[entry["page"]] = f"[第 {entry['page']} 页处理失败: {ex}]"
                        _emit({"type": "page_done", "page": entry["page"],
                               "mode": "error", "chars": 0, "total": total})
                    if progress_fn:
                        progress_fn(len(results), total, entry["mode"])
                    _log(f"  完成第 {entry['page']} 页（{entry['mode']}）")

        _log(f"全部 {total} 页处理完毕")

    finally:
        doc.close()

    # ── 按页码顺序拼装 ─────────────────────────────────────────
    parts = []
    for pg_num in range(1, total + 1):
        content = results.get(pg_num, f"[第 {pg_num} 页，处理失败]").strip()
        if content:
            parts.append(f"## 第 {pg_num} 页\n\n{content}")

    return f"# {_title}\n\n" + "\n\n".join(parts)


# ════════════════════════════════════════════════════════════════
# 轻量版：仅分类（不提取），用于前端展示 PDF 属性
# ════════════════════════════════════════════════════════════════

def describe_pdf(fp: Path | None = None, pdf_bytes: bytes | None = None) -> dict:
    """
    返回 PDF 属性描述字典，供 UI 展示，无 LLM 调用。
    {tier, sub_tier, meta_hint, total, image_pages, text_pages, landscape_ratio}
    """
    try:
        profile = classify_pdf(fp=fp, pdf_bytes=pdf_bytes)
        return {
            "tier":            profile.tier,
            "sub_tier":        profile.sub_tier,
            "meta_hint":       profile.meta_hint,
            "total":           profile.total,
            "image_pages":     profile.image_pages,
            "text_pages":      profile.text_pages,
        }
    except ImportError:
        return {"tier": "unknown", "sub_tier": "PyMuPDF 未安装", "total": 0}
    except Exception as e:
        return {"tier": "unknown", "sub_tier": str(e), "total": 0}
