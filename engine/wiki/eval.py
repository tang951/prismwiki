from __future__ import annotations
"""
PrismWiki · 知识评测飞轮 (KnowledgeEval Loop)
───────────────────────────────────────────────
生成评测集 → 业务评审 → 确认写入知识库 → Prism Agent 优化

存储结构：
  .meta/evals/{eval_id}.json    — 评测集完整内容
  .meta/evals/eval_history.json — 历史汇总（准确率趋势）
  pages/FAQ/{slug}.md           — 确认的 Q&A wiki 页面
  pages/eval_summary.md         — Agent 上下文注入摘要
"""
import json
import re
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator

from .repo import _meta_dir
from .wiki_page import create_page, get_page, list_pages, update_page


# ─── Storage helpers ──────────────────────────────────────────────────────────

def _evals_dir(repo_name: str) -> Path:
    d = _meta_dir(repo_name) / "evals"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _eval_file(repo_name: str, eval_id: str) -> Path:
    return _evals_dir(repo_name) / f"{eval_id}.json"


def _history_file(repo_name: str) -> Path:
    return _evals_dir(repo_name) / "eval_history.json"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


_eval_lock = threading.Lock()


def _save_eval(repo_name: str, eval_set: dict) -> None:
    path = _eval_file(repo_name, eval_set["id"])
    with _eval_lock:
        path.write_text(
            json.dumps(eval_set, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )


# ─── Stats ────────────────────────────────────────────────────────────────────

def _empty_stats() -> dict:
    return {"total": 0, "correct": 0, "wrong": 0, "partial": 0, "reviewed": 0, "accuracy": 0.0}


def _compute_stats(items: list) -> dict:
    total    = len(items)
    correct  = sum(1 for i in items if i.get("review") == "correct")
    wrong    = sum(1 for i in items if i.get("review") == "wrong")
    partial  = sum(1 for i in items if i.get("review") == "partial")
    reviewed = correct + wrong + partial
    accuracy = round(correct / reviewed * 100, 1) if reviewed > 0 else 0.0
    return {
        "total": total, "correct": correct, "wrong": wrong,
        "partial": partial, "reviewed": reviewed, "accuracy": accuracy,
    }


# ─── Page sampling for eval ───────────────────────────────────────────────────

_SKIP_STEMS = frozenset({"schema", "index", "log", "_index", "eval_summary"})


def _sample_pages(repo_name: str, n: int = 4) -> list[dict]:
    """
    Smart page sampling for Q&A generation.
    Priority order: most-linked > recently updated > the rest.
    Returns [{path, title, content}] with full page content (≤2000 chars).
    """
    all_pages = [
        p for p in list_pages(repo_name)
        if p["path"].split("/")[-1].replace(".md", "") not in _SKIP_STEMS
    ]
    if not all_pages:
        return []

    # Build incoming-link map from graph
    try:
        from .graph import get_graph
        incoming: dict[str, int] = {}
        for edge in get_graph(repo_name).get("edges", []):
            tgt = edge["target"] if isinstance(edge["target"], str) else edge["target"].get("id", "")
            incoming[tgt] = incoming.get(tgt, 0) + 1
        def _rank(p: dict) -> int:
            return incoming.get(p["path"].split("/")[-1].replace(".md", ""), 0)
        all_pages.sort(key=_rank, reverse=True)
    except Exception:
        pass

    # Sample with category diversity
    selected: list[dict] = []
    seen_cats: set = set()
    for p in all_pages:
        if len(selected) >= n:
            break
        cat = p.get("category", "")
        if cat not in seen_cats or len(seen_cats) >= 3:
            selected.append(p)
            seen_cats.add(cat)

    # Backfill if needed
    for p in all_pages:
        if len(selected) >= n:
            break
        if p not in selected:
            selected.append(p)

    # Fetch full content
    result: list[dict] = []
    for p in selected[:n]:
        page_data = get_page(repo_name, p["path"])
        if page_data:
            result.append({
                "path":    p["path"],
                "title":   p.get("title") or p["path"].split("/")[-1].replace(".md", ""),
                "content": page_data.get("content", "")[:2000],
            })
    return result


# ─── LLM prompt builders ──────────────────────────────────────────────────────

_STRATEGY_DESC = {
    "coverage": (
        "覆盖测试：基于知识库已有内容，提出用户在实际使用中最常见的问题。"
        "问题应能通过知识库内容直接、完整地回答。"
    ),
    "gap": (
        "空白探测：识别知识库内容的盲区，提出用户会问但知识库可能无法完整回答的问题。"
        "聚焦业务流程衔接、跨页面关联、上下游依赖场景。"
    ),
    "boundary": (
        "边界测试：针对规则细节、特殊场景、例外条件，提出需要精确理解的边界问题。"
        "典型形式：'当X同时满足Y时…'、'如果A，是否影响B…'"
    ),
}


def _qa_generation_prompt(pages: list[dict], strategy: str, schema_hint: str) -> str:
    pages_block = "\n".join(
        f"\n---\n### [{p['title']}]  路径: {p['path']}\n{p['content'][:900]}"
        for p in pages
    )
    strategy_desc = _STRATEGY_DESC.get(strategy, _STRATEGY_DESC["coverage"])
    schema_block  = f"\n## 知识库规范（schema.md 节选）\n{schema_hint}" if schema_hint else ""
    sample_path   = pages[0]["path"] if pages else "pages/示例.md"

    return f"""你是企业知识库评测专家。基于以下知识库内容，按指定策略生成 3-4 个高质量问答对。

## 评测策略
{strategy_desc}

## 知识库内容
{pages_block}
{schema_block}

## 输出格式（严格 JSON 数组，不加任何其他文字或 markdown 包裹）
[
  {{
    "question": "问题（清晰具体，贴近真实用户提问方式）",
    "answer": "基于知识库内容的准确回答（2-4 句，简洁有用）",
    "source_pages": ["{sample_path}"],
    "confidence": 0.85
  }}
]

要求：
- 每个问题必须锚定到知识库的具体内容，不要泛化
- confidence 范围 0.6-1.0，反映对答案准确性的把握
- source_pages 填写实际来源页面的路径（可填多个）
- 当前策略类型：{strategy}"""


# ─── Generation (SSE stream) ──────────────────────────────────────────────────

def generate_eval_set_stream(
    repo_name: str,
    client,
    model: str,
    n_questions: int = 10,
    eval_id:     str | None = None,
) -> Iterator[dict]:
    """
    Generator that yields event dicts while building the eval set.
    Events: start | strategy | item | progress | warning | done | error
    Saves the eval set to disk on completion.
    """
    eval_id = eval_id or str(uuid.uuid4())[:8]

    eval_set: dict = {
        "id":          eval_id,
        "repo":        repo_name,
        "status":      "generating",
        "items":       [],
        "stats":       _empty_stats(),
        "created_at":  _now(),
        "reviewed_at": None,
        "applied_at":  None,
    }
    _save_eval(repo_name, eval_set)
    yield {"type": "start", "eval_id": eval_id, "message": "开始生成评测集…"}

    # Schema hint for context
    try:
        from .brain import get_schema_content
        schema_hint = get_schema_content(repo_name)[:400]
    except Exception:
        schema_hint = ""

    strategies = [
        ("coverage", "覆盖测试"),
        ("gap",      "空白探测"),
        ("boundary", "边界测试"),
    ]

    items: list[dict] = []
    item_idx = 0

    for strat_key, strat_label in strategies:
        if len(items) >= n_questions:
            break

        remaining  = n_questions - len(items)
        n_this_strat = min(4, max(3, -(-remaining // max(1, len(strategies)))))  # ceil div

        yield {
            "type":     "strategy",
            "strategy": strat_key,
            "label":    strat_label,
            "message":  f"正在生成「{strat_label}」问题（目标 {n_this_strat} 条）…",
        }

        sample = _sample_pages(repo_name, n=3)
        if not sample:
            yield {"type": "warning", "message": "知识库页面为空，跳过生成"}
            break

        prompt = _qa_generation_prompt(sample, strat_key, schema_hint)

        try:
            # ── 流式调用，实时推送 token ──────────────────────────────
            stream_resp = client.chat.completions.create(
                model=model,
                messages=[{"role": "user", "content": prompt}],
                temperature=0.5,
                max_tokens=2000,
                stream=True,
            )
            raw = ""
            for chunk in stream_resp:
                delta = chunk.choices[0].delta if chunk.choices else None
                token = (getattr(delta, "content", None) or "") if delta else ""
                if token:
                    raw += token
                    yield {"type": "llm_token", "token": token, "strategy": strat_key}

            # ── 解析 JSON ─────────────────────────────────────────────
            raw = raw.strip()
            raw = re.sub(r"^```[^\n]*\n?", "", raw)
            raw = re.sub(r"\n?```$", "", raw)
            m = re.search(r"\[[\s\S]*\]", raw)
            if not m:
                yield {"type": "warning", "message": f"解析失败（{strat_label}），跳过此策略"}
                continue

            qa_list: list = json.loads(m.group(0))

            for qa in qa_list[:n_this_strat]:
                if len(items) >= n_questions:
                    break
                question = (qa.get("question") or "").strip()
                answer   = (qa.get("answer")   or "").strip()
                if not question or not answer:
                    continue

                item: dict = {
                    "id":           f"{eval_id}-{item_idx:02d}",
                    "strategy":     strat_key,
                    "question":     question,
                    "answer":       answer,
                    "source_pages": qa.get("source_pages") or [],
                    "confidence":   float(qa.get("confidence", 0.75)),
                    "review":       None,   # "correct" | "wrong" | "partial"
                    "correction":   None,   # user-supplied correct answer
                    "wiki_path":    None,   # set after apply
                }
                items.append(item)
                item_idx += 1

                yield {
                    "type":     "item",
                    "item":     item,
                    "progress": len(items) / n_questions,
                    "message":  f"已生成 {len(items)}/{n_questions}",
                }

        except json.JSONDecodeError as exc:
            yield {"type": "warning", "message": f"JSON 解析错误（{strat_label}）: {exc}"}
        except Exception as exc:
            yield {"type": "warning", "message": f"生成失败（{strat_label}）: {exc}"}

    eval_set["items"]  = items
    eval_set["stats"]  = _compute_stats(items)
    eval_set["status"] = "pending_review" if items else "error"
    _save_eval(repo_name, eval_set)

    yield {
        "type":    "done",
        "eval_id": eval_id,
        "total":   len(items),
        "message": f"评测集生成完成，共 {len(items)} 条，可开始评审",
    }


# ─── CRUD ─────────────────────────────────────────────────────────────────────

def get_eval_set(repo_name: str, eval_id: str) -> dict | None:
    path = _eval_file(repo_name, eval_id)
    if not path.exists():
        return None
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def list_eval_sets(repo_name: str) -> list[dict]:
    """Return eval set summaries (newest first)."""
    results: list[dict] = []
    for f in _evals_dir(repo_name).glob("*.json"):
        if f.stem == "eval_history":
            continue
        try:
            data = json.loads(f.read_text(encoding="utf-8"))
            results.append({
                "id":          data["id"],
                "status":      data.get("status"),
                "stats":       data.get("stats", _empty_stats()),
                "created_at":  data.get("created_at"),
                "reviewed_at": data.get("reviewed_at"),
                "applied_at":  data.get("applied_at"),
            })
        except Exception:
            pass
    results.sort(key=lambda x: x.get("created_at", ""), reverse=True)
    return results


# ─── Review ───────────────────────────────────────────────────────────────────

def submit_review(repo_name: str, eval_id: str, reviews: list[dict]) -> dict:
    """
    Save human review results.

    reviews: [{id, review: "correct"|"wrong"|"partial", correction?: str}]
    Returns updated eval set dict.
    """
    eval_set = get_eval_set(repo_name, eval_id)
    if not eval_set:
        raise ValueError(f"评测集 {eval_id} 不存在")

    rev_map = {r["id"]: r for r in reviews}
    for item in eval_set["items"]:
        if item["id"] in rev_map:
            r = rev_map[item["id"]]
            item["review"]     = r.get("review")
            item["correction"] = (r.get("correction") or "").strip() or None

    eval_set["stats"]       = _compute_stats(eval_set["items"])
    eval_set["status"]      = "reviewed"
    eval_set["reviewed_at"] = _now()
    _save_eval(repo_name, eval_set)
    return eval_set


# ─── Apply ────────────────────────────────────────────────────────────────────

def _assemble_feedback_material(eval_set: dict) -> str:
    """
    Build a structured Markdown document from reviewed eval items.
    This document is submitted through the compile pipeline for
    proper knowledge fusion rather than direct page writes.
    """
    items      = eval_set.get("items", [])
    eval_id    = eval_set.get("id", "")
    now        = datetime.now().strftime("%Y-%m-%d %H:%M")

    confirmed  = [i for i in items if i.get("review") in ("correct", "partial")]
    corrections = [i for i in items if i.get("review") == "wrong" and i.get("correction")]

    if not confirmed and not corrections:
        return ""

    strat_labels = {"coverage": "覆盖测试", "gap": "空白探测", "boundary": "边界测试"}

    lines: list[str] = [
        f"# 评测飞轮知识更新 · {now}",
        "",
        f"> 来源：知识评测飞轮 · 评测集 #{eval_id}",
        f"> 类型：已验证知识（{len(confirmed)} 条）+ 错误修正（{len(corrections)} 条）",
        "> 说明：以下内容已经人工确认，请整合入知识库相应页面；修正内容应覆盖原有错误描述",
        "",
    ]

    if confirmed:
        lines += ["## 已验证知识（请合并入对应知识页面）", ""]
        for item in confirmed:
            q          = item.get("question", "")
            best_ans   = item.get("correction") or item.get("answer", "")
            src_pages  = item.get("source_pages") or []
            review_lbl = "完整正确" if item.get("review") == "correct" else "部分正确（已人工补充）"
            strat_lbl  = strat_labels.get(item.get("strategy", ""), "评测验证")

            lines += [
                f"### 问：{q}",
                f"> 评测类型：{strat_lbl} · 评审结果：{review_lbl}",
                "",
                f"**答：** {best_ans}",
                "",
            ]
            if src_pages:
                refs = "、".join(
                    f"[[{p.split('/')[-1].replace('.md','')}]]" for p in src_pages
                )
                lines += [f"来源页面：{refs}", ""]
            lines += ["---", ""]

    if corrections:
        lines += ["## 错误修正（应覆盖知识库中的错误内容）", ""]
        for item in corrections:
            q         = item.get("question", "")
            wrong_ans = item.get("answer", "")
            correct   = item.get("correction", "")
            src_pages = item.get("source_pages") or []

            lines += [
                f"### 问：{q}",
                "> ⚠️ 以下为修正内容，应覆盖知识库中的对应错误描述",
                "",
                f"❌ 原回答（错误）：{wrong_ans}",
                "",
                f"✅ 正确答案（人工确认）：{correct}",
                "",
            ]
            if src_pages:
                refs = "、".join(
                    f"[[{p.split('/')[-1].replace('.md','')}]]" for p in src_pages
                )
                lines += [f"需修正的页面：{refs}", ""]
            lines += ["---", ""]

    return "\n".join(lines)


def apply_eval_results(
    repo_name: str,
    eval_id:   str,
    client,
    model:     str,
) -> dict:
    """
    Submit eval review results through the compile pipeline for proper knowledge fusion.

    Assembles confirmed Q&As and corrections into a structured Markdown document,
    then calls start_feedback_compile() so the pipeline handles:
      Route → Synthesize → Write → Index
    All steps are recorded in the compile log identically to a normal material compile.

    Returns {"job_id": ..., "eval_id": ...} on success.
    Returns {"total_written": 0, ...} if nothing to apply (no reviewed items).
    """
    eval_set = get_eval_set(repo_name, eval_id)
    if not eval_set:
        raise ValueError(f"评测集 {eval_id} 不存在")

    feedback_md = _assemble_feedback_material(eval_set)
    if not feedback_md.strip():
        return {
            "job_id": None,
            "eval_id": eval_id,
            "total_written": 0,
            "total_corrected": 0,
            "message": "无已评审内容，跳过",
        }

    from .compile import start_feedback_compile
    items_count = len(eval_set.get("items", []))
    job_id = start_feedback_compile(
        repo_name,
        feedback_md,
        f"评测写回·{items_count}条",
        client,
        model,
        source_type="eval",
    )

    eval_set["status"]          = "applied"
    eval_set["applied_at"]      = _now()
    eval_set["compile_job_id"]  = job_id
    _save_eval(repo_name, eval_set)

    _update_history(repo_name, eval_set)
    _write_eval_summary(repo_name)

    return {
        "job_id":  job_id,
        "eval_id": eval_id,
        "total_written":   sum(1 for i in eval_set["items"] if i.get("review") in ("correct","partial")),
        "total_corrected": sum(1 for i in eval_set["items"] if i.get("review") == "wrong" and i.get("correction")),
        "accuracy": eval_set["stats"].get("accuracy", 0),
    }


# ─── History & eval_summary ───────────────────────────────────────────────────

def _update_history(repo_name: str, eval_set: dict) -> None:
    hp = _history_file(repo_name)
    try:
        hist = json.loads(hp.read_text(encoding="utf-8")) if hp.exists() else {}
    except Exception:
        hist = {}

    hist.setdefault("entries", [])
    hist.setdefault("corrections", [])   # append-only correction log
    hist.setdefault("weak_spots", {})    # topic → accumulated error count

    hist["entries"].append({
        "eval_id":    eval_set["id"],
        "created_at": eval_set.get("created_at"),
        "applied_at": eval_set.get("applied_at"),
        "stats":      eval_set.get("stats", _empty_stats()),
    })
    hist["entries"] = hist["entries"][-20:]

    # Append new corrections from this eval (never overwrite)
    for item in eval_set.get("items", []):
        if item.get("review") in ("wrong", "partial") and item.get("correction"):
            hist["corrections"].append({
                "eval_id":    eval_set["id"],
                "applied_at": eval_set.get("applied_at", _now()),
                "question":   item.get("question", ""),
                "correction": item.get("correction", ""),
                "source":     item.get("source_pages") or [],
                "verdict":    item.get("review", "wrong"),
            })
    hist["corrections"] = hist["corrections"][-50:]  # keep last 50

    # Accumulate weak spot counts per page
    for item in eval_set.get("items", []):
        if item.get("review") == "wrong":
            for sp in item.get("source_pages") or []:
                stem = sp.split("/")[-1].replace(".md", "")
                hist["weak_spots"][stem] = hist["weak_spots"].get(stem, 0) + 1

    hist["updated_at"] = _now()
    hp.write_text(json.dumps(hist, ensure_ascii=False, indent=2), encoding="utf-8")


def get_eval_history(repo_name: str) -> dict:
    hp = _history_file(repo_name)
    if not hp.exists():
        return {"entries": [], "trend": []}
    try:
        hist  = json.loads(hp.read_text(encoding="utf-8"))
        trend = [
            {
                "date":     (e.get("applied_at") or "")[:10],
                "accuracy": e.get("stats", {}).get("accuracy", 0),
            }
            for e in hist.get("entries", [])
        ]
        hist["trend"] = trend
        return hist
    except Exception:
        return {"entries": [], "trend": []}


def _write_eval_summary(repo_name: str) -> None:
    """
    Write/update pages/eval_summary.md.

    Design principles:
    - Correction log is append-only (read from history JSON, never lost on re-write)
    - Weak-spot table accumulates across ALL eval rounds, not just recent 5
    - First ~400 chars are Agent-injectable prescriptions (high signal, low noise)
    - Full history table and correction log follow for human review
    """
    hp = _history_file(repo_name)
    try:
        hist = json.loads(hp.read_text(encoding="utf-8")) if hp.exists() else {}
    except Exception:
        hist = {}

    entries     = hist.get("entries", [])
    corrections = hist.get("corrections", [])   # append-only, all rounds
    weak_spots  = hist.get("weak_spots", {})    # accumulated page error counts
    trend       = hist.get("trend", [])

    if not entries:
        return

    # Load last 3 eval sets for per-strategy accuracy
    recent_evals: list[dict] = []
    for entry in entries[-3:]:
        ev = get_eval_set(repo_name, entry.get("eval_id", ""))
        if ev:
            recent_evals.append(ev)

    strat_stats: dict[str, dict] = {}
    for ev in recent_evals:
        for item in ev.get("items", []):
            s = item.get("strategy", "coverage")
            strat_stats.setdefault(s, {"correct": 0, "total": 0})
            if item.get("review") is not None:
                strat_stats[s]["total"] += 1
                if item.get("review") == "correct":
                    strat_stats[s]["correct"] += 1

    strat_labels = {"coverage": "覆盖测试", "gap": "空白探测", "boundary": "边界测试"}
    strat_lines  = ""
    weak_domains: list[str] = []
    for sk, sl in strat_labels.items():
        ss = strat_stats.get(sk, {})
        if ss.get("total", 0) > 0:
            acc = round(ss["correct"] / ss["total"] * 100)
            strat_lines += f"- {sl}：{acc}% 准确率（{ss['correct']}/{ss['total']}）\n"
            if acc < 60:
                weak_domains.append(sl)

    # Trend sentence
    if len(trend) >= 2:
        trend_desc = (
            f"准确率从 {trend[0]['accuracy']}% 提升至 {trend[-1]['accuracy']}%（{len(trend)} 轮迭代）"
        )
    elif trend:
        trend_desc = f"当前准确率：{trend[-1]['accuracy']}%（第 {len(entries)} 轮评测）"
    else:
        latest_acc = entries[-1].get("stats", {}).get("accuracy", 0) if entries else 0
        trend_desc = f"当前准确率：{latest_acc}%（第 {len(entries)} 轮评测）"

    # Knowledge prescriptions derived from weak domains + weak spots
    prescriptions: list[str] = []
    if "空白探测" in weak_domains:
        prescriptions.append(
            "空白探测偏低：跨模块、业务衔接类问题需主动补充上下游依赖，不局限单一页面"
        )
    if "边界测试" in weak_domains:
        prescriptions.append(
            "边界测试偏低：规则细节、特殊场景需明确说明例外条件和适用范围"
        )
    if weak_spots:
        top_errors = sorted(weak_spots.items(), key=lambda x: -x[1])[:3]
        pages_str  = "、".join(f"[[{p}]]({n}次)" for p, n in top_errors)
        prescriptions.append(f"高频出错页面，回答时格外谨慎：{pages_str}")
    if corrections:
        prescriptions.append(
            f"已累积 {len(corrections)} 条用户修正，回答前先检索修正记录"
        )
    if not prescriptions:
        prescriptions.append("知识库覆盖良好，保持定期评测节奏")

    now = datetime.now().strftime("%Y-%m-%d")

    # History table (last 10)
    table_rows = "".join(
        f"| {i+1} | {(e.get('applied_at') or '')[:10]} "
        f"| {e.get('stats',{}).get('accuracy',0)}% "
        f"| {e.get('stats',{}).get('correct',0)} "
        f"| {e.get('stats',{}).get('wrong',0)} "
        f"| {e.get('stats',{}).get('partial',0)} "
        f"| {e.get('eval_id','')[:8]} |\n"
        for i, e in enumerate(entries[-10:])
    )

    # Weak-spot table (top 10, accumulated across all rounds)
    weak_table = ""
    if weak_spots:
        sorted_spots = sorted(weak_spots.items(), key=lambda x: -x[1])[:10]
        weak_table = (
            "\n\n## 薄弱知识点（累积）\n\n"
            "| 页面 | 累计出错次数 |\n"
            "|------|------------|\n"
            + "".join(f"| [[{p}]] | {n} |\n" for p, n in sorted_spots)
        )

    # Append-only correction log (last 10)
    corr_section = ""
    if corrections:
        corr_lines = []
        for c in corrections[-10:]:
            src = "、".join(
                f"[[{p.split('/')[-1].replace('.md','')}]]" for p in c.get("source", [])
            ) or "（无来源）"
            date_str = (c.get("applied_at") or "")[:10]
            verdict_label = {"wrong": "✗ 错误", "partial": "~ 部分"}.get(c.get("verdict", "wrong"), "✗")
            corr_lines.append(
                f"- `{date_str}` {verdict_label}  \n"
                f"  **问**：{c['question'][:60]}  \n"
                f"  **修正**：{c['correction'][:80]}  \n"
                f"  来源：{src}"
            )
        corr_section = (
            "\n\n## 修正追踪（全历史，共 " + str(len(corrections)) + " 条）\n\n"
            + "\n".join(corr_lines)
        )

    content = (
        f"# 评测汇总 (eval_summary)\n\n"
        f"> 自动维护 · 最后更新：{now}\n"
        f"> **Prism Agent 必须参考知识处方章节优化回答质量**\n\n"
        f"## 知识处方（Agent 回答时遵循，优先级最高）\n\n"
        + "\n".join(f"- {p}" for p in prescriptions)
        + f"\n\n## 整体趋势\n\n{trend_desc}\n\n"
        f"## 领域准确率（最近 {len(recent_evals)} 轮）\n\n"
        f"{strat_lines or '暂无数据'}"
        + weak_table
        + corr_section
        + f"\n\n## 评测历史\n\n"
        f"| 轮次 | 日期 | 准确率 | 正确 | 错误 | 部分 | 评测集 |\n"
        f"|------|------|--------|------|------|------|--------|\n"
        f"{table_rows}"
    )

    summary_path = "pages/eval_summary.md"
    try:
        if get_page(repo_name, summary_path):
            update_page(repo_name, summary_path, content)
        else:
            create_page(repo_name, summary_path, content=content, title="评测汇总")
        from engine.wiki import vector_store as _vs
        _vs.upsert_page(repo_name, summary_path, content, "评测汇总")
    except Exception:
        pass
