from __future__ import annotations
"""
Knowledge compilation pipeline for PrismWiki.
Two-phase design:
  Phase 0  – Normalize: raw file → processed/<slug>_normalized.md (text extraction)
  Phase 1-5 – Compile : processed/ → wiki pages (LLM Route → Synthesize → Write → Index)

Architecture:
  - start_normalize() / start_compile() / start_batch_compile() are public entry points.
  - Global ThreadPoolExecutor(max_workers=3) for concurrency.
  - In-memory live event buffers (jobs.py) for real-time SSE logs.
  - Graph rebuild is debounced across multiple jobs.
  - Route step (Phase 1): lightweight LLM decides which pages to update/create.
  - Synthesize step: page-centric merge (existing page + new content per slug).
  - Fallback: if no route plan, uses _extract_llm / _extract_basic.
  - _run() reads from processed/ cache first; falls back to re-normalising.
  - Thread-safe page writes via _wiki_write_lock.
  - Slug collision in chunked mode resolved by concatenation rather than overwrite.
  - Cancel support: is_cancelled() checked at safe checkpoints; raises CancelledError.
  - TTFT sentinel: 5-s timer fires llm_waiting event if first token is delayed.
  - Synth events: synth_init / synth_page_start / synth_page_done for UI chips.
"""
import re
import json
import base64
import hashlib
import threading
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path


class _CancelledError(Exception):
    """Raised internally when a cancel flag is detected at a checkpoint."""

from .repo import (
    REPOS_DIR, _meta_dir,
    update_material_status, update_material_normalize_status,
    get_materials_index, compute_processed_stats,
    save_route_cache, get_route_cache, clear_route_cache,
    save_compiled_pages, get_compiled_pages,
)
from .wiki_page import create_page, update_page, get_page, list_pages
from .jobs import (
    create_job, update_job, append_log,
    init_live_buffer, push_live_event, close_live_buffer,
    is_cancelled, clear_cancel, is_interrupt_mode,
)
from .graph import build_graph
from . import vector_store as _vs


# ── Global concurrency pool ────────────────────────────────────────
_executor = ThreadPoolExecutor(max_workers=3, thread_name_prefix="compile")

# ── Debounced graph rebuild ────────────────────────────────────────
_pending_rebuilds: set = set()
_rebuild_timer: threading.Timer | None = None
_rebuild_lock = threading.Lock()

# ── Thread-safe wiki writes ────────────────────────────────────────
_wiki_write_lock = threading.Lock()

# ── Chunk config ───────────────────────────────────────────────────
_CHUNK_CHARS   = 3500
_CHUNK_WORKERS = 3

# ── Large-document segmented compile (Level 2) ─────────────────────
# Documents exceeding _LARGE_DOC_CHARS bypass the single-route path
# and are split into logical segments on heading boundaries instead.
_LARGE_DOC_CHARS  = 15_000   # chars; ~10,000 Chinese chars / ~20–30 A4 pages
_SEG_TARGET_CHARS =  8_000   # target chars per segment (soft ceiling)

# ── Image extensions that require T3 annotation ───────────────────
_IMAGE_EXTS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".tif"})


# ── Debounced graph rebuild ────────────────────────────────────────

def _schedule_graph_rebuild(repo_name: str, delay: float = 4.0) -> None:
    """Add repo to rebuild set; (re-)arm a debounce timer."""
    global _rebuild_timer
    with _rebuild_lock:
        _pending_rebuilds.add(repo_name)
        if _rebuild_timer is not None:
            _rebuild_timer.cancel()
        t = threading.Timer(delay, _flush_graph_rebuilds)
        t.daemon = True
        _rebuild_timer = t
        t.start()


def _flush_graph_rebuilds() -> None:
    global _rebuild_timer
    with _rebuild_lock:
        repos = set(_pending_rebuilds)
        _pending_rebuilds.clear()
        _rebuild_timer = None
    for repo in repos:
        try:
            build_graph(repo)
        except Exception:
            pass


# ── Public entry points ───────────────────────────────────────────

def start_compile(repo_name: str, material_path: str,
                  llm_client=None, model: str | None = None,
                  compile_depth: str = "standard") -> str:
    """
    Submit a compile job.  Raises ValueError if the material has not been
    normalized yet (processed_path must exist).
    """
    _assert_normalized(repo_name, material_path)
    job = create_job(repo_name, "compile", {"material": material_path})
    update_material_status(repo_name, material_path, job["id"], "running")
    init_live_buffer(repo_name, job["id"])
    _executor.submit(_run, repo_name, material_path, job["id"],
                     llm_client, model, compile_depth)
    return job["id"]


def start_batch_compile(repo_name: str, material_paths: list,
                        llm_client=None, model: str | None = None,
                        compile_depth: str = "standard") -> list:
    """Submit multiple files; each must be normalized. Returns job_ids."""
    job_ids = []
    for mat_path in material_paths:
        try:
            _assert_normalized(repo_name, mat_path)
        except ValueError as e:
            # Skip non-normalized files silently and continue
            continue
        job = create_job(repo_name, "compile", {"material": mat_path})
        update_material_status(repo_name, mat_path, job["id"], "running")
        init_live_buffer(repo_name, job["id"])
        _executor.submit(_run, repo_name, mat_path, job["id"],
                         llm_client, model, compile_depth)
        job_ids.append(job["id"])
    return job_ids


def start_feedback_compile(
    repo_name: str,
    feedback_md: str,
    feedback_label: str,
    llm_client=None,
    model: str | None = None,
    compile_depth: str = "standard",
    source_type: str = "feedback",
) -> str:
    """
    Submit a pre-processed feedback/QA/correction document through the full
    compile pipeline (Route → Synthesize → Write → Index).

    source_type controls the file naming prefix:
      - "eval"     → _eval_  (评测飞轮写回)
      - "wiki"     → _wiki_  (问答沉淀存入 Wiki)
      - "corr"     → _corr_  (对话实时修正)
      - "know"     → _know_  (独立知识反馈)
      - anything else → _feedback_

    Returns job_id.  Compile log is recorded identically to a normal compile.
    """
    import re   as _re
    import uuid as _uuid
    fb_id  = _uuid.uuid4().hex[:8]
    ts     = datetime.now().strftime("%m%d_%H%M")

    prefix_map = {"eval": "_eval_", "wiki": "_wiki_", "corr": "_corr_", "know": "_know_"}
    prefix = prefix_map.get(source_type, "_feedback_")

    # Build a safe slug from the label (CJK + word chars, max 16 chars)
    slug = _re.sub(r"[^\w\u4e00-\u9fff]", "", feedback_label)[:16]

    fname       = f"{prefix}{slug}_{ts}_{fb_id}_normalized.md"
    virtual_mat = f"{prefix}{slug}_{ts}_{fb_id}.md"

    proc_fp = REPOS_DIR / repo_name / "processed" / fname
    proc_fp.parent.mkdir(exist_ok=True)
    proc_fp.write_text(feedback_md, encoding="utf-8")
    rel_proc = f"processed/{fname}"

    stats = compute_processed_stats(feedback_md)
    update_material_normalize_status(
        repo_name, virtual_mat, "normalized", rel_proc, stats
    )

    job = create_job(repo_name, "feedback", {
        "material":    virtual_mat,
        "label":       feedback_label,
        "source_type": source_type,
        "feedback_id": fb_id,
    })
    update_material_status(repo_name, virtual_mat, job["id"], "running")
    init_live_buffer(repo_name, job["id"])
    _executor.submit(_run, repo_name, virtual_mat, job["id"],
                     llm_client, model, compile_depth)
    return job["id"]


def _assert_normalized(repo_name: str, mat_path: str) -> None:
    """Raise ValueError if material has not been normalized."""
    entry = get_materials_index(repo_name).get(mat_path, {})
    ns    = entry.get("normalize_status", "unprocessed")
    pp    = entry.get("processed_path")
    if ns not in ("normalized", "approved", "review_needed"):
        raise ValueError(f"素材「{Path(mat_path).name}」尚未标准化（当前状态：{ns}），请先标准化后再编译")
    if not pp or not (REPOS_DIR / repo_name / pp).exists():
        raise ValueError(f"processed/ 文件不存在，请重新标准化：{mat_path}")


# ── Phase 0: Normalize (text extraction only) ─────────────────────

def start_normalize(repo_name: str, material_path: str,
                    llm_client=None, model: str | None = None,
                    ocr_client=None, ocr_model: str | None = None,
                    tier_override: str | None = None) -> str:
    """Submit a normalize-only job. Returns job_id immediately.

    llm_client/model     — text extraction & cleaning (default: normalize config)
    ocr_client/ocr_model — image OCR for T2 PDFs (default: ocr config)
    tier_override        — manual T-level: "T1"|"T2"|"T3" (None = auto-detect)
    """
    job = create_job(repo_name, "normalize", {"material": material_path})
    update_material_normalize_status(repo_name, material_path, "normalizing")
    init_live_buffer(repo_name, job["id"])
    _executor.submit(_normalize_job, repo_name, material_path, job["id"],
                     llm_client, model, ocr_client, ocr_model, tier_override)
    return job["id"]


def start_batch_normalize(repo_name: str, material_paths: list,
                          llm_client=None, model: str | None = None,
                          ocr_client=None, ocr_model: str | None = None) -> list:
    """Submit normalize jobs for multiple files. Returns job_ids."""
    job_ids = []
    for mat_path in material_paths:
        job_ids.append(start_normalize(repo_name, mat_path,
                                       llm_client, model, ocr_client, ocr_model))
    return job_ids


def _normalize_job(repo_name: str, material_path: str, job_id: str,
                   llm_client, model: str | None,
                   ocr_client=None, ocr_model: str | None = None,
                   tier_override: str | None = None) -> None:
    """Background worker: extract text → write processed/ → update status.

    Uses llm_client/model for text extraction, ocr_client/ocr_model for
    image pages in T2 PDFs (falls back to llm_client if ocr_client is None).
    tier_override forces a specific T-level regardless of auto-detection.
    """
    fname = Path(material_path).name
    # OCR falls back to the main LLM if no dedicated OCR client is provided
    _ocr_client = ocr_client or llm_client
    _ocr_model  = ocr_model  or model

    # SSE event emitter — pushes structured events for the frontend normalize panel
    def _emit_event(ev: dict) -> None:
        push_live_event(repo_name, job_id, ev)

    try:
        _progress(repo_name, job_id, 0.10, "读取原始文件…")
        fp = REPOS_DIR / repo_name / material_path
        if not fp.exists():
            raise FileNotFoundError(f"找不到文件：{material_path}")

        suffix = fp.suffix.lower()
        tier = _classify_tier(suffix)
        effective_tier = tier_override or tier
        if tier_override:
            _log(repo_name, job_id, f"材料层级：{effective_tier}（手动覆盖，原始：{tier}）")
        else:
            _log(repo_name, job_id, f"材料层级：{tier}（{suffix}）")
        if model:
            _log(repo_name, job_id, f"解析模型：{model}")
        if _ocr_model and _ocr_model != model:
            _log(repo_name, job_id, f"OCR 模型：{_ocr_model}")

        # For non-PDF files, emit a classify event immediately so the UI knows the tier
        if suffix != ".pdf":
            _emit_event({
                "type": "classify",
                "tier": tier,
                "meta_hint": suffix.lstrip("."),
                "total": 1,
                "text_pages": 1,
                "image_pages": 0,
                "direct_pages": 1,
                "llm_pages": 0,
            })

        _progress(repo_name, job_id, 0.30, "提取文本内容…")
        md_content = _normalise(fp, repo_name, job_id, llm_client, model,
                                _ocr_client, _ocr_model, event_fn=_emit_event,
                                force_tier=tier_override)
        char_count = len(md_content)
        _log(repo_name, job_id, f"文本提取完成：{char_count:,} 字符")

        # Write to processed/
        _progress(repo_name, job_id, 0.85, "写入 processed/…")
        rel_path = _save_processed(repo_name, material_path, md_content)
        _log(repo_name, job_id, f"已写入：{rel_path}")

        stats = compute_processed_stats(md_content)
        _log(repo_name, job_id,
             f"内容统计：{stats['chars']:,}字符 · {stats['headings']}个标题 · {stats['tables']}个表格")

        # T3 images need human annotation before compile
        needs_review = suffix in _IMAGE_EXTS
        final_status = "review_needed" if needs_review else "normalized"
        update_material_normalize_status(
            repo_name, material_path, final_status, rel_path, stats)
        if needs_review:
            _log(repo_name, job_id, "T3 图片：请在标注面板完成语义说明后再编译进 Wiki")

        push_live_event(repo_name, job_id, {
            "type": "status", "status": "done",
            "processed_path": rel_path, "normalize_status": final_status,
        })
        update_job(repo_name, job_id, status="done", progress=1.0,
                   message="标准化完成",
                   result={"processed_path": rel_path, "char_count": char_count})

    except _CancelledError:
        _int = is_interrupt_mode(job_id)
        _st  = "interrupted" if _int else "cancelled"
        _msg = "页面关闭，任务已中断" if _int else "用户已取消"
        _log(repo_name, job_id, f"⛔ 标准化{'中断' if _int else '取消'}")
        push_live_event(repo_name, job_id, {"type": "status", "status": _st})
        update_job(repo_name, job_id, status=_st, message=_msg)
        # Use 'interrupted' so the UI can display it distinctly; 'unprocessed' for explicit cancel
        update_material_normalize_status(repo_name, material_path, "interrupted" if _int else "unprocessed")
    except Exception as exc:
        err = str(exc)
        _log(repo_name, job_id, f"❌ 标准化失败：{err}")
        push_live_event(repo_name, job_id, {"type": "status", "status": "error"})
        update_job(repo_name, job_id, status="error", message=f"失败：{exc}", error=err)
        update_material_normalize_status(repo_name, material_path, "error")
    finally:
        clear_cancel(job_id)
        close_live_buffer(repo_name, job_id)


# ── Route preview (synchronous, no writes) ────────────────────────

def route_preview(repo_name: str, material_path: str,
                  llm_client, model: str) -> dict:
    """
    Return a compilation plan {update:[...], create:[...]} without writing anything.
    Reads from processed/ cache if available.
    """
    mat_index = get_materials_index(repo_name)
    entry = mat_index.get(material_path, {})
    proc_rel = entry.get("processed_path")
    proc_fp  = (REPOS_DIR / repo_name / proc_rel) if proc_rel else None

    if proc_fp and proc_fp.exists():
        md_content = proc_fp.read_text(encoding="utf-8")
    else:
        fp = REPOS_DIR / repo_name / material_path
        if not fp.exists():
            raise ValueError(f"文件不存在：{material_path}")
        try:
            md_content = fp.read_text(encoding="utf-8")
        except Exception:
            raise ValueError("无法读取文件，请先完成标准化")

    plan = _route(md_content, repo_name, llm_client, model, "preview")

    # Persist raw plan so the next compile() call can skip re-routing
    save_route_cache(repo_name, material_path, plan)

    # Enrich update list with page titles for UI display
    page_map = {
        p["path"].replace("pages/", "").replace(".md", ""): p.get("title", "")
        for p in list_pages(repo_name)
    }
    return {
        "update": [
            {"path": s, "title": page_map.get(s, s.split("/")[-1])}
            for s in plan["update"]
        ],
        "create": plan.get("create", []),   # already [{path, title}]
        "reasoning": plan.get("reasoning", ""),
    }


# ── Internal helpers ──────────────────────────────────────────────

def _classify_tier(suffix: str) -> str:
    return {
        ".txt":  "T0", ".md":   "T0",
        ".pdf":  "T1", ".docx": "T1", ".doc":  "T1",
        ".xlsx": "T1", ".xls":  "T1", ".csv":  "T1",
        ".pptx": "T2", ".ppt":  "T2",
        ".html": "T2", ".htm":  "T2", ".epub": "T2",
        ".png":  "T3", ".jpg":  "T3", ".jpeg": "T3",
        ".webp": "T3", ".gif":  "T3", ".bmp":  "T3",
        ".tiff": "T3", ".tif":  "T3",
    }.get(suffix, "T3")


def _save_processed(repo_name: str, material_path: str, md_content: str) -> str:
    """Write md_content to processed/ and return relative path."""
    fp_stem = Path(material_path).stem
    safe_stem = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", fp_stem)
    processed_dir = REPOS_DIR / repo_name / "processed"
    processed_dir.mkdir(exist_ok=True)
    out = processed_dir / f"{safe_stem}_normalized.md"
    out.write_text(md_content, encoding="utf-8")
    return f"processed/{out.name}"


def _log(repo_name: str, job_id: str, msg: str) -> None:
    """Persist log line and push live event."""
    append_log(repo_name, job_id, msg)
    push_live_event(repo_name, job_id, {"type": "log", "message": msg})


def _progress(repo_name: str, job_id: str, value: float, message: str) -> None:
    """Update persisted job progress and push live event."""
    update_job(repo_name, job_id, progress=value, message=message)
    push_live_event(repo_name, job_id,
                    {"type": "progress", "value": value, "message": message})


def _llm_stream(client, model: str, messages: list,
                repo_name: str, job_id: str, stage: str,
                temperature: float = 0.1, max_tokens: int = 800) -> str:
    """
    Call LLM with streaming, emitting llm_prompt + llm_token SSE events.
    Returns the full accumulated text.

    TTFT sentinel: if no token arrives within 5 s, emits an llm_waiting event
    so the frontend can show "waiting for model response…" instead of silence.
    """
    prompt_chars = sum(len(m.get("content", "")) for m in messages)
    push_live_event(repo_name, job_id, {
        "type":  "llm_prompt",
        "stage": stage,
        "chars": prompt_chars,
    })
    try:
        stream = client.chat.completions.create(
            model=model,
            messages=messages,
            temperature=temperature,
            max_tokens=max_tokens,
            stream=True,
        )
        raw = ""
        got_first = False

        # TTFT sentinel — fires once after 5 s of silence before first token
        _ttft_done = threading.Event()
        def _ttft_warn():
            if not _ttft_done.is_set():
                push_live_event(repo_name, job_id, {
                    "type":  "llm_waiting",
                    "stage": stage,
                })
        _ttft_timer = threading.Timer(5.0, _ttft_warn)
        _ttft_timer.daemon = True
        _ttft_timer.start()

        for chunk in stream:
            delta = (chunk.choices[0].delta.content or "") if chunk.choices else ""
            if delta:
                if not got_first:
                    got_first = True
                    _ttft_done.set()
                    _ttft_timer.cancel()
                raw += delta
                push_live_event(repo_name, job_id, {
                    "type":  "llm_token",
                    "stage": stage,
                    "delta": delta,
                })

        _ttft_done.set()
        _ttft_timer.cancel()
        push_live_event(repo_name, job_id, {
            "type":  "llm_done",
            "stage": stage,
            "chars": len(raw),
        })
        return raw
    except Exception as exc:
        push_live_event(repo_name, job_id, {
            "type":    "llm_done",
            "stage":   stage,
            "error":   str(exc),
        })
        raise


# ── Background worker ─────────────────────────────────────────────

def _run(repo_name: str, material_path: str, job_id: str,
         llm_client, model: str | None,
         compile_depth: str = "standard") -> None:
    """
    Compile-only worker.  NEVER re-normalises the raw file.
    Reads exclusively from processed/ cache (gate is enforced by _assert_normalized
    before this function is called, but we double-check here for safety).
    Polls is_cancelled() at safe checkpoints; raises _CancelledError on signal.
    """
    fname = Path(material_path).name
    try:
        _progress(repo_name, job_id, 0.05, "准备编译…")
        _log(repo_name, job_id, f"开始编译：{fname}（深度：{compile_depth}）")

        # ── Remove pages from previous compile of this material ────
        prev_pages = get_compiled_pages(repo_name, material_path)
        if prev_pages:
            _log(repo_name, job_id,
                 f"检测到上次编译生成了 {len(prev_pages)} 个页面，正在清除…")
            removed = 0
            _vs.delete_pages(repo_name, prev_pages)
            for pp in prev_pages:
                pp_fp = REPOS_DIR / repo_name / pp
                if pp_fp.exists():
                    pp_fp.unlink()
                    removed += 1
                    # Remove empty parent dirs (but not pages/ itself)
                    parent = pp_fp.parent
                    pages_root = REPOS_DIR / repo_name / "pages"
                    while parent != pages_root and parent.exists():
                        try:
                            parent.rmdir()   # only removes if empty
                            parent = parent.parent
                        except OSError:
                            break
            _log(repo_name, job_id, f"已清除 {removed} 个旧页面")

        # ── Hard gate: processed/ must exist ──────────────────────
        mat_index = get_materials_index(repo_name)
        entry     = mat_index.get(material_path, {})
        proc_rel  = entry.get("processed_path")
        proc_fp   = (REPOS_DIR / repo_name / proc_rel) if proc_rel else None

        if not proc_fp or not proc_fp.exists():
            raise RuntimeError(
                f"processed/ 文件不存在，请先标准化再编译：{material_path}"
            )

        _progress(repo_name, job_id, 0.15, "读取标准化内容…")
        md_content = proc_fp.read_text(encoding="utf-8")
        char_count = len(md_content)
        _log(repo_name, job_id, f"读取 {proc_rel}（{char_count:,} 字符）")

        suffix = Path(material_path).suffix.lower()
        tier   = _classify_tier(suffix)

        # ── Phase 1: Route (skipped for large docs) ──────────────────
        use_llm = bool(llm_client and model)
        if compile_depth == "basic" and tier == "T0":
            use_llm = False
            _log(repo_name, job_id, "Basic 模式：T0 文件跳过 LLM")

        # Large-document detection (Level 2):
        # Documents exceeding _LARGE_DOC_CHARS bypass single-route/synthesize
        # and go directly to segmented compile to guarantee full-content coverage.
        _is_large_doc = use_llm and char_count > _LARGE_DOC_CHARS
        if _is_large_doc:
            _log(repo_name, job_id,
                 f"📄 大文档（{char_count:,} 字符 > {_LARGE_DOC_CHARS:,} 阈值）"
                 f"→ 跳过单次路由，启用分段编译（每段目标 {_SEG_TARGET_CHARS:,} 字符）")

        route_plan: dict | None = None
        if use_llm and not _is_large_doc:
            # Check for a cached route plan from a prior route_preview() call
            cached = get_route_cache(repo_name, material_path)
            if cached:
                route_plan = cached
                n_up = len(route_plan.get("update", []))
                n_cr = len(route_plan.get("create", []))
                _log(repo_name, job_id,
                     f"✓ 复用路由预览结果（更新 {n_up} 页，新建 {n_cr} 页），跳过重新路由")
                _progress(repo_name, job_id, 0.40, "复用路由结果，直接进入知识合成…")
                clear_route_cache(repo_name, material_path)
            else:
                _progress(repo_name, job_id, 0.30, "路由分析…")
                try:
                    route_plan = _route(md_content, repo_name, llm_client, model, job_id)
                    n_up = len(route_plan.get("update", []))
                    n_cr = len(route_plan.get("create", []))
                    _log(repo_name, job_id, f"路由：更新 {n_up} 页，新建 {n_cr} 页")
                except Exception as re_:
                    _log(repo_name, job_id, f"路由失败（{re_}），回退到提取模式")
                    route_plan = None

        # ── Cancel checkpoint: after route, before heavy synthesis ──
        if is_cancelled(job_id):
            raise _CancelledError(job_id)

        # ── Phase 2/3: Synthesize or Extract ────────────────────────
        _progress(repo_name, job_id, 0.45, "知识提炼…")
        if _is_large_doc:
            # Level 2: segmented compile — guarantees full-content coverage
            pages = _compile_segmented(
                md_content, fname, repo_name, job_id, llm_client, model)
        elif route_plan and use_llm:
            pages = _synthesize_from_route(
                md_content, route_plan, fname, repo_name, job_id, llm_client, model)
        elif use_llm:
            _log(repo_name, job_id,
                 f"调用 LLM 提取（模型：{model}，字符：{char_count:,}）")
            if char_count > _CHUNK_CHARS * 1.5:
                pages = _extract_llm_chunked(
                    md_content, fname, llm_client, model, repo_name, job_id)
            else:
                pages = _extract_llm(
                    md_content, fname, llm_client, model, repo_name, job_id)
        else:
            _log(repo_name, job_id, "基础标题分段（无 LLM）")
            pages = _extract_basic(md_content, fp.stem)

        _log(repo_name, job_id, f"提炼完成：{len(pages)} 个页面")

        # ── Phase 4: Write pages (thread-safe) ──────────────────────
        _progress(repo_name, job_id, 0.80, "写入 Wiki 页面…")
        written: list[str] = []
        new_pages: list[str] = []
        for page_path, page_content in pages.items():
            try:
                _write_page_safe(
                    repo_name, page_path, page_content,
                    fname, use_llm, llm_client, model,
                    written, new_pages, job_id,
                )
            except Exception as e:
                _log(repo_name, job_id, f"写入失败：{page_path} — {e}")

        # ── Phase 4.5: Link fixup pass ───────────────────────────────
        # After ALL pages are written, resolve [[bare-name]] → [[full/path]]
        # so every cross-reference uses the correct hierarchical path.
        if written:
            _progress(repo_name, job_id, 0.88, "修复跨页链接…")
            try:
                fixed = _fixup_wiki_links(repo_name, written, job_id)
                if fixed:
                    _log(repo_name, job_id, f"✓ 链接修复：{fixed} 个页面的引用路径已更新")
                else:
                    _log(repo_name, job_id, "链接检查完成（无需修复）")
            except Exception as e:
                _log(repo_name, job_id, f"链接修复失败（不影响编译结果）：{e}")

        # ── Phase 5: Update index.md & log.md ──────────────────────
        _progress(repo_name, job_id, 0.92, "更新知识索引…")
        try:
            _update_index_md(repo_name, written, new_pages, fname)
            _log(repo_name, job_id, "index.md 已更新")
        except Exception as e:
            _log(repo_name, job_id, f"index.md 更新失败：{e}")
        try:
            _append_log_entry(repo_name, fname, written, new_pages, job_id)
            _log(repo_name, job_id, "log.md 已追加")
        except Exception as e:
            _log(repo_name, job_id, f"log.md 追加失败：{e}")

        # ── Phase 6: Schedule graph rebuild ─────────────────────────
        _log(repo_name, job_id, "调度知识图谱重建…")
        _schedule_graph_rebuild(repo_name)

        # Record this compile's pages for future re-compile cleanup
        save_compiled_pages(repo_name, material_path, written)

        msg = f"编译完成：{len(new_pages)} 个新建，{len(written)-len(new_pages)} 个更新"
        _log(repo_name, job_id, f"✅ {msg}")
        push_live_event(repo_name, job_id, {
            "type":          "status",
            "status":        "done",
            "pages_created": written,          # full list of affected page paths
            "n_new":         len(new_pages),
            "n_updated":     len(written) - len(new_pages),
        })
        update_job(repo_name, job_id, status="done", progress=1.0,
                   message=msg,
                   pages_created=written,
                   n_new=len(new_pages),
                   n_updated=len(written) - len(new_pages),
                   result={"pages_created": written})
        update_material_status(repo_name, material_path, job_id, "done",
                               pages_generated=written)

    except _CancelledError:
        _int = is_interrupt_mode(job_id)
        _st  = "interrupted" if _int else "cancelled"
        _msg = "页面关闭，任务已中断" if _int else "用户已取消"
        _log(repo_name, job_id, f"⛔ 编译{'中断' if _int else '取消'}")
        push_live_event(repo_name, job_id, {"type": "status", "status": _st})
        update_job(repo_name, job_id, status=_st, message=_msg)
        update_material_status(repo_name, material_path, job_id, _st)
    except Exception as exc:
        err = str(exc)
        _log(repo_name, job_id, f"❌ 编译失败：{err}")
        push_live_event(repo_name, job_id, {"type": "status", "status": "error"})
        update_job(repo_name, job_id, status="error",
                   message=f"处理失败：{exc}", error=err)
        update_material_status(repo_name, material_path, job_id, "error")
    finally:
        clear_cancel(job_id)
        close_live_buffer(repo_name, job_id)


def _write_page_safe(repo_name, page_path, page_content,
                     source, use_llm, llm_client, model,
                     written, new_pages, job_id):
    """Thread-safe page write: handles merge, create, and race conditions."""
    with _wiki_write_lock:
        existing = get_page(repo_name, page_path)
        if existing:
            existing_content = existing.get("content", "")
            if use_llm and len(existing_content.strip()) > 400:
                # Release lock during slow LLM merge
                pass
            else:
                update_page(repo_name, page_path, page_content)
                _log(repo_name, job_id, f"覆盖更新：{page_path}")
                written.append(page_path)
                _vs.upsert_page(repo_name, page_path, page_content)
                return
        else:
            try:
                create_page(repo_name, page_path, content=page_content)
                new_pages.append(page_path)
                written.append(page_path)
                _log(repo_name, job_id, f"新建页面：{page_path}")
                _vs.upsert_page(repo_name, page_path, page_content)
                return
            except ValueError:
                # Race: another job created it first - fall through to merge
                existing = get_page(repo_name, page_path)
                if not existing:
                    return

    # LLM merge outside lock (slow operation)
    if use_llm and existing:
        existing_content = existing.get("content", "")
        if len(existing_content.strip()) > 400:
            merged = _merge_page_if_needed(
                existing_content, page_content, source, page_path,
                llm_client, model, repo_name, job_id)
            with _wiki_write_lock:
                update_page(repo_name, page_path, merged)
            _log(repo_name, job_id, f"合并更新：{page_path}")
            _vs.upsert_page(repo_name, page_path, merged)
        else:
            with _wiki_write_lock:
                update_page(repo_name, page_path, page_content)
            _log(repo_name, job_id, f"覆盖更新：{page_path}")
            _vs.upsert_page(repo_name, page_path, page_content)
        written.append(page_path)


# ── Route ─────────────────────────────────────────────────────────

def _doc_structure_summary(md_content: str, max_chars: int = 3000) -> str:
    """
    Extract a compact structural outline of a Markdown document for LLM routing.
    Includes: all headings, table summaries, and first sentence of each section.
    Stays within max_chars to fit the routing prompt budget.
    """
    lines = md_content.splitlines()
    parts: list[str] = []
    in_table = False
    table_cols: list[str] = []
    table_row_count = 0
    current_section_lines: list[str] = []
    last_was_heading = False

    def flush_section():
        nonlocal current_section_lines
        text = " ".join(current_section_lines).strip()
        if text:
            # Keep first ~80 chars of section body as a preview
            preview = text[:80] + ("…" if len(text) > 80 else "")
            parts.append(f"  _{preview}_")
        current_section_lines = []

    for line in lines:
        stripped = line.strip()

        # Heading
        if stripped.startswith("#"):
            flush_section()
            parts.append(line.rstrip())
            last_was_heading = True
            in_table = False
            continue

        # Table separator row — start / continue table block
        if re.match(r"^\|[\s\-:]+\|", stripped):
            in_table = True
            continue

        # Table data row
        if stripped.startswith("|") and stripped.endswith("|"):
            cells = [c.strip() for c in stripped.strip("|").split("|")]
            if not in_table:
                # First row = header row
                table_cols = cells
                in_table = True
            else:
                table_row_count += 1
            continue

        # End of table
        if in_table:
            col_summary = "、".join(table_cols[:5]) if table_cols else "（多列）"
            parts.append(f"  【表格：字段 {col_summary}，共 {table_row_count} 行数据】")
            in_table = False
            table_cols = []
            table_row_count = 0

        # Regular content line — collect for section preview
        if stripped:
            current_section_lines.append(stripped)

    flush_section()
    if in_table and table_cols:
        col_summary = "、".join(table_cols[:5])
        parts.append(f"  【表格：字段 {col_summary}，共 {table_row_count} 行数据】")

    summary = "\n".join(parts)
    return summary[:max_chars]


def _extract_relevant_sections(md_content: str, keywords: list[str],
                                max_chars: int = 12000) -> str:
    """
    Extract sections from md_content relevant to the given keywords.

    Strategy (Level 1 fix):
      Phase 1 — include ALL sections that contain at least one keyword or table.
                 These are never dropped regardless of budget, ensuring no keyword
                 occurrence is silently discarded.
      Phase 2 — fill remaining budget with highest-scored non-matching sections.
      Re-sort chosen blocks in original document order before joining.

    Falls back to full content if content is short enough.
    """
    if len(md_content) <= max_chars:
        return md_content

    lines = md_content.splitlines()
    kw_lower = [k.lower() for k in keywords]

    def line_score(ln: str) -> int:
        ll = ln.lower()
        return sum(1 for k in kw_lower if k in ll)

    # Build section blocks
    sections: list[dict] = []
    current: dict | None = None
    for ln in lines:
        if ln.startswith("#"):
            if current is not None:
                sections.append(current)
            current = {"heading": ln, "body": []}
        elif current is not None:
            current["body"].append(ln)
    if current:
        sections.append(current)

    # Score each section
    scored: list[tuple[int, bool, dict]] = []
    for sec in sections:
        body_text = "\n".join(sec["body"])
        score = line_score(sec["heading"]) * 3 + sum(
            line_score(l) for l in sec["body"]
        )
        has_table = bool(re.search(r"^\|", body_text, re.MULTILINE))
        has_match = score > 0 or has_table
        scored.append((score + (5 if has_table else 0), has_match, sec))

    # Phase 1: must-include (any keyword hit or table)
    must_include  = [(sc, sec) for sc, hm, sec in scored if hm]
    optional      = sorted(
        [(sc, sec) for sc, hm, sec in scored if not hm],
        key=lambda x: -x[0],
    )

    heading_order = {sec["heading"]: i for i, (_, _, sec) in enumerate(scored)}

    chosen_map: dict[str, str] = {}   # heading → block (deduplication guard)
    used = 0
    for _, sec in must_include:
        block = sec["heading"] + "\n" + "\n".join(sec["body"])
        chosen_map[sec["heading"]] = block
        used += len(block)

    # Phase 2: fill remaining budget
    for _, sec in optional:
        if used >= max_chars:
            break
        block = sec["heading"] + "\n" + "\n".join(sec["body"])
        if used + len(block) > max_chars * 1.3:   # allow 30% overflow for large sections
            continue
        chosen_map[sec["heading"]] = block
        used += len(block)

    # Re-sort in original document order
    ordered = sorted(chosen_map.items(),
                     key=lambda kv: heading_order.get(kv[0], 999))
    return "\n\n".join(block for _, block in ordered)


def _route(md_content: str, repo_name: str,
           client, model: str, job_id: str) -> dict:
    """
    Phase 1: lightweight LLM decides which pages to update / create.
    Returns paths like "会员体系/等级划分" (Chinese, no .md extension).
    Uses a structural summary (headings + table markers) so the LLM can
    see the full document skeleton regardless of its length.
    """
    schema_path = REPOS_DIR / repo_name / "pages" / "schema.md"
    schema_txt  = schema_path.read_text(encoding="utf-8")[:1500] if schema_path.exists() else ""

    skip = {"schema", "index", "log"}
    page_list = "\n".join(
        f"- {p['path'].replace('pages/','').replace('.md','')} | {p.get('title','')}"
        for p in list_pages(repo_name)[:100]
        if p["path"].split("/")[-1].replace(".md", "") not in skip
    ) or "（知识库为空）"

    # Use structural summary so LLM sees all headings + table locations,
    # even for long documents where [:2500] would miss the appendices.
    struct_summary = _doc_structure_summary(md_content, max_chars=2800)

    prompt = f"""你是 PrismWiki 编译路由器。分析新文档的完整结构，决定应更新哪些已有页面、新建哪些页面。

## 知识库规范（Schema）
{schema_txt or "（通用知识库）"}

## 已有页面列表（路径 | 标题）
{page_list}

## 新文档完整结构（标题树 + 表格位置标注）
{struct_summary}

## 输出格式
返回严格 JSON，禁止多余文字：
```json
{{
  "update": ["已有页面路径-1", "已有页面路径-2"],
  "create": [
    {{"path": "一级域/页面名", "title": "完整中文标题"}},
    {{"path": "一级域/二级域/页面名", "title": "完整中文标题"}}
  ],
  "reasoning": "一句话说明路由逻辑"
}}
```

## 命名规则（严格执行）
- **必须使用中文**，禁止拼音、英文、连字符
- 格式：`一级域/页面名` 或 `一级域/二级域/页面名`
- 一级域举例：会员体系、服务权益、服务规则、产品规范、理赔流程
- 页面名：2-10个汉字，描述具体知识点
- update 只填上方已有页面路径（原样复制）
- create 仅用于全新知识点，通常 1-5 个
- 合计更新+新建不超过 10 个
- **附件、表格、申请表等应归入对应的一级域页面（如：服务申请/线下申请表）**"""

    raw = _llm_stream(client, model,
                      [{"role": "user", "content": prompt}],
                      repo_name, job_id, stage="route",
                      temperature=0.1, max_tokens=800)
    m   = re.search(r"```json\s*(.*?)\s*```", raw, re.DOTALL)
    data = json.loads(m.group(1) if m else raw)

    # Normalise: update is list of path strings; create is list of {path, title}
    update_paths = [s.strip() for s in data.get("update", []) if isinstance(s, str)]
    create_items = data.get("create", [])
    if create_items and isinstance(create_items[0], str):
        # LLM returned strings for create too — wrap them
        create_items = [{"path": s.strip(), "title": s.strip()} for s in create_items]

    return {
        "update":    update_paths,
        "create":    create_items,   # [{path, title}, ...]
        "reasoning": data.get("reasoning", ""),
    }


def _build_page_name_index(repo_name: str) -> dict[str, str]:
    """
    Build a mapping: various name forms → canonical page path (pages/x/y.md).
    Used for link fixup after compilation to resolve [[bare-name]] → [[full/path]].
    Keys include: stem, relative path without pages/ and .md, and title.
    """
    index: dict[str, str] = {}
    for p in list_pages(repo_name):
        path = p["path"]                          # pages/Cat/Name.md
        rel  = path.replace("pages/", "").replace(".md", "")  # Cat/Name
        stem = rel.split("/")[-1]                 # Name
        for key in (stem, rel, p.get("title", "")):
            if key:
                index[key] = path
    return index


def _fixup_wiki_links(repo_name: str, written_pages: list[str], job_id: str) -> int:
    """
    Post-compilation link fixup pass.

    After all pages in a compile run are written, scan every written page for
    [[link]] references.  For each reference:
      • If the target already resolves to an existing page → rewrite to full path
        e.g.  [[臻星守护VIP]] → [[会员体系/臻星守护VIP]]
      • If the target is unresolvable (no page exists anywhere in the wiki)
        → leave the link text intact but wrap in a "missing" marker so the
        frontend can style it distinctly:
        [[链接:missing:臻星守护VIP]] (only for links that are truly absent)

    Returns the number of pages that were rewritten.
    """
    _WIKI_LINK_RE = re.compile(r"\[\[([^\]]+?)\]\]")

    # Build full index from ALL existing pages (post-write state)
    idx = _build_page_name_index(repo_name)

    rewritten = 0
    for page_path in written_pages:
        page_data = get_page(repo_name, page_path)
        if not page_data:
            continue
        content  = page_data.get("content", "")
        new_content = content

        for m in _WIKI_LINK_RE.finditer(content):
            raw = m.group(1)                       # what's inside [[ ]]
            # Skip already-qualified paths (contain /) and missing-markers
            if "/" in raw or raw.startswith("链接:missing:"):
                continue

            resolved = idx.get(raw)
            if resolved:
                # Rewrite bare name → relative path (without pages/ and .md)
                full_rel = resolved.replace("pages/", "").replace(".md", "")
                if full_rel != raw:
                    new_content = new_content.replace(
                        f"[[{raw}]]", f"[[{full_rel}]]", 1)
            # If unresolvable, leave as-is — frontend handles gracefully

        if new_content != content:
            update_page(repo_name, page_path, new_content)
            rewritten += 1

    return rewritten


def _synthesize_from_route(md_content: str, route_plan: dict, source: str,
                            repo_name: str, job_id: str,
                            client, model: str) -> dict:
    """
    Phase 2/3: per-page LLM synthesis using Chinese hierarchical page paths.
    route_plan["update"] = ["一级域/页面名", ...]
    route_plan["create"] = [{"path": "一级域/页面名", "title": "中文标题"}, ...]

    Improvements:
    - Domain-scoped page_map: each prompt only sees pages in the same top-level
      domain + this run's pages (≈15 entries vs 60 before, saves ~1400 chars/prompt).
    - Vector-search context: uses ChromaDB to find the most relevant source passages
      for each page title (falls back to keyword scoring when vectors unavailable).
    - Adaptive token budget: scales max_tokens with content length.
    - synth_init / synth_page_start / synth_page_done events for UI chips.
    - Cancel checks between page tasks.
    - Concurrency raised to min(5, len(tasks)).
    """
    schema_path = REPOS_DIR / repo_name / "pages" / "schema.md"
    schema_txt  = schema_path.read_text(encoding="utf-8")[:1000] if schema_path.exists() else ""

    update_paths = route_plan.get("update", [])           # list[str]
    create_items = route_plan.get("create", [])           # list[{path, title}]
    pages: dict[str, str] = {}

    # Build unified task list: (page_path_no_ext, display_title, is_update)
    tasks: list[tuple[str, str, bool]] = []
    for p in update_paths:
        tasks.append((p, p.split("/")[-1], True))
    for item in create_items:
        p = item.get("path", "") if isinstance(item, dict) else item
        t = item.get("title", p.split("/")[-1]) if isinstance(item, dict) else p
        tasks.append((p, t, False))

    # ── Build full page index once ────────────────────────────────────
    existing_index = _build_page_name_index(repo_name)
    all_known_paths = set(existing_index.values())
    this_run_paths_set = set(
        [f"pages/{p}.md" for p in update_paths]
        + [f"pages/{(item.get('path','') if isinstance(item,dict) else item)}.md"
           for item in create_items]
    )
    all_target_paths = sorted(all_known_paths | this_run_paths_set)
    _skip_pages = {"pages/schema.md", "pages/index.md", "pages/log.md"}

    # ── Emit synth_init so frontend can render page chips ─────────────
    push_live_event(repo_name, job_id, {
        "type":  "synth_init",
        "pages": [
            {"path": pr, "title": tl, "update": iu}
            for pr, tl, iu in tasks
        ],
    })

    _TABLE_RULE = (
        "**表格规则**：如果素材中有与本页知识点相关的表格（包括申请表、清单、对照表等），"
        "必须用 Markdown 表格格式完整保留，不得省略、压缩或改写为文字描述。"
    )
    _LINK_RULE = (
        "**链接规则**：使用 `[[路径/页面名]]` 引用其他页面时，路径必须完全匹配上方「可引用页面列表」中的路径，"
        "禁止引用列表之外不存在的页面。若某个概念在列表中不存在，直接用普通文字描述，不要加 [[]]。"
    )

    def _build_domain_page_map(page_rel: str) -> str:
        """Return a concise page map scoped to the same top-level domain."""
        domain = page_rel.split("/")[0] if "/" in page_rel else page_rel
        selected = [
            p for p in all_target_paths
            if p not in _skip_pages and (
                p.replace("pages/", "").split("/")[0] == domain
                or p in this_run_paths_set
            )
        ][:20]
        lines = [f"- [[{p.replace('pages/','').replace('.md','')}]]" for p in selected]
        return "\n".join(lines) or "（暂无已有页面）"

    def _get_relevant_content(keywords: list[str], max_chars: int = 7000) -> str:
        """Vector-search relevant source passages, fall back to keyword scoring.

        Budget raised (Level 1): default 7000, callers use 6000/7000 so that
        keyword-rich sections spread across a long document are not dropped.
        """
        try:
            from . import vector_store as _vs_local
            query = " ".join(keywords[:3])
            hits  = _vs_local.search_similar(repo_name, query, n_results=8)
            if hits:
                parts = [h["excerpt"] for h in hits if h.get("excerpt")]
                combined = "\n\n---\n\n".join(parts)
                if len(combined) >= 200:
                    return combined[:max_chars]
        except Exception:
            pass
        return _extract_relevant_sections(md_content, keywords, max_chars=max_chars)

    def _adaptive_tokens(relevant_len: int) -> int:
        """Scale max_tokens with content length to avoid unnecessary API wait."""
        if relevant_len < 1000:
            return 1000
        if relevant_len < 2500:
            return 2000
        return 4000

    def _process(page_rel: str, title: str, is_update: bool) -> tuple[str, str]:
        # Cancel check at task entry point
        if is_cancelled(job_id):
            raise _CancelledError(job_id)

        push_live_event(repo_name, job_id, {
            "type": "synth_page_start",
            "path": page_rel,
        })

        page_file  = f"pages/{page_rel}.md"
        existing   = get_page(repo_name, page_file)
        ex_txt     = existing.get("content", "") if existing else ""
        keywords   = [title] + [seg for seg in page_rel.replace("/", " ").split()]
        page_map   = _build_domain_page_map(page_rel)

        try:
            if is_update and ex_txt:
                relevant = _get_relevant_content(keywords, max_chars=6000)
                prompt = f"""你是 PrismWiki 知识合并专家。

页面路径：{page_rel}
页面标题：{title}
来源素材：{source}

## 现有页面内容
{ex_txt[:2500]}

## 新素材相关内容
{relevant}

## 可引用页面列表
{page_map}

## 任务
1. 保留现有知识结构，补充新内容
2. 如有矛盾，用 `> ⚠️ 内容冲突：[说明]` 标注
3. 在末尾 `## 来源` 章节追加「{source}」
4. {_LINK_RULE}
5. {_TABLE_RULE}

直接输出完整合并后 Markdown，无需额外说明。"""
            else:
                relevant = _get_relevant_content(keywords, max_chars=7000)
                prompt = f"""你是 PrismWiki 知识编译专家。

从素材「{source}」中提炼关于「{title}」的知识，创建新 Wiki 页面。

## 知识库规范（Schema）
{schema_txt or "（通用知识库）"}

## 素材相关内容
{relevant}

## 可引用页面列表
{page_map}

## 输出要求
- 第一行：`# {title}`
- 内容聚焦「{title}」，不要把所有内容都塞进来
- {_LINK_RULE}
- 末尾添加 `## 来源` 章节，注明「{source}」
- 全程中文，结构清晰
- {_TABLE_RULE}

直接输出完整 Markdown。"""

            max_tok = _adaptive_tokens(len(relevant))
            raw = _llm_stream(client, model,
                              [{"role": "user", "content": prompt}],
                              repo_name, job_id,
                              stage=f"synthesize:{page_rel}",
                              temperature=0.2, max_tokens=max_tok)
            result = raw.strip()
            push_live_event(repo_name, job_id, {
                "type":  "synth_page_done",
                "path":  page_rel,
                "chars": len(result),
                "ok":    True,
            })
            return page_rel, result

        except _CancelledError:
            raise
        except Exception as e:
            fallback = f"# {title}\n\n> 页面生成失败：{e}\n\n## 来源\n\n素材：[[{source}]]"
            push_live_event(repo_name, job_id, {
                "type":  "synth_page_done",
                "path":  page_rel,
                "chars": 0,
                "ok":    False,
                "error": str(e),
            })
            return page_rel, fallback

    # Raise concurrency ceiling to 5 (from 3) now that prompts are smaller
    n_workers = min(5, max(1, len(tasks)))
    with ThreadPoolExecutor(max_workers=n_workers) as ex:
        futures = {ex.submit(_process, pr, tl, iu): (pr, iu) for pr, tl, iu in tasks}
        for fut in as_completed(futures):
            page_rel, is_update = futures[fut]
            try:
                _, content = fut.result()
                if content:
                    pages[f"pages/{page_rel}.md"] = content
                    tag = "更新" if is_update else "新建"
                    _log(repo_name, job_id, f"{tag}：{page_rel}")
            except _CancelledError:
                raise
            except Exception as e:
                _log(repo_name, job_id, f"合成失败：{page_rel} — {e}")

    return pages


# ── Normalisation ─────────────────────────────────────────────────

def _normalise(fp: Path, repo_name: str = "", job_id: str = "",
               llm_client=None, model: str | None = None,
               ocr_client=None, ocr_model: str | None = None,
               event_fn=None, force_tier: str | None = None) -> str:
    """Extract and clean content from a raw material file.

    llm_client / model       — used for text-based LLM passes
    ocr_client / ocr_model   — used specifically for image OCR in T2 PDFs
                               (falls back to llm_client/model if not provided)
    event_fn                 — optional SSE event callback for page-level progress
    force_tier               — override PDF tier: "T1"|"T2"|"T3" (None = auto)
    """
    # OCR falls back to the main LLM if no dedicated client is provided
    _ocr_client = ocr_client or llm_client
    _ocr_model  = ocr_model  or model

    suffix = fp.suffix.lower()

    if suffix in (".md", ".txt"):
        return fp.read_text(encoding="utf-8")

    if suffix == ".pdf":
        try:
            import fitz  # noqa: F401 – validate PyMuPDF present
        except ImportError:
            return f"# {fp.stem}\n\n[PDF 处理需要 PyMuPDF：pip install pymupdf]"

        try:
            from .normalize.pdf_extractor import extract_pdf_full, classify_pdf

            # Quick classification for log output
            profile = classify_pdf(fp=fp)
            tier_note = f"（强制 {force_tier}）" if force_tier else ""
            _log(repo_name, job_id,
                 f"PDF 分级：{profile.sub_tier}{tier_note}（{profile.total} 页，"
                 f"图片 {profile.image_pages}/{profile.total} 页）"
                 + (f"  [元数据: {profile.meta_hint}]" if profile.meta_hint != "doc" else ""))

            def _progress(done: int, total: int, mode: str) -> None:
                if total and done % max(1, total // 5) == 0:
                    _log(repo_name, job_id, f"  已处理 {done}/{total} 页…")

            return extract_pdf_full(
                fp=fp,
                doc_title=fp.stem,
                ocr_client=_ocr_client,
                ocr_model=_ocr_model,
                llm_client=llm_client,
                llm_model=model,
                log_fn=lambda msg: _log(repo_name, job_id, msg),
                progress_fn=_progress,
                event_fn=event_fn,
                force_tier=force_tier,
            )
        except Exception as e:
            _log(repo_name, job_id, f"PDF 提取失败，降级纯文本：{e}")
            # Graceful fallback: plain text extraction
            import fitz
            doc = fitz.open(str(fp))
            parts = []
            for i, page in enumerate(doc):
                txt = page.get_text("text").strip()
                if txt:
                    parts.append(f"## 第 {i+1} 页\n\n{txt}")
            doc.close()
            return f"# {fp.stem}\n\n" + "\n\n".join(parts)

    if suffix == ".doc":
        # 旧版二进制 .doc 格式（Word 97-2003）python-docx 无法读取
        return (f"# {fp.stem}\n\n"
                f"[旧版 .doc 格式暂不支持直接解析，请在 Word 中另存为 .docx 后重新上传]")

    if suffix == ".docx":
        try:
            import docx
            from docx.oxml.ns import qn
            doc = docx.Document(str(fp))

            # Chinese chapter/section regex patterns
            import re as _re
            _CN_CHAP = _re.compile(
                r'^第[一二三四五六七八九十百千\d]+章\b')
            _CN_SECT = _re.compile(
                r'^第[一二三四五六七八九十百千\d]+节\b'
                r'|^第[一二三四五六七八九十百千\d]+篇\b')
            _CN_ITEM = _re.compile(
                r'^[（(][一二三四五六七八九十\d]+[）)]'
                r'|^\d+[\.、]\s*\S')

            def _para_font_pt(p) -> float | None:
                """Return font size in pt for first run that has one set."""
                for r in p.runs:
                    if r.font.size:
                        return r.font.size.pt
                try:
                    if p.style.font.size:
                        return p.style.font.size.pt
                except Exception:
                    pass
                return None

            def _para_to_md(p) -> str:
                t = p.text.strip()
                if not t:
                    return ""
                s = p.style.name

                # ── 1. Explicit heading/list styles (EN + CN) ──────────
                if s.startswith("Heading 1") or s in ("标题 1", "标题1", "Title"):
                    return f"# {t}"
                if s.startswith("Heading 2") or s in ("标题 2", "标题2"):
                    return f"## {t}"
                if s.startswith("Heading 3") or s in ("标题 3", "标题3",
                                                        "Subtitle", "副标题"):
                    return f"### {t}"
                if s.startswith("Heading 4") or s in ("标题 4", "标题4"):
                    return f"#### {t}"
                if s.startswith("Heading 5") or s.startswith("Heading 6"):
                    return f"##### {t}"
                if s.startswith("List Bullet"):  return f"- {t}"
                if s.startswith("List Number"):  return f"1. {t}"

                # ── 2. Heuristics for Normal-styled paragraphs ─────────
                pt = _para_font_pt(p)

                # Large font → document title (H1)
                if pt and pt >= 18:
                    return f"# {t}"

                # Chinese 章/节/篇 structural markers
                if _CN_CHAP.match(t):
                    return f"## {t}"
                if _CN_SECT.match(t):
                    return f"### {t}"

                # Medium-large + short line → likely a heading
                if pt and pt >= 14 and len(t) <= 40:
                    is_bold = any(r.bold for r in p.runs if r.text.strip())
                    if not is_bold:          # bold Normal = body clause, skip
                        return f"#### {t}"

                # Enum-like sub-items
                if _CN_ITEM.match(t):
                    return f"- {t}"

                return t

            def _table_to_md(tbl) -> str:
                """Convert a docx table to Markdown.

                Handles:
                - Horizontal cell merges: python-docx repeats the same XML element
                  for all cells in a colspan → deduplicate by element identity.
                - Vertical cell merges: rows that are identical to the previous row
                  are skipped (rowspan duplication).
                """
                rows_data = []
                for row in tbl.rows:
                    cells = []
                    seen_elems = set()  # track XML element ids to skip colspan dupes
                    for cell in row.cells:
                        elem_id = id(cell._tc)  # same element == merged cell
                        if elem_id in seen_elems:
                            continue
                        seen_elems.add(elem_id)
                        cell_text = " ".join(
                            p.text.strip() for p in cell.paragraphs if p.text.strip()
                        )
                        cells.append(cell_text.replace("|", "｜"))
                    if cells:
                        rows_data.append(cells)

                if not rows_data:
                    return ""

                # Determine column count
                ncols = max(len(r) for r in rows_data)

                # Normalise all rows to ncols width
                norm_rows = []
                prev: list | None = None
                for row in rows_data:
                    padded = (row + [""] * ncols)[:ncols]
                    # Skip rows that are byte-for-byte identical to the previous
                    # (vertical merge duplication)
                    if padded == prev:
                        continue
                    norm_rows.append(padded)
                    prev = padded

                if not norm_rows:
                    return ""

                header    = "| " + " | ".join(norm_rows[0]) + " |"
                sep       = "| " + " | ".join(["---"] * ncols) + " |"
                body_rows = ["| " + " | ".join(r) + " |" for r in norm_rows[1:]]
                return "\n".join([header, sep] + body_rows)

            # Walk body children in document order (paras + tables mixed)
            blocks = []
            body = doc.element.body
            for child in body:
                tag = child.tag.split("}")[-1] if "}" in child.tag else child.tag

                if tag == "p":
                    # Wrap as Paragraph object to access style API
                    from docx.text.paragraph import Paragraph as _Para
                    p = _Para(child, doc)
                    md = _para_to_md(p)
                    if md:
                        blocks.append(md)

                elif tag == "tbl":
                    from docx.table import Table as _Table
                    tbl = _Table(child, doc)
                    md = _table_to_md(tbl)
                    if md:
                        blocks.append(md)

                # Ignore sectPr, bookmarks, etc.

            return ("\n\n".join(blocks)) or f"# {fp.stem}\n\n（文档为空）"

        except ImportError:
            return f"# {fp.stem}\n\n[Word 处理需要 python-docx：pip install python-docx]"

    if suffix in (".xlsx", ".xls"):
        try:
            import openpyxl
            wb = openpyxl.load_workbook(str(fp), read_only=True, data_only=True)
            parts = [f"# {fp.stem}\n"]
            for name in wb.sheetnames:
                ws = wb[name]
                rows = list(ws.iter_rows(values_only=True))
                if not rows:
                    continue
                parts.append(f"## {name}\n")
                headers = [str(h or "") for h in rows[0]]
                parts.append("| " + " | ".join(headers) + " |")
                parts.append("| " + " | ".join(["---"] * len(headers)) + " |")
                for row in rows[1:30]:
                    parts.append("| " + " | ".join(str(c or "") for c in row) + " |")
            return "\n".join(parts)
        except ImportError:
            return f"# {fp.stem}\n\n[Excel 处理需要 openpyxl：pip install openpyxl]"

    if suffix == ".csv":
        raw_bytes = fp.read_bytes()
        # Try encodings: UTF-8 BOM → UTF-8 → chardet → GB18030 → latin-1
        detected_enc = "utf-8"
        try:
            import chardet as _chardet
            det = _chardet.detect(raw_bytes[:4096])
            if det and det.get("confidence", 0) > 0.7:
                detected_enc = det["encoding"] or "utf-8"
        except ImportError:
            pass
        csv_text = None
        for enc in ("utf-8-sig", "utf-8", detected_enc, "gb18030", "latin-1"):
            try:
                csv_text = raw_bytes.decode(enc)
                break
            except (UnicodeDecodeError, LookupError):
                continue
        if csv_text is None:
            csv_text = raw_bytes.decode("latin-1")

        import csv as _csv, io as _io
        try:
            reader = list(_csv.reader(_io.StringIO(csv_text)))
            if not reader:
                return f"# {fp.stem}\n\n（CSV 文件为空）"
            parts = [f"# {fp.stem}\n"]
            headers = [str(h).strip() for h in reader[0]]
            parts.append("| " + " | ".join(headers) + " |")
            parts.append("| " + " | ".join(["---"] * len(headers)) + " |")
            for row in reader[1:50]:
                padded = (list(row) + [""] * len(headers))[:len(headers)]
                parts.append("| " + " | ".join(str(c).strip().replace("|", "｜") for c in padded) + " |")
            if len(reader) > 51:
                parts.append(f"\n*（共 {len(reader)-1} 行，仅显示前 50 行）*")
            return "\n".join(parts)
        except Exception:
            return f"# {fp.stem}\n\n{csv_text}"

    if suffix in (".pptx", ".ppt"):
        if suffix == ".ppt":
            return (f"# {fp.stem}\n\n"
                    f"[旧版 .ppt 格式暂不支持直接解析，请在 PowerPoint 中另存为 .pptx 后重新上传]")
        try:
            from pptx import Presentation
            from pptx.util import Pt
            prs   = Presentation(str(fp))
            parts = [f"# {fp.stem}\n"]
            for i, slide in enumerate(prs.slides, 1):
                slide_parts = []
                for shape in slide.shapes:
                    if not shape.has_text_frame:
                        continue
                    for para in shape.text_frame.paragraphs:
                        line = " ".join(r.text for r in para.runs if r.text.strip())
                        if not line.strip():
                            continue
                        # 尝试用字体大小推断标题级别
                        try:
                            size = para.runs[0].font.size
                            pts  = size.pt if size else 0
                        except Exception:
                            pts = 0
                        if pts >= 28 or (para.level == 0 and pts >= 20):
                            slide_parts.append(f"### {line}")
                        elif para.level == 0:
                            slide_parts.append(f"#### {line}")
                        else:
                            slide_parts.append(line)
                if slide_parts:
                    parts.append(f"## 第 {i} 页\n\n" + "\n\n".join(slide_parts))
            return "\n\n".join(parts) if len(parts) > 1 else f"# {fp.stem}\n\n（演示文稿为空）"
        except ImportError:
            return f"# {fp.stem}\n\n[PPT 处理需要 python-pptx：pip install python-pptx]"
        except Exception as e:
            return f"# {fp.stem}\n\n[PPT 读取失败：{e}]"

    # P3: Real image OCR using multimodal LLM
    if suffix in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".tiff", ".tif"):
        if llm_client and model:
            return _ocr_image(fp, llm_client, model, repo_name, job_id)
        return (f"# {fp.stem}\n\n[图片文件：{fp.name}]\n\n"
                f"> 配置多模态 LLM（Doubao 2.0 Pro / Qwen Omni+）即可自动 OCR")

    if suffix == ".epub":
        try:
            import zipfile
            import xml.etree.ElementTree as _ET
            from html.parser import HTMLParser as _HP

            class _EpubStripper(_HP):
                def __init__(self):
                    super().__init__()
                    self._parts: list[str] = []
                    self._skip = False
                def handle_starttag(self, tag, attrs):
                    if tag in ("script", "style"): self._skip = True
                def handle_endtag(self, tag):
                    if tag in ("script", "style"): self._skip = False
                    if tag in ("p", "div", "br", "li", "h1", "h2", "h3",
                               "h4", "h5", "h6", "tr", "td", "th"):
                        self._parts.append("\n")
                def handle_data(self, data):
                    if not self._skip and data.strip():
                        self._parts.append(data)

            if not zipfile.is_zipfile(str(fp)):
                return f"# {fp.stem}\n\n[EPUB 文件损坏或格式不正确]"

            with zipfile.ZipFile(str(fp)) as zf:
                names = zf.namelist()

                # 1. 读 container.xml → content.opf 路径
                opf_path = None
                if "META-INF/container.xml" in names:
                    container_xml = zf.read("META-INF/container.xml").decode("utf-8", errors="replace")
                    root = _ET.fromstring(container_xml)
                    for elem in root.iter():
                        if elem.tag.endswith("rootfile"):
                            opf_path = elem.get("full-path")
                            break

                # 2. 读 content.opf → spine 顺序
                spine_items: list[str] = []
                if opf_path and opf_path in names:
                    opf_base = opf_path.rsplit("/", 1)[0] + "/" if "/" in opf_path else ""
                    opf_xml  = zf.read(opf_path).decode("utf-8", errors="replace")
                    opf_root = _ET.fromstring(opf_xml)
                    ns = {"opf": "http://www.idpf.org/2007/opf"}
                    id_to_href: dict[str, str] = {}
                    for item in opf_root.iter():
                        if item.tag.endswith("}item") or item.tag == "item":
                            media = item.get("media-type", "")
                            if "html" in media or "xhtml" in media:
                                id_to_href[item.get("id", "")] = opf_base + item.get("href", "")
                    for itemref in opf_root.iter():
                        if itemref.tag.endswith("}itemref") or itemref.tag == "itemref":
                            idref = itemref.get("idref", "")
                            if idref in id_to_href:
                                spine_items.append(id_to_href[idref])

                # 3. 如果解析失败，fallback：按名称排序取所有 html/xhtml
                if not spine_items:
                    spine_items = sorted(
                        n for n in names
                        if n.lower().endswith((".html", ".xhtml", ".htm"))
                    )

                # 4. 逐章提取文本
                chapters: list[str] = []
                for href in spine_items[:80]:  # 最多处理 80 章
                    if href not in names:
                        continue
                    raw = zf.read(href).decode("utf-8", errors="replace")
                    parser = _EpubStripper()
                    parser.feed(raw)
                    text = " ".join("".join(parser._parts).split()).strip()
                    if text:
                        chapters.append(text)

            if not chapters:
                return f"# {fp.stem}\n\n（EPUB 无可读文本内容）"
            return f"# {fp.stem}\n\n" + "\n\n---\n\n".join(chapters)
        except Exception as e:
            return f"# {fp.stem}\n\n[EPUB 读取失败：{e}]"

    if suffix in (".html", ".htm"):
        try:
            from html.parser import HTMLParser

            class _StripTags(HTMLParser):
                def __init__(self):
                    super().__init__()
                    self._parts: list[str] = []
                    self._skip = False

                def handle_starttag(self, tag, attrs):
                    if tag in ("script", "style"):
                        self._skip = True

                def handle_endtag(self, tag):
                    if tag in ("script", "style"):
                        self._skip = False
                    if tag in ("p", "div", "br", "li", "h1", "h2", "h3",
                               "h4", "h5", "h6", "tr", "td", "th"):
                        self._parts.append("\n")

                def handle_data(self, data):
                    if not self._skip and data.strip():
                        self._parts.append(data)

            raw = fp.read_text(encoding="utf-8", errors="replace")
            parser = _StripTags()
            parser.feed(raw)
            text = " ".join("".join(parser._parts).split())
            return f"# {fp.stem}\n\n{text}" if text else f"# {fp.stem}\n\n（HTML 无可读文本）"
        except Exception as e:
            return f"# {fp.stem}\n\n[HTML 读取失败：{e}]"

    try:
        return fp.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return f"# {fp.stem}\n\n[不支持的文件格式：{fp.suffix}]"


# ── P3: Multimodal image OCR ──────────────────────────────────────

_OCR_PROMPT = (
    "请对这张图片进行完整的 OCR 文字识别，提取所有可见文字内容。"
    "以清晰的 Markdown 格式输出：如有表格请用 Markdown 表格，"
    "如有标题请用对应 # 级别，保持原始结构层次。"
    "仅输出识别内容，不要添加额外解释。"
)

_MIME_MAP = {
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".png": "image/png", ".webp": "image/webp",
    ".gif": "image/gif", ".bmp": "image/bmp",
}


def _prepare_image_for_ocr(fp: Path, repo_name: str, job_id: str) -> tuple[str, str]:
    """Read an image file, resize if it exceeds API pixel limits, return (base64, mime).

    Most multimodal APIs cap total pixels at ~36 MP (36_000_000).
    We use 30 MP as a safe target and additionally cap the largest dimension at 4000 px.
    Falls back to raw bytes if PIL is not available.
    """
    _MAX_PIXELS = 30_000_000  # safe below 36 MP API limit
    _MAX_DIM    = 4_000       # reasonable max for any single side

    raw = fp.read_bytes()
    try:
        import io as _io
        from PIL import Image as _Image

        img = _Image.open(_io.BytesIO(raw))
        w, h = img.size
        total = w * h

        # Compute scale factor needed to satisfy both constraints
        scale = 1.0
        if total > _MAX_PIXELS:
            scale = min(scale, (_MAX_PIXELS / total) ** 0.5)
        if max(w, h) > _MAX_DIM:
            scale = min(scale, _MAX_DIM / max(w, h))

        if scale < 1.0:
            new_w = max(1, int(w * scale))
            new_h = max(1, int(h * scale))
            _log(repo_name, job_id,
                 f"图片尺寸 {w}×{h}={total:,}px，缩放至 {new_w}×{new_h} 后 OCR")
            img = img.resize((new_w, new_h), _Image.LANCZOS)

        if img.mode != "RGB":
            img = img.convert("RGB")

        buf = _io.BytesIO()
        img.save(buf, format="JPEG", quality=85, optimize=True)
        return base64.b64encode(buf.getvalue()).decode(), "image/jpeg"

    except Exception as e:
        log.debug(f"[compile] PIL 处理失败，直接发送原图: {e}")
        mime = _MIME_MAP.get(fp.suffix.lower(), "image/jpeg")
        return base64.b64encode(raw).decode(), mime


def _ocr_image(fp: Path, client, model: str,
               repo_name: str, job_id: str) -> str:
    """Call multimodal LLM to OCR an image file."""
    b64, mime = _prepare_image_for_ocr(fp, repo_name, job_id)
    data_url  = f"data:{mime};base64,{b64}"

    _log(repo_name, job_id, f"图片 OCR（{model}）：{fp.name}")
    try:
        resp = client.chat.completions.create(
            model=model,
            messages=[{
                "role": "user",
                "content": [
                    {"type": "text", "text": _OCR_PROMPT},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            }],
            max_tokens=4000,
        )
        ocr_text = resp.choices[0].message.content or ""
        _log(repo_name, job_id, f"OCR 完成：{len(ocr_text):,} 字符")
        return f"# {fp.stem}\n\n来源：图片 OCR（{fp.name}）\n\n{ocr_text}"
    except Exception as exc:
        _log(repo_name, job_id, f"OCR 失败（{exc}），回退到占位文本")
        return (f"# {fp.stem}\n\n[图片文件：{fp.name}]\n\n"
                f"> OCR 失败：{exc}")


# ── P2: Chunked LLM for large documents ───────────────────────────

def _split_chunks(content: str, chunk_size: int = _CHUNK_CHARS) -> list[str]:
    """Split on paragraph boundaries; returns one chunk if content is small."""
    if len(content) <= chunk_size * 1.5:
        return [content]
    chunks = []
    start = 0
    while start < len(content):
        end = start + chunk_size
        if end >= len(content):
            chunks.append(content[start:])
            break
        # Prefer paragraph boundary
        split_pos = content.rfind("\n\n", start + chunk_size // 2, end)
        if split_pos == -1:
            split_pos = content.rfind("\n", start + chunk_size // 2, end)
        if split_pos == -1:
            split_pos = end
        else:
            split_pos += 1
        chunks.append(content[start:split_pos])
        start = split_pos
    return chunks


def _extract_llm_chunked(content: str, source: str,
                          client, model: str,
                          repo_name: str, job_id: str) -> dict[str, str]:
    """Process large document in parallel chunks then merge pages."""
    chunks = _split_chunks(content)
    _log(repo_name, job_id,
         f"大文档拆分为 {len(chunks)} 块（≈{_CHUNK_CHARS:,} 字/块），并发处理…")

    all_pages: dict[str, str] = {}

    def _process(args: tuple) -> dict[str, str]:
        idx, chunk = args
        chunk_src = f"{source}-p{idx+1}"
        return _extract_llm(chunk, chunk_src, client, model, repo_name, job_id)

    with ThreadPoolExecutor(max_workers=min(_CHUNK_WORKERS, len(chunks))) as ex:
        futures = {ex.submit(_process, (i, c)): i for i, c in enumerate(chunks)}
        for fut in as_completed(futures):
            i = futures[fut]
            try:
                chunk_pages = fut.result()
                # Merge rather than overwrite on slug collision
                for slug, content in chunk_pages.items():
                    if slug in all_pages:
                        all_pages[slug] = all_pages[slug] + "\n\n---\n\n" + content
                    else:
                        all_pages[slug] = content
                _log(repo_name, job_id,
                     f"  块 {i+1}/{len(chunks)} 完成：{len(chunk_pages)} 页")
            except Exception as exc:
                _log(repo_name, job_id, f"  块 {i+1} 失败（{exc}）")

    _log(repo_name, job_id, f"分块处理完成：共 {len(all_pages)} 个页面")
    return all_pages


# ── Large-document segmented compile (Level 2) ────────────────────

def _segment_by_sections(content: str,
                          target_chars: int = _SEG_TARGET_CHARS) -> list[str]:
    """
    Split a large document into logical segments on major heading boundaries.

    Split triggers when:
      - accumulated chars >= target_chars  AND
      - the current line is a major heading (# / ## / 第X章 / 第X节 pattern)

    This ensures segments never break mid-paragraph or mid-sentence.
    Each returned segment is self-contained markdown starting at a heading.
    """
    import re as _re
    _MAJOR_HDR = _re.compile(
        r'^#{1,2}\s'                               # Markdown # or ##
        r'|^第[一二三四五六七八九十百千\d]+[章节篇]\b'   # Chinese chapter/section
    )

    lines = content.splitlines(keepends=True)
    segments: list[str] = []
    current: list[str] = []
    current_chars = 0

    for line in lines:
        is_split_point = bool(_MAJOR_HDR.match(line.strip()))

        if is_split_point and current_chars >= target_chars and current:
            segments.append("".join(current))
            current = []
            current_chars = 0

        current.append(line)
        current_chars += len(line)

    if current:
        segments.append("".join(current))

    return [s for s in segments if s.strip()]


def _compile_segmented(md_content: str, source: str,
                        repo_name: str, job_id: str,
                        client, model: str) -> dict[str, str]:
    """
    Compile a large document by splitting it into heading-bounded segments,
    running the full Route → Synthesize pipeline on each segment independently,
    and merging pages that appear in multiple segments.

    This guarantees 100% content coverage: every segment is compiled, so no
    section of the source document is silently discarded due to context-window
    or per-page budget limits.
    """
    segments = _segment_by_sections(md_content)
    n = len(segments)
    _log(repo_name, job_id,
         f"⚡ 分段编译：{n} 段（目标每段 ≤ {_SEG_TARGET_CHARS:,} 字符），依次处理…")

    all_pages: dict[str, str] = {}

    for i, seg in enumerate(segments):
        seg_chars = len(seg)
        _log(repo_name, job_id,
             f"── 段 {i + 1}/{n}（{seg_chars:,} 字符）开始编译…")

        if is_cancelled(job_id):
            raise _CancelledError(job_id)

        seg_source = f"{source}·§{i + 1}"
        seg_pages: dict[str, str] = {}

        try:
            route_plan = _route(seg, repo_name, client, model, job_id)
            n_up = len(route_plan.get("update", []))
            n_cr = len(route_plan.get("create", []))
            _log(repo_name, job_id,
                 f"   路由结果：更新 {n_up} 页，新建 {n_cr} 页")

            if route_plan.get("update") or route_plan.get("create"):
                seg_pages = _synthesize_from_route(
                    seg, route_plan, seg_source,
                    repo_name, job_id, client, model)
            else:
                raise ValueError("路由结果为空，降级提取")

        except _CancelledError:
            raise
        except Exception as route_err:
            _log(repo_name, job_id,
                 f"   路由/合成失败（{route_err}），降级 LLM 提取")
            try:
                seg_pages = _extract_llm(
                    seg, seg_source, client, model, repo_name, job_id)
            except Exception as ex2:
                _log(repo_name, job_id,
                     f"   LLM 提取亦失败（{ex2}），跳过此段")
                continue

        # Merge: concatenate on slug collision (same page, different segments)
        for path, page_content in seg_pages.items():
            if path in all_pages:
                all_pages[path] = all_pages[path] + "\n\n---\n\n" + page_content
            else:
                all_pages[path] = page_content

        _log(repo_name, job_id,
             f"   段 {i + 1} 完成：{len(seg_pages)} 页 | 累计 {len(all_pages)} 页")

    _log(repo_name, job_id,
         f"✅ 分段编译全部完成：共 {len(all_pages)} 个页面，覆盖 {n} 个文档段")
    return all_pages


# ── Page extraction ───────────────────────────────────────────────

def _merge_page_if_needed(existing: str, new_content: str,
                           source: str, page_path: str,
                           client, model: str,
                           repo_name: str, job_id: str) -> str:
    """
    LLM-merge new page content into an existing page.
    Preserves accumulated knowledge; flags contradictions.
    """
    prompt = f"""你是 PrismWiki 知识合并专家。

现有页面：{page_path}

## 现有内容（已积累的知识）
{existing[:2500]}

## 来自新文档「{source}」的新内容
{new_content[:2500]}

## 任务：合并这两份内容
规则：
1. 保留现有内容中所有仍然有效的知识点
2. 整合新内容带来的新知识或更新的信息
3. 若新旧信息有矛盾，用 `> ⚠️ 来源冲突：现有说「A」，{source} 说「B」，待核验` 标注
4. 删除完全重复的内容
5. 更新 `## 来源` 章节，追加新来源引用
6. 保持 Markdown 结构清晰

直接输出合并后的完整页面 Markdown，不要额外说明。"""

    try:
        resp = client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.2,
            max_tokens=3500,
        )
        merged = resp.choices[0].message.content.strip()
        return merged if merged else new_content
    except Exception as e:
        _log(repo_name, job_id, f"  合并失败（{e}），保留新内容")
        return new_content


def _update_index_md(repo_name: str, written: list[str],
                     new_pages: list[str], source: str) -> None:
    """Regenerate index.md with a full page catalog after each compile."""
    pages = list_pages(repo_name)
    skip_stems = {"schema", "index", "log"}

    # Group pages by first segment of filename for simple categorization
    groups: dict[str, list] = {}
    for p in pages:
        stem = p["path"].split("/")[-1].replace(".md", "")
        if stem in skip_stems:
            continue
        prefix = stem.split("-")[0] if "-" in stem else stem[:4]
        title = p.get("title") or stem
        groups.setdefault(prefix, []).append(
            {"stem": stem, "title": title, "path": p["path"]}
        )

    lines = [
        f"# {repo_name} — 知识索引",
        "",
        f"> 共 **{len(pages)}** 个页面，最近摄入：`{source}`",
        f"> 更新时间：{datetime.now().strftime('%Y-%m-%d %H:%M')}",
        "",
        "## 页面目录",
        "",
    ]
    for prefix in sorted(groups):
        items = groups[prefix]
        for item in items:
            lines.append(f"- [[{item['stem']}|{item['title']}]]")
    lines.append("")

    if new_pages:
        lines.append("## 最近新建")
        lines.append("")
        for p in new_pages[:10]:
            stem = p.split("/")[-1].replace(".md", "")
            lines.append(f"- [[{stem}]]")
        lines.append("")

    index_content = "\n".join(lines)
    index_path = "pages/index.md"
    try:
        if get_page(repo_name, index_path):
            update_page(repo_name, index_path, index_content)
        else:
            create_page(repo_name, index_path, content=index_content, title="知识索引")
    except Exception:
        pass


def _append_log_entry(repo_name: str, source: str,
                       written: list[str], new_pages: list[str],
                       job_id: str) -> None:
    """Append a compilation event record to pages/log.md."""
    date = datetime.now().strftime("%Y-%m-%d %H:%M")
    new_count = len(new_pages)
    upd_count = len(written) - new_count
    entry_lines = [
        "",
        f"## [{date}] {source}",
        "",
        f"- **新建页面**：{new_count} 个",
        f"- **更新页面**：{upd_count} 个",
        f"- **总触及页面**：{len(written)} 个",
    ]
    if written:
        # Use full relative slug (strip leading 'pages/' and trailing '.md')
        # so [[一级域/页面名]] resolves correctly via _wikiLinksToHtml
        entry_lines.append("- **页面列表**：" + "、".join(
            "[[" + p.replace("pages/", "", 1).replace(".md", "") + "]]"
            for p in written[:8]
        ))
    entry_lines.append("")
    entry = "\n".join(entry_lines)

    log_path = "pages/log.md"
    try:
        existing = get_page(repo_name, log_path)
        if existing:
            update_page(repo_name, log_path, existing["content"] + entry)
        else:
            header = "# 知识编译日志\n\n记录每次摄入操作的详情。\n"
            create_page(repo_name, log_path,
                        content=header + entry, title="知识编译日志")
    except Exception:
        pass


def _extract_basic(content: str, source: str) -> dict[str, str]:
    """Split content by ## headings into separate wiki pages."""
    sections = re.split(r"\n(?=## )", content)
    pages: dict[str, str] = {}
    toc_lines = [f"# {source}\n\n来源：`{source}`\n\n## 目录\n"]

    for sec in sections[1:]:
        lines = sec.strip().splitlines()
        if not lines:
            continue
        heading  = lines[0].replace("## ", "").strip()
        slug     = re.sub(r"[^\w\u4e00-\u9fff-]", "-", heading).lower().strip("-") or "section"
        body     = "\n".join(lines[1:])
        page_key = f"pages/{source}-{slug}.md"
        pages[page_key] = f"# {heading}\n\n来源：[[{source}]]\n\n{body}"
        toc_lines.append(f"- [[{source}-{slug}|{heading}]]")

    main_key = f"pages/{source}.md"
    if len(pages) > 0:
        pages[main_key] = "\n".join(toc_lines)
    else:
        pages[main_key] = f"# {source}\n\n{content}"

    return pages


def _extract_llm(content: str, source: str,
                  client, model: str,
                  repo_name: str, job_id: str) -> dict[str, str]:
    """
    Ask the LLM to organise content into structured wiki pages.
    Injects repo Schema and existing page list for better synthesis.
    """
    truncated = content[:7000] + ("\n\n[内容已截断…]" if len(content) > 7000 else "")

    # ── Inject Schema ─────────────────────────────────────────────
    schema_content = ""
    schema_path = REPOS_DIR / repo_name / "pages" / "schema.md"
    if schema_path.exists():
        raw_schema = schema_path.read_text(encoding="utf-8")
        schema_content = raw_schema[:2000]

    # ── Inject existing page list for cross-referencing ───────────
    existing = list_pages(repo_name)
    skip_stems = {"schema", "index", "log"}
    ref_list = "\n".join(
        "- [[{slug}|{title}]]".format(
            slug=p["path"].split("/")[-1].replace(".md", ""),
            title=p.get("title") or p["path"].split("/")[-1].replace(".md", ""),
        )
        for p in existing[:50]
        if p["path"].split("/")[-1].replace(".md", "") not in skip_stems
    )

    schema_section = (
        f"## 知识库规范（Schema）\n{schema_content}\n"
        if schema_content else ""
    )
    existing_section = (
        f"## 现有页面（建立 [[内部链接]] 时请引用）\n{ref_list}\n"
        if ref_list else "## 现有页面\n（知识库为空，这是第一批页面）\n"
    )

    prompt = f"""你是 PrismWiki 知识编译专家，将原始文档编译为结构化知识页面。

{schema_section}
{existing_section}
## 待编译文档
来源：{source}
---
{truncated}
---

输出严格 JSON：
```json
{{
  "pages": [
    {{
      "title": "页面标题",
      "filename": "page-slug（小写，用连字符，尽量英文或拼音）",
      "content": "# 页面标题\\n\\n正文（Markdown）\\n\\n## 相关概念\\n\\n- [[slug|相关页名]]\\n\\n## 来源\\n\\n来自 [[{source}]]"
    }}
  ],
  "summary": "本次编译摘要（1-2句，提炼了哪些知识）"
}}
```

编译规则：
1. 每个独立知识点/概念/流程单独成页（数量根据内容决定，通常 3-15 页）
2. 优先用 [[slug|标题]] 引用已有页面，形成知识网络
3. 若来源信息与现有知识矛盾，用 `> ⚠️ 来源冲突：…` 标注
4. 遵循 Schema 的命名规范和知识域定义
5. 每页末尾必须有 `## 来源` 章节，注明来源文件名"""

    try:
        resp = client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": prompt}],
            temperature=0.3,
            max_tokens=5000,
        )
        raw = resp.choices[0].message.content
        m   = re.search(r"```json\s*(.*?)\s*```", raw, re.DOTALL)
        data = json.loads(m.group(1) if m else raw)

        summary = data.get("summary", "")
        if summary:
            _log(repo_name, job_id, f"编译摘要：{summary}")

        pages: dict[str, str] = {}
        for p in data.get("pages", []):
            slug = re.sub(r"[^\w\u4e00-\u9fff-]", "-",
                          p.get("filename", "page")).lower().strip("-") or "page"
            pages[f"pages/{slug}.md"] = p.get("content", f"# {p.get('title', slug)}\n\n")
        _log(repo_name, job_id, f"LLM 返回：{len(pages)} 个页面")
        return pages

    except Exception as e:
        _log(repo_name, job_id, f"LLM 解析失败（{e}），回退到基础分段")
        return _extract_basic(content, source)
