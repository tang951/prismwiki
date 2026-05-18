from __future__ import annotations
"""
Prism Agent — PrismWiki's global knowledge intelligence layer.

Capabilities:
  - Conversational instructions (stream_agent_chat)
  - Hybrid retrieval: vector (top-K=15) + BM25, RRF fusion, MMR diversity, query expansion
  - Knowledge quality lint (run_lint)
  - Q&A write-back via compile pipeline (save_qa_to_wiki)
  - Inline correction via compile pipeline (submit_inline_correction)
"""
import re
import json
import math
import time as _time
import threading as _threading
from pathlib import Path
from datetime import datetime

from .repo import REPOS_DIR, _meta_dir
from .wiki_page import list_pages, get_page, create_page, update_page
from .graph import get_graph, build_graph
from . import vector_store as _vs

# ── In-process caches ──────────────────────────────────────────────

# BM25 corpus cache: (repo, page_count, paths_hash) → list[tuple]
_bm25_cache: dict       = {}
_bm25_lock              = _threading.Lock()

# Short-lived content cache for schema + eval_summary (30s TTL)
_content_cache: dict[str, tuple[float, str]] = {}
_CONTENT_TTL = 30.0


def _bm25_corpus_key(repo_name: str, pages: list) -> tuple:
    return (repo_name, len(pages), hash(frozenset(p["path"] for p in pages)))


def _cached_content(repo_name: str, page_path: str, max_chars: int = 0) -> str:
    """Read a wiki page with 30-second TTL cache."""
    key = f"{repo_name}/{page_path}"
    now = _time.time()
    entry = _content_cache.get(key)
    if entry and now < entry[0]:
        return entry[1][:max_chars] if max_chars else entry[1]
    page    = get_page(repo_name, page_path)
    content = page.get("content", "") if page else ""
    _content_cache[key] = (now + _CONTENT_TTL, content)
    return content[:max_chars] if max_chars else content


def invalidate_brain_cache(repo_name: str) -> None:
    """Call after any page write to keep caches coherent."""
    with _bm25_lock:
        stale = [k for k in _bm25_cache if k[0] == repo_name]
        for k in stale:
            del _bm25_cache[k]
    stale2 = [k for k in _content_cache if k.startswith(f"{repo_name}/")]
    for k in stale2:
        _content_cache.pop(k, None)


# ── Schema page helpers ────────────────────────────────────────────

def get_schema_content(repo_name: str) -> str:
    """Read the schema.md page content — the primary compilation/agent directive."""
    schema_path = REPOS_DIR / repo_name / "pages" / "schema.md"
    if schema_path.exists():
        return schema_path.read_text(encoding="utf-8")
    return ""


def generate_schema_page(repo_name: str, client, model: str) -> str:
    """
    Use AI to generate a full Schema document for the knowledge base.
    Returns the generated Markdown content (does NOT save — caller decides).
    """
    summary = build_global_summary(repo_name)
    prompt = f"""你是知识库结构设计专家。请为知识库「{repo_name}」生成一份完整的 Schema 文档（Markdown 格式）。

## 当前知识库概览
{summary}

## Schema 文档要求
请包含以下所有章节：
1. `# Schema — {repo_name}` 作为标题
2. **知识库定位**（2-3句，描述这个知识库的领域与用途）
3. **命名规范**（文件名、标题、标签的命名规则）
4. **目录结构**（列出 3-7 个主要知识分类及其说明）
5. **AI 编译指令**（告诉 AI 处理原始材料时的重点、格式要求、保留哪些信息）
6. **页面模板**（概念页 / 流程页的 Markdown 模板样例）
7. **材料分级**（T0/T1/T2/T3 与对应处理方式）

输出完整 Markdown，不要额外解释或代码块包裹。"""

    resp = client.chat.completions.create(
        model=model,
        messages=[{"role": "user", "content": prompt}],
        temperature=0.3,
        max_tokens=2500,
    )
    return resp.choices[0].message.content.strip()


# ── Global knowledge summary ───────────────────────────────────────

def build_global_summary(repo_name: str, max_pages: int = 80) -> str:
    """Compact summary of all wiki pages for Prism Agent context."""
    pages = list_pages(repo_name)
    if not pages:
        return "知识库为空，尚无页面。"

    lines = [f"知识库：{repo_name}  共 {len(pages)} 个页面\n"]
    for p in pages[:max_pages]:
        # Skip schema and index in page listing (they are injected separately)
        stem = p["path"].split("/")[-1].replace(".md", "")
        if stem in ("schema", "index"):
            continue
        page_data = get_page(repo_name, p["path"])
        if not page_data:
            continue
        content  = page_data.get("content", "")
        preview  = content[:250].replace("\n", " ").strip()
        if len(content) > 250:
            preview += "…"
        title = p.get("title") or stem
        lines.append(f"**{title}** (`{p['path']}`): {preview}")

    if len(pages) > max_pages:
        lines.append(f"\n[...还有 {len(pages)-max_pages} 个页面未列出]")
    return "\n".join(lines)


# ── Hybrid retrieval: BM25 + Vector + RRF + MMR ───────────────────

_SKIP_STEMS = {"schema", "index", "log", "eval_summary", "_index"}


def _tok_bm25(text: str) -> list[str]:
    """CJK unigram + whitespace tokenizer for BM25."""
    tokens: list[str] = []
    for part in re.split(r'\s+', text.lower()):
        if not part:
            continue
        tokens.append(part)
        for ch in part:
            if '\u4e00' <= ch <= '\u9fff':
                tokens.append(ch)
    return tokens


def _get_bm25_corpus(repo_name: str) -> list[tuple]:
    """Return BM25 corpus, building from disk only on cache miss."""
    pages = list_pages(repo_name)
    if not pages:
        return []
    ck = _bm25_corpus_key(repo_name, pages)
    with _bm25_lock:
        cached = _bm25_cache.get(ck)
    if cached is not None:
        return cached

    corpus: list[tuple] = []
    for p in pages:
        stem = p["path"].split("/")[-1].replace(".md", "")
        if stem in _SKIP_STEMS:
            continue
        page_data = get_page(repo_name, p["path"])
        if not page_data:
            continue
        content = page_data.get("content", "")
        title   = p.get("title") or stem
        toks    = _tok_bm25(title + " " + content)
        corpus.append((p["path"], title, content[:3000], toks))

    with _bm25_lock:
        # Evict other cached versions for this repo, keep cache bounded
        stale = [k for k in _bm25_cache if k[0] == repo_name]
        for k in stale:
            del _bm25_cache[k]
        _bm25_cache[ck] = corpus
    return corpus


def _bm25_search(repo_name: str, query: str, top_k: int = 15) -> list[dict]:
    """BM25 keyword search using cached corpus. Zero disk I/O on cache hit."""
    corpus = _get_bm25_corpus(repo_name)
    if not corpus:
        return []

    query_tokens = set(_tok_bm25(query))
    N  = len(corpus)
    df: dict[str, int] = {}
    for _, _, _, toks in corpus:
        for t in set(toks):
            df[t] = df.get(t, 0) + 1

    k1, b   = 1.5, 0.75
    avg_dl  = sum(len(t) for _, _, _, t in corpus) / N
    results: list[dict] = []

    for path, title, excerpt, toks in corpus:
        dl = len(toks)
        tf_map: dict[str, int] = {}
        for t in toks:
            tf_map[t] = tf_map.get(t, 0) + 1
        score = 0.0
        for qt in query_tokens:
            if qt not in df:
                continue
            tf      = tf_map.get(qt, 0)
            idf     = math.log((N - df[qt] + 0.5) / (df[qt] + 0.5) + 1)
            tf_norm = tf * (k1 + 1) / (tf + k1 * (1 - b + b * dl / avg_dl))
            score  += idf * tf_norm
        if score > 0:
            results.append({"path": path, "title": title, "excerpt": excerpt, "score": score})

    results.sort(key=lambda x: -x["score"])
    return results[:top_k]


def _rrf_fuse(vec_hits: list[dict], bm25_hits: list[dict], k: int = 60) -> list[dict]:
    """Reciprocal Rank Fusion: score = Σ 1/(k + rank) across both lists."""
    scores: dict[str, float] = {}
    meta: dict[str, dict]    = {}
    for rank, h in enumerate(vec_hits):
        p = h["path"]
        scores[p] = scores.get(p, 0) + 1 / (k + rank + 1)
        meta[p]   = h
    for rank, h in enumerate(bm25_hits):
        p = h["path"]
        scores[p] = scores.get(p, 0) + 1 / (k + rank + 1)
        if p not in meta:
            meta[p] = h
    ranked = sorted(scores, key=lambda p: -scores[p])
    return [meta[p] for p in ranked]


def _mmr_filter(hits: list[dict], top_k: int = 8, lambda_: float = 0.7) -> list[dict]:
    """MMR diversity filter using Jaccard overlap on excerpt tokens as similarity proxy."""
    if len(hits) <= top_k:
        return hits

    def _tok_set(text: str) -> set[str]:
        return set(re.sub(r'\s+', ' ', text.lower()).split())

    selected: list[dict] = []
    remaining = list(hits)
    while len(selected) < top_k and remaining:
        if not selected:
            selected.append(remaining.pop(0))
            continue
        sel_toks = [_tok_set(h.get("excerpt", "")) for h in selected]
        best_score, best_idx = -1.0, 0
        for i, cand in enumerate(remaining):
            ct  = _tok_set(cand.get("excerpt", ""))
            rel = cand.get("score", 1 / (i + 1))
            max_sim = max(
                (len(ct & st) / len(ct | st) if ct | st else 0.0) for st in sel_toks
            )
            s = lambda_ * rel - (1 - lambda_) * max_sim
            if s > best_score:
                best_score, best_idx = s, i
        selected.append(remaining.pop(best_idx))
    return selected


def _build_retrieval_context(repo_name: str, query: str) -> tuple[str, list[str]]:
    """
    Parallel hybrid retrieval — no LLM calls, zero blocking.

    Vector search and BM25 run in concurrent threads, results are
    fused with RRF, deduplicated with MMR, and injected with tiered
    context depth (top-3: 2000 chars, rank 4-6: 800 chars).

    Returns (context_str, source_page_paths).
    """
    vec_hits:  list[dict] = []
    bm25_hits: list[dict] = []

    def _run_vector():
        try:
            vec_hits.extend(_vs.search_similar(repo_name, query, n_results=15))
        except Exception:
            pass

    def _run_bm25():
        try:
            bm25_hits.extend(_bm25_search(repo_name, query, top_k=15))
        except Exception:
            pass

    t1 = _threading.Thread(target=_run_vector, daemon=True)
    t2 = _threading.Thread(target=_run_bm25,   daemon=True)
    t1.start(); t2.start()
    t1.join(timeout=8); t2.join(timeout=8)

    if not vec_hits and not bm25_hits:
        return "", []

    fused   = _rrf_fuse(vec_hits, bm25_hits)
    diverse = _mmr_filter(fused, top_k=6)

    if not diverse:
        return "", []

    parts: list[str]  = [f"## 知识库检索结果（{len(diverse)} 个页面）\n"]
    source_paths: list[str] = []

    for rank, h in enumerate(diverse):
        title     = h.get("title") or h["path"].split("/")[-1].replace(".md", "")
        max_chars = 2000 if rank < 3 else 800   # tiered depth
        content   = h.get("excerpt", "")
        if len(content) < max_chars:
            page_data = get_page(repo_name, h["path"])
            if page_data:
                content = page_data.get("content", "")
        content = content[:max_chars]
        parts.append(f"### [[{title}]] (`{h['path']}`)")
        parts.append(content)
        parts.append("")
        source_paths.append(h["path"])

    return "\n".join(parts), source_paths


def _extract_eval_prescriptions(full_summary: str) -> str:
    """
    Extract only the '知识处方' and '薄弱知识点' sections from eval_summary.md.
    Returns a compact string (≤ 500 chars) for injection into Agent system prompt.
    Falls back to first 500 chars of the document if sections aren't found.
    """
    if not full_summary:
        return ""
    result_parts: list[str] = []
    in_section = False
    target_headers = {"知识处方", "薄弱知识点"}
    for line in full_summary.splitlines():
        stripped = line.lstrip("# ").strip()
        if line.startswith("##"):
            in_section = any(h in stripped for h in target_headers)
        if in_section:
            result_parts.append(line)
    text = "\n".join(result_parts).strip()
    if not text:
        # Fallback: first meaningful block after the header
        text = "\n".join(l for l in full_summary.splitlines() if l.strip())[:500]
    return text[:600]


def stream_agent_chat(repo_name: str, instruction: str,
                       client, model: str,
                       retrieval_ctx: str = "",
                       schema_prompt: str = ""):
    """
    Yield text chunks for Prism Agent response.

    Pass retrieval_ctx (pre-built by the route before this call) to
    skip retrieval here and avoid double-work.  Falls back to building
    context on-the-fly when called without pre-built context.
    """
    schema_content = _cached_content(repo_name, "pages/schema.md") or schema_prompt

    if retrieval_ctx:
        knowledge_section = retrieval_ctx
    else:
        ctx, _ = _build_retrieval_context(repo_name, instruction)
        knowledge_section = ctx or ("## 知识库全局概览\n" + build_global_summary(repo_name))

    # Inject only the "知识处方" + "薄弱知识点" sections from eval_summary
    # (first ~500 chars after the header) to minimise context cost
    _full_summary = _cached_content(repo_name, "pages/eval_summary.md", max_chars=0)
    eval_summary_content = _extract_eval_prescriptions(_full_summary)

    system_parts = [
        f"你是 Prism Agent，知识库「{repo_name}」的全局智能体。",
        "你能：分析知识库结构、回答关于知识内容的问题、提出整理建议、生成新知识页面的草稿。",
        "",
        knowledge_section,
    ]
    if schema_content:
        system_parts += ["", "## Schema 规范（知识库约束与编译指令）", schema_content]
    if eval_summary_content:
        system_parts += [
            "",
            "## 知识处方（优先遵循，弥补已知薄弱点）",
            eval_summary_content,
        ]
    system_parts += [
        "",
        "## 回复要求",
        "- 中文，简洁专业",
        "- 如用户要求写新页面，直接输出 Markdown 格式的页面内容",
        "- 引用具体页面时用 `[[页面名]]` 格式",
        "- 回答知识问题时结合知识库内容给出具体、有用的答案",
    ]

    try:
        resp = client.chat.completions.create(
            model=model,
            messages=[
                {"role": "system", "content": "\n".join(system_parts)},
                {"role": "user",   "content": instruction},
            ],
            temperature=0.4,
            max_tokens=2000,
            stream=True,
        )
        for chunk in resp:
            delta = chunk.choices[0].delta
            if hasattr(delta, "content") and delta.content:
                yield delta.content
    except Exception as exc:
        yield f"\n\n[Prism Agent 请求失败：{exc}]"


# ── Knowledge lint ─────────────────────────────────────────────────

# Infrastructure pages — excluded from all issue checks
_LINT_SKIP_STEMS = frozenset({
    "index", "schema", "log", "_index", "eval_summary",
})
# Raw-material / feedback page prefixes — structural orphans expected here
_FEEDBACK_PREFIXES = ("_eval_", "_wiki_", "_corr_", "_know_", "_feedback")

# Schema headings that are system meta (not knowledge domains)
_SCHEMA_META_KWS = frozenset({
    "规范", "指令", "命名", "编译", "格式", "链接", "分级", "定位",
    "标准", "约定", "结构", "说明", "规则", "template", "guideline",
})


def _is_feedback_page(path: str) -> bool:
    stem = path.split("/")[-1].replace(".md", "")
    return any(stem.startswith(p) for p in _FEEDBACK_PREFIXES)


def _is_knowledge_page(path: str) -> bool:
    stem = path.split("/")[-1].replace(".md", "")
    return stem not in _LINT_SKIP_STEMS and not _is_feedback_page(path)


def _page_density(content: str) -> dict:
    """Structural density signals: chars / headings / paragraphs / links / rich."""
    text       = content.strip()
    headings   = len(re.findall(r"^#{1,3}\s", text, re.MULTILINE))
    paragraphs = len([b for b in re.split(r"\n{2,}", text) if b.strip()])
    links      = len(re.findall(r"\[\[.+?\]\]|\[.+?\]\(.+?\)", text))
    chars      = len(text)
    rich       = headings > 0 or paragraphs >= 2 or links > 0
    return {"chars": chars, "headings": headings,
            "paragraphs": paragraphs, "links": links, "rich": rich}


def _lint_history_file(repo_name: str) -> Path:
    return _meta_dir(repo_name) / "lint_history.json"


def _load_lint_history(repo_name: str) -> list:
    f = _lint_history_file(repo_name)
    if f.exists():
        try:
            return json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            pass
    return []


def _append_lint_history(repo_name: str, score: int, generated_at: str) -> None:
    hist = _load_lint_history(repo_name)
    hist.append({"score": score, "at": generated_at})
    hist = hist[-30:]
    f = _lint_history_file(repo_name)
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(hist, ensure_ascii=False), encoding="utf-8")


def _extract_schema_domains(schema_content: str) -> list[str]:
    """
    Extract genuine business knowledge domains from schema.md.
    Skips ## / ### headings that are system meta (naming conventions,
    compiler directives, formatting rules, etc.).
    """
    if not schema_content:
        return []
    domains: list[str] = []
    for m in re.finditer(r"^#{2,3}\s+(.+)", schema_content, re.MULTILINE):
        heading = m.group(1).strip()
        if len(heading) > 30 or not heading:
            continue
        # Reject headings that look like system meta sections
        if any(kw in heading for kw in _SCHEMA_META_KWS):
            continue
        # Keep headings with CJK content or meaningful nouns (≥2 chars)
        if re.search(r"[\u4e00-\u9fff]", heading) or len(heading) >= 4:
            domains.append(heading)
    return domains[:15]


def _batch_semantic_duplicates(repo_name: str, knowledge_pages: list,
                                page_titles: dict) -> list[dict]:
    """
    Detect semantically similar page pairs using a single collection.get()
    to fetch all stored vectors, then compute cosine similarity in-memory.
    NO per-page embedding API calls — O(N²) dot product on local data.
    Falls back to empty list if collection unavailable.
    """
    try:
        from . import vector_store as _vs_mod
        col = _vs_mod._get_collection(repo_name)
        if col.count() == 0:
            return []
        result = col.get(include=["embeddings", "metadatas"])
        ids   = result.get("ids", [])
        vecs  = result.get("embeddings", [])
        metas = result.get("metadatas", [])
        if not ids or not vecs:
            return []
    except Exception:
        return []

    # Build index of eligible pages only
    eligible = {}
    for i, pid in enumerate(ids):
        stem = pid.split("/")[-1].replace(".md", "")
        if stem in _LINT_SKIP_STEMS or _is_feedback_page(pid):
            continue
        eligible[pid] = {"vec": vecs[i], "title": (metas[i] or {}).get("title", stem)}

    if len(eligible) < 2:
        return []

    import math
    def _dot(a: list, b: list) -> float:
        return sum(x * y for x, y in zip(a, b))
    def _norm(a: list) -> float:
        return math.sqrt(sum(x * x for x in a)) or 1.0

    pairs: list[dict] = []
    seen: set[frozenset] = set()
    pid_list = list(eligible.keys())

    for i, p1 in enumerate(pid_list):
        v1 = eligible[p1]["vec"]
        n1 = _norm(v1)
        for p2 in pid_list[i + 1:]:
            key = frozenset([p1, p2])
            if key in seen:
                continue
            v2 = eligible[p2]["vec"]
            sim = _dot(v1, v2) / (n1 * _norm(v2))
            if sim >= 0.92:
                seen.add(key)
                pairs.append({
                    "paths":      [p1, p2],
                    "titles":     [eligible[p1]["title"], eligible[p2]["title"]],
                    "similarity": round(sim, 3),
                    "confidence": "high" if sim >= 0.96 else "med",
                    "impact":     "两个页面内容高度重叠，可能导致用户获取重复/矛盾信息",
                })

    pairs.sort(key=lambda x: -x["similarity"])
    return pairs[:10]


# Mirrors graph.py's _VERSION_SFXRE — strip trailing （2026V1.0）, (v2), 【版本】 etc.
_VERSION_SFXRE = re.compile(r"\s*[（(【\[]\s*.{1,30}?\s*[）)】\]]\s*$")


def _strip_ver(text: str) -> str:
    """Return text without trailing parenthetical version/date suffix."""
    return _VERSION_SFXRE.sub("", text).strip()


def _resolve_wiki_link(raw_ref: str,
                        existing_stems: set,
                        existing_paths_norm: set,
                        title_to_stem: dict[str, str] | None = None) -> bool:
    """
    Return True if [[raw_ref]] resolves to an existing page.

    Resolution order (mirrors graph.py's _resolve()):
      1. Last path segment stem match  ([[Category/Page]] → Page stem)
      2. Normalized full-path match
      3. Exact title match             ([[Page Title (V1.0)]] via title_to_stem)
      4. Fuzzy title match             (strip version suffix, retry 1–3)
    """
    target = raw_ref.split("|")[0].strip()   # drop display alias
    if not target:
        return True   # empty/alias-only ref, ignore

    last_segment = target.split("/")[-1].strip()

    # 1. Stem match
    if last_segment in existing_stems:
        return True

    # 2. Normalised full-path match
    norm = target.lower().replace(" ", "-").replace("_", "-")
    if norm in existing_paths_norm:
        return True

    # 3. Exact title match (covers [[Page H1 Title (with version)]])
    if title_to_stem:
        if last_segment in title_to_stem:
            return True

    # 4. Fuzzy: strip trailing version/date suffix and retry
    base = _strip_ver(last_segment)
    if base and base != last_segment:
        if base in existing_stems:
            return True
        if title_to_stem and base in title_to_stem:
            return True
        base_norm = base.lower().replace(" ", "-").replace("_", "-")
        if base_norm in existing_paths_norm:
            return True

    return False


def _check_broken_links(repo_name: str, pages: list,
                         existing_stems: set,
                         existing_paths_norm: set | None = None,
                         title_to_stem: dict[str, str] | None = None) -> list[dict]:
    """
    Layer 1: find [[WikiLink]] references pointing to non-existent pages.
    Correctly handles path-based refs ([[Category/Page]]) and aliases ([[Page|Display]]).
    Groups multiple broken refs from the same source page to avoid flooding the report.
    """
    if existing_paths_norm is None:
        existing_paths_norm = {
            p["path"].lower().replace("pages/", "").replace(".md", "")
                             .replace(" ", "-").replace("_", "-")
            for p in pages
        }

    # Group broken refs by source page
    by_source: dict[str, dict] = {}
    for p in pages:
        if not _is_knowledge_page(p["path"]):
            continue
        pd = get_page(repo_name, p["path"])
        if not pd:
            continue
        title = p.get("title") or p["path"].split("/")[-1].replace(".md", "")
        refs  = re.findall(r"\[\[([^\]]+)\]\]", pd.get("content", ""))
        missing_refs = [
            r for r in refs
            if not _resolve_wiki_link(r, existing_stems, existing_paths_norm, title_to_stem)
        ]
        if missing_refs:
            by_source[p["path"]] = {
                "path":     p["path"],
                "title":    title,
                "refs":     missing_refs[:10],
                "confidence": "high",
            }

    broken: list[dict] = []
    for src in list(by_source.values())[:10]:
        refs = src["refs"]
        impact = (
            f"页面「{src['title']}」有 {len(refs)} 个断链引用"
            if len(refs) > 1
            else f"页面「{src['title']}」引用了不存在的知识页「{refs[0]}」"
        )
        broken.append({
            "path":       src["path"],
            "title":      src["title"],
            "refs":       refs,        # list for grouped display
            "ref":        refs[0],     # keep single field for compat
            "count":      len(refs),
            "confidence": src["confidence"],
            "impact":     impact,
        })
    return broken


def _load_lint_ignore(repo_name: str) -> set[str]:
    """Load the user-curated list of concept names to suppress from gap reports."""
    f = _meta_dir(repo_name) / "lint_ignore.json"
    if f.exists():
        try:
            return set(json.loads(f.read_text(encoding="utf-8")))
        except Exception:
            pass
    return set()


def lint_add_ignore(repo_name: str, concept: str) -> bool:
    """Add a concept name to the lint ignore list and invalidate cached report."""
    f = _meta_dir(repo_name) / "lint_ignore.json"
    f.parent.mkdir(parents=True, exist_ok=True)
    try:
        current = set(json.loads(f.read_text(encoding="utf-8"))) if f.exists() else set()
        current.add(concept.strip())
        f.write_text(json.dumps(sorted(current), ensure_ascii=False, indent=2),
                     encoding="utf-8")
        # Invalidate cached report so next lint reflects the change
        rfile = _meta_dir(repo_name) / "lint_report.json"
        if rfile.exists():
            rfile.unlink()
        return True
    except Exception:
        return False


def _check_concept_gaps(repo_name: str, pages: list,
                         existing_stems: set,
                         existing_paths_norm: set,
                         ignore: set,
                         title_to_stem: dict[str, str] | None = None) -> list[dict]:
    """
    Find wiki-link targets referenced across pages but with no corresponding page.

    Groups by the MISSING TARGET (not the source page), so the consumer can
    prioritise which concepts to create based on how many pages reference them.

    Differs from _check_broken_links which groups by source page.
    """
    # target_name → {refs: int, sources: list[str]}
    missing: dict[str, dict] = {}

    for p in pages:
        if not _is_knowledge_page(p["path"]):
            continue
        pd = get_page(repo_name, p["path"])
        if not pd:
            continue
        refs = re.findall(r"\[\[([^\]]+)\]\]", pd.get("content", ""))
        src_title = p.get("title") or p["path"].split("/")[-1].replace(".md", "")

        for ref in refs:
            if _resolve_wiki_link(ref, existing_stems, existing_paths_norm, title_to_stem):
                continue  # this link resolves fine

            # Unresolved — track the missing CONCEPT
            target = ref.split("|")[0].strip()
            if not target:
                continue
            concept = target.split("/")[-1].strip()  # last path segment as display name
            if concept in ignore or concept in _LINT_SKIP_STEMS:
                continue

            if concept not in missing:
                missing[concept] = {"refs": 0, "sources": [], "raw_target": target}
            missing[concept]["refs"] += 1
            if src_title not in missing[concept]["sources"]:
                missing[concept]["sources"].append(src_title)

    gaps = []
    for concept, data in sorted(missing.items(), key=lambda x: -x[1]["refs"]):
        count   = data["refs"]
        sources = data["sources"]
        src_str = "、".join(sources[:3]) + ("…" if len(sources) > 3 else "")
        confidence = "high" if count >= 3 else "med" if count >= 2 else "low"
        impact = (
            f"被 {count} 个页面引用（{src_str}），但该概念无对应页面，Agent 无法提供溯源"
            if count > 1
            else f"被「{src_str}」引用但页面不存在，Agent 遇到此问题时无法给出详情"
        )
        gaps.append({
            "id":         concept,
            "title":      concept,
            "refs":       count,
            "sources":    sources,
            "confidence": confidence,
            "impact":     impact,
        })

    return gaps[:15]


def _check_schema_coverage(repo_name: str, page_titles: dict) -> list[dict]:
    """
    Layer 2: flag genuine business domains with 0 matching pages.
    Only uses headings that are real knowledge domains, not system meta.
    """
    schema_content = get_schema_content(repo_name)
    domains = _extract_schema_domains(schema_content)
    if not domains:
        return []

    titles_list = list(page_titles.values())
    gaps: list[dict] = []
    for domain in domains:
        words = [w for w in re.sub(r"\W", " ", domain).split() if len(w) > 1]
        count = sum(1 for t in titles_list if any(w in t for w in words))
        if count == 0:
            gaps.append({
                "domain":     domain,
                "confidence": "med",
                "impact":     f"Schema 定义的「{domain}」领域尚无知识页面，该类问题将无法被知识库回答",
            })
    return gaps[:8]


def stream_lint(repo_name: str):
    """
    Generator that yields SSE-formatted lint result events.
    Phase events allow the frontend to render progress immediately.

    Event types:
      {phase: 'start', total_pages: N}
      {phase: 'layer1_done', issues: [...]}
      {phase: 'layer2_done', issues: [...]}
      {phase: 'done', report: {...}}
      {phase: 'error', message: '...'}
    """
    import json as _json

    def _sse(payload: dict) -> str:
        return "data: " + _json.dumps(payload, ensure_ascii=False) + "\n\n"

    try:
        pages = list_pages(repo_name)
        # Always rebuild the graph before linting so node IDs reflect current files
        graph = get_graph(repo_name, force_rebuild=True)
        now   = datetime.now()

        # ── Unified page-identity lookup (fixes path vs. stem mismatch) ─
        # Graph node IDs are full relative paths: "Category/PageName"
        # We need to map bare stems back to full node IDs for correct lookups.
        node_by_id:   dict[str, dict] = {}   # "Category/PageName" → node dict
        node_by_stem: dict[str, str]  = {}   # "PageName"          → "Category/PageName"
        for n in graph.get("nodes", []):
            nid = n["id"]
            node_by_id[nid] = n
            stem_key = nid.split("/")[-1]
            node_by_stem[stem_key] = nid

        # existing_stems and existing_paths_norm for link resolution
        existing_stems = {p["path"].split("/")[-1].replace(".md", "") for p in pages}
        existing_paths_norm = {
            p["path"].lower().replace("pages/", "").replace(".md", "")
                             .replace(" ", "-").replace("_", "-")
            for p in pages
        }

        # title_to_stem: maps each page's H1 title (and stripped variants) → filename stem
        # This allows [[Page Title (2026V1.0)]] to resolve even when the file is
        # stored as page-title.md (without the version suffix).
        title_to_stem: dict[str, str] = {}
        for p in pages:
            stem  = p["path"].split("/")[-1].replace(".md", "")
            title = p.get("title", "")
            if title and title != "Untitled":
                title_to_stem[title] = stem
                base = _strip_ver(title)
                if base and base != title:
                    title_to_stem.setdefault(base, stem)

        # Ignore list (P2: user-curated suppressions)
        lint_ignore = _load_lint_ignore(repo_name)

        page_titles = {
            p["path"]: (p.get("title") or p["path"].split("/")[-1].replace(".md", ""))
            for p in pages
        }

        yield _sse({"phase": "start", "total_pages": len(pages)})

        # ── LAYER 1: structural checks (fast, <200ms) ──────────────────

        # ── Backlink truth source: node["weight"] ───────────────────────
        # graph.py sets weight = 1 + backlinks*2, where backlinks counts ALL
        # incoming links including those from nav-hub pages (index.md etc.)
        # that are excluded from the `edges` list.
        #
        # Using weight > 1 is therefore more accurate than counting edges:
        # - edges only covers links between regular knowledge pages
        # - weight covers edges + nav-page links (index.md "加入索引" fixes)
        #
        # A page is an orphan ONLY when weight == 1 (no backlinks at all).

        # 1a. Orphan pages
        orphans = []
        for p in pages:
            path = p["path"]
            stem = path.split("/")[-1].replace(".md", "")
            if not _is_knowledge_page(path):
                continue
            full_nid = node_by_stem.get(stem)
            if not full_nid:
                continue
            node_data = node_by_id.get(full_nid, {})
            # weight = 1 + backlinks*2; weight > 1 means ≥1 backlink exists
            if node_data.get("weight", 1) <= 1:
                orphans.append({
                    "path":       path,
                    "title":      page_titles[path],
                    "confidence": "med",
                    "impact":     "该页面无任何其他页面引用，用户只能通过侧边栏直接找到它，知识可发现性低",
                })

        # 1b. Empty / near-empty pages
        empty_pages = []
        for p in pages:
            if not _is_knowledge_page(p["path"]):
                continue
            pd = get_page(repo_name, p["path"])
            if not pd:
                continue
            dens = _page_density(pd.get("content", ""))
            if dens["chars"] < 60 or (dens["chars"] < 200 and not dens["rich"]):
                empty_pages.append({
                    "path":       p["path"],
                    "title":      page_titles[p["path"]],
                    "chars":      dens["chars"],
                    "paragraphs": dens["paragraphs"],
                    "confidence": "high" if dens["chars"] < 60 else "med",
                    "impact":     "页面内容过少，Agent 引用该页面时无法提供有效信息给用户",
                })

        # 1c. Broken wiki-links (grouped by source page)
        broken_links = _check_broken_links(
            repo_name, pages, existing_stems, existing_paths_norm, title_to_stem
        )

        # 1d. Concept gaps — unresolved wiki-link TARGETS grouped by missing concept.
        gaps = _check_concept_gaps(
            repo_name, pages, existing_stems, existing_paths_norm, lint_ignore, title_to_stem
        )

        layer1_issues = {
            "orphans":      orphans[:20],
            "empty_pages":  empty_pages[:20],
            "broken_links": broken_links,
            "gaps":         gaps,
        }
        yield _sse({"phase": "layer1_done", "issues": layer1_issues})

        # ── LAYER 2: semantic checks (vector, no new API calls) ─────────
        sem_dups    = _batch_semantic_duplicates(repo_name, pages, page_titles)
        schema_gaps = _check_schema_coverage(repo_name, page_titles)

        layer2_issues = {
            "sem_dups":    sem_dups,
            "schema_gaps": schema_gaps,
        }
        yield _sse({"phase": "layer2_done", "issues": layer2_issues})

        # ── Compute multi-dimensional scores ────────────────────────────
        # Concept gaps are now REAL unresolved references; weight by ref-count
        # so a concept referenced by 3 pages scores higher penalty than one by 1.
        N = max(len(pages), 1)

        def _sub_score(penalty_sum: int, weight: float = 1.5) -> int:
            return max(0, round(100 * max(0, 1 - penalty_sum / (N * weight))))

        gap_penalty = sum(min(g.get("refs", 1), 3) for g in gaps)  # cap per gap at 3
        struct_score   = _sub_score(
            len(orphans) * 3 + len(empty_pages) * 4 + len(broken_links) * 3 + gap_penalty * 2
        )
        richness_score = _sub_score(len(empty_pages) * 5, weight=1.0)
        coverage_score = _sub_score(
            len(schema_gaps) * 3 + len(sem_dups) * 2, weight=1.2
        )
        overall = round(struct_score * 0.4 + richness_score * 0.35 + coverage_score * 0.25)

        generated_at = now.isoformat()
        _append_lint_history(repo_name, overall, generated_at)

        report = {
            "total_pages":  len(pages),
            "scores": {
                "overall":   overall,
                "structure": struct_score,
                "richness":  richness_score,
                "coverage":  coverage_score,
            },
            "orphans":      orphans[:20],
            "empty_pages":  empty_pages[:20],
            "broken_links": broken_links,
            "gaps":         gaps,
            "sem_dups":     sem_dups,
            "schema_gaps":  schema_gaps,
            "health_score": overall,   # legacy
            "generated_at": generated_at,
        }

        _rfile = _meta_dir(repo_name) / "lint_report.json"
        try:
            _rfile.parent.mkdir(parents=True, exist_ok=True)
            _rfile.write_text(_json.dumps(report, ensure_ascii=False, indent=2),
                              encoding="utf-8")
        except Exception:
            pass

        yield _sse({"phase": "done", "report": report})

    except Exception as exc:
        yield "data: " + json.dumps({"phase": "error", "message": str(exc)},
                                     ensure_ascii=False) + "\n\n"


def run_lint(repo_name: str) -> dict:
    """Synchronous wrapper — collects all stream_lint events and returns final report."""
    report: dict = {}
    for raw in stream_lint(repo_name):
        if not raw.startswith("data:"):
            continue
        try:
            ev = json.loads(raw[5:].strip())
        except Exception:
            continue
        if ev.get("phase") == "done":
            report = ev.get("report", {})
    return report


def get_lint_report(repo_name: str) -> dict | None:
    """Load the last persisted lint report, or None."""
    f = _meta_dir(repo_name) / "lint_report.json"
    if f.exists():
        try:
            return json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            pass
    return None


def get_lint_history(repo_name: str) -> list:
    return _load_lint_history(repo_name)


def normalize_all_wiki_links(repo_name: str) -> dict:
    """
    P1: Global wiki-link normalization pass across the entire knowledge base.

    Converts ALL title-based links that can't be resolved by stem matching
    into canonical stem-based links that the graph can follow.

    e.g.  [[复星康养官方介绍（2026V1.0）]]  →  [[产品概览/复星康养官方介绍]]

    This is a one-shot repair of historical content that was authored with
    page-title links instead of page-filename links. After running, any
    page whose title changes (version bump) will continue to be linked
    correctly because the filename-based links are stable.

    Returns {pages_scanned, pages_rewritten, links_fixed}
    """
    _WIKI_LINK_RE = re.compile(r"\[\[([^\]|]+?)(?:\|([^\]]*))?\]\]")

    pages = list_pages(repo_name)

    # Build resolution maps
    # rel_path:  "Category/PageName"
    # stem:      "PageName"
    # title:     H1 content
    stem_to_rel:  dict[str, str] = {}  # stem      → rel_path
    title_to_rel: dict[str, str] = {}  # title     → rel_path
    base_to_rel:  dict[str, str] = {}  # base-title→ rel_path  (version stripped)

    for p in pages:
        path   = p["path"]  # pages/Cat/Name.md
        rel    = path.replace("pages/", "").replace(".md", "")  # Cat/Name
        stem   = rel.split("/")[-1]
        title  = p.get("title", "")

        stem_to_rel[stem]  = rel
        if title and title != "Untitled":
            title_to_rel[title] = rel
            base = _strip_ver(title)
            if base and base != title:
                base_to_rel.setdefault(base, rel)

    def _try_resolve(raw: str) -> str | None:
        """Return canonical rel-path for a raw link target, or None."""
        target    = raw.split("|")[0].strip()
        last_seg  = target.split("/")[-1].strip()
        # Already a valid rel-path (contains /) → check it resolves
        if "/" in target and target in {p["path"].replace("pages/","").replace(".md","") for p in pages}:
            return target
        # Stem match (normal case)
        if last_seg in stem_to_rel:
            return stem_to_rel[last_seg]
        # Exact title match  ("复星康养官方介绍（2026V1.0）")
        if last_seg in title_to_rel:
            return title_to_rel[last_seg]
        # Fuzzy title match  (strip version suffix)
        base = _strip_ver(last_seg)
        if base and base != last_seg:
            if base in stem_to_rel:
                return stem_to_rel[base]
            if base in title_to_rel:
                return title_to_rel[base]
            if base in base_to_rel:
                return base_to_rel[base]
        return None

    pages_scanned  = 0
    pages_rewritten = 0
    links_fixed     = 0

    for p in pages:
        if not _is_knowledge_page(p["path"]):
            continue
        pd = get_page(repo_name, p["path"])
        if not pd:
            continue
        content     = pd.get("content", "")
        new_content = content
        pages_scanned += 1

        for m in _WIKI_LINK_RE.finditer(content):
            raw_inner = m.group(1).strip()
            display   = m.group(2)  # text after |, may be None
            target    = raw_inner.split("|")[0].strip()
            last_seg  = target.split("/")[-1].strip()

            # Only rewrite if current link CANNOT be resolved by stem alone
            # (i.e., it uses a title-based form that the graph can't follow)
            if last_seg in stem_to_rel:
                continue  # stem link is already resolvable — no change needed

            resolved_rel = _try_resolve(raw_inner)
            if not resolved_rel:
                continue  # genuinely missing page — don't touch

            # Replace title-based link with canonical rel-path link
            if display:
                new_link = f"[[{resolved_rel}|{display}]]"
            else:
                # Preserve display alias = original title for readability
                orig_title = title_to_rel.get(last_seg) and last_seg or last_seg
                new_link = f"[[{resolved_rel}|{last_seg}]]"

            old_link = m.group(0)
            if new_link != old_link:
                new_content = new_content.replace(old_link, new_link, 1)
                links_fixed += 1

        if new_content != content:
            update_page(repo_name, p["path"], new_content)
            _vs.upsert_page(repo_name, p["path"], new_content,
                            pd.get("title", ""))
            pages_rewritten += 1

    # Force graph rebuild after normalization so edges reflect fixed links
    from .graph import build_graph
    build_graph(repo_name)
    # Invalidate lint report cache
    rfile = _meta_dir(repo_name) / "lint_report.json"
    if rfile.exists():
        try: rfile.unlink()
        except Exception: pass

    return {
        "pages_scanned":   pages_scanned,
        "pages_rewritten": pages_rewritten,
        "links_fixed":     links_fixed,
    }


def lint_add_to_index(repo_name: str, page_path: str) -> bool:
    """
    Add a wiki-link reference to the orphan page into index.md.
    Creates index.md if it doesn't exist.
    """
    index_path = "pages/index.md"
    pd = get_page(repo_name, index_path)
    stem  = page_path.split("/")[-1].replace(".md", "")
    link  = f"[[{stem}]]"
    if pd:
        if link in pd["content"]:
            return True  # already referenced
        new_content = pd["content"].rstrip() + f"\n- {link}\n"
        update_page(repo_name, index_path, new_content)
    else:
        create_page(repo_name, index_path,
                    content=f"# 知识索引\n\n- {link}\n", title="知识索引")
    _vs.upsert_page(repo_name, index_path,
                    get_page(repo_name, index_path)["content"], "知识索引")
    return True


def lint_expand_page(repo_name: str, page_path: str) -> str:
    """
    Trigger compile pipeline to expand a thin page.
    Returns job_id.
    """
    from .compile import start_feedback_compile
    pd = get_page(repo_name, page_path)
    title = (pd or {}).get("title", page_path.split("/")[-1].replace(".md", ""))
    current = (pd or {}).get("content", "")
    feedback_md = (
        f"# 补充扩写：{title}\n\n"
        f"> 该页面内容不足，请基于知识库 Schema 进行扩写补充。\n\n"
        f"## 当前内容\n\n{current[:500]}\n\n"
        f"## 扩写要求\n\n请补充详细说明、结构化段落、关键要点和相关引用。\n"
    )
    return start_feedback_compile(
        repo_name=repo_name,
        feedback_md=feedback_md,
        feedback_label=f"扩写_{title[:20]}",
        source_type="know",
    )


def lint_bulk_fix(repo_name: str, fix_types: list[str]) -> dict:
    """
    Batch-fix auto-resolvable issues from the last lint report.
    fix_types: list of 'orphans' | 'gaps'
    Returns {fixed: int, skipped: int, actions: [...]}
    """
    report = get_lint_report(repo_name)
    if not report:
        return {"fixed": 0, "skipped": 0, "actions": []}

    fixed = 0
    skipped = 0
    actions: list[str] = []

    if "orphans" in fix_types:
        for p in report.get("orphans", []):
            try:
                lint_add_to_index(repo_name, p["path"])
                actions.append(f"孤立页「{p['title']}」已加入索引")
                fixed += 1
            except Exception:
                skipped += 1

    if "gaps" in fix_types:
        for g in report.get("gaps", []):
            title = g.get("title", g.get("id", ""))
            if not title:
                continue
            slug = re.sub(r"[^\w\u4e00-\u9fff-]", "-", title).lower().strip("-") or "page"
            path = f"pages/{slug[:60]}.md"
            if not get_page(repo_name, path):
                content = f"# {title}\n\n> 该页面由知识质检自动创建，请补充内容。\n"
                create_page(repo_name, path, content=content, title=title)
                _vs.upsert_page(repo_name, path, content, title)
                actions.append(f"概念缺口「{title}」已生成骨架页")
                fixed += 1
            else:
                skipped += 1

    # Invalidate report so next load reruns
    rfile = _meta_dir(repo_name) / "lint_report.json"
    if rfile.exists():
        try:
            rfile.unlink()
        except Exception:
            pass

    return {"fixed": fixed, "skipped": skipped, "actions": actions}


def stream_lint_deep(repo_name: str, client, model: str):
    """
    P2: LLM-powered deep analysis — content accuracy, freshness, coverage gaps.
    Yields SSE events:
      {phase: 'start'}
      {phase: 'progress', message: '...'}
      {phase: 'finding', finding: {type, title, detail, severity}}
      {phase: 'done', summary: '...'}
      {phase: 'error', message: '...'}
    """
    import json as _j

    def _sse(p: dict) -> str:
        return "data: " + _j.dumps(p, ensure_ascii=False) + "\n\n"

    try:
        pages  = list_pages(repo_name)
        schema = get_schema_content(repo_name)
        now_year = datetime.now().year

        yield _sse({"phase": "start"})

        # Sample up to 6 knowledge pages for content review
        knowledge = [p for p in pages if _is_knowledge_page(p["path"])]
        import random
        sample = random.sample(knowledge, min(6, len(knowledge)))

        # ── Check 1: content freshness (year/version mentions) ─────────
        yield _sse({"phase": "progress", "message": "检查内容时效性…"})
        stale_findings: list[dict] = []
        for p in knowledge:
            pd = get_page(repo_name, p["path"])
            if not pd:
                continue
            content = pd.get("content", "")
            years = set(map(int, re.findall(r"\b(20[12]\d)\b", content)))
            old_years = [y for y in years if y < now_year - 1]
            if old_years:
                title = p.get("title") or p["path"].split("/")[-1].replace(".md", "")
                stale_findings.append({
                    "type": "freshness", "severity": "med",
                    "title": title, "path": p["path"],
                    "detail": f"包含 {sorted(old_years)} 年的内容，可能需要更新到 {now_year} 年",
                })
        for f in stale_findings[:5]:
            yield _sse({"phase": "finding", "finding": f})

        # ── Check 2: LLM content accuracy spot-check ───────────────────
        yield _sse({"phase": "progress", "message": "抽样检查内容准确性…"})
        schema_snippet = schema[:800] if schema else "（无 Schema）"

        for p in sample[:4]:
            pd = get_page(repo_name, p["path"])
            if not pd:
                continue
            title   = p.get("title") or p["path"].split("/")[-1].replace(".md", "")
            excerpt = pd.get("content", "")[:600]
            prompt = (
                f"你是知识库质检员。根据以下知识库 Schema 概要，判断页面内容是否存在明显的准确性问题。\n\n"
                f"## Schema 概要\n{schema_snippet}\n\n"
                f"## 页面标题\n{title}\n\n"
                f"## 页面内容摘要\n{excerpt}\n\n"
                f"请用 1-2 句话回答：内容是否与 Schema 定义一致？有无明显错误或过时信息？"
                f"如果内容正常，直接回复「内容正常」。只在发现实质问题时详细说明。"
            )
            try:
                resp = client.chat.completions.create(
                    model=model,
                    messages=[{"role": "user", "content": prompt}],
                    temperature=0.1,
                    max_tokens=150,
                )
                verdict = resp.choices[0].message.content.strip()
                if "内容正常" not in verdict and len(verdict) > 5:
                    yield _sse({"phase": "finding", "finding": {
                        "type":     "accuracy",
                        "severity": "med",
                        "title":    title,
                        "path":     p["path"],
                        "detail":   verdict,
                    }})
            except Exception:
                pass

        # ── Check 3: Coverage gap suggestions ──────────────────────────
        yield _sse({"phase": "progress", "message": "分析知识覆盖盲区…"})
        all_titles = [p.get("title") or p["path"].split("/")[-1].replace(".md", "")
                      for p in knowledge]
        titles_str = "、".join(all_titles[:30])
        gap_prompt = (
            f"你是知识库顾问。根据以下知识库的 Schema 和现有页面列表，"
            f"指出 2-3 个最重要的知识盲区（用户可能问到但知识库无法回答的问题类型）。\n\n"
            f"## Schema 概要\n{schema_snippet}\n\n"
            f"## 现有页面（{len(all_titles)} 个）\n{titles_str}\n\n"
            f"请用简短的条目格式回答，每条说明盲区名称和建议补充的内容。"
        )
        try:
            resp = client.chat.completions.create(
                model=model,
                messages=[{"role": "user", "content": gap_prompt}],
                temperature=0.2,
                max_tokens=200,
            )
            gap_text = resp.choices[0].message.content.strip()
            if gap_text:
                yield _sse({"phase": "finding", "finding": {
                    "type":     "coverage_gap",
                    "severity": "low",
                    "title":    "知识覆盖盲区建议",
                    "path":     None,
                    "detail":   gap_text,
                }})
        except Exception:
            pass

        summary = (f"深度分析完成：检查了 {len(sample)} 个页面的内容准确性，"
                   f"发现 {len(stale_findings)} 个时效性问题。")
        yield _sse({"phase": "done", "summary": summary})

    except Exception as exc:
        yield "data: " + json.dumps({"phase": "error", "message": str(exc)},
                                     ensure_ascii=False) + "\n\n"


# ── Intent detection & result formatting ──────────────────────────

_LINT_KWS = [
    '质检', '健康检查', '知识质量', '孤立页面', '概念缺口',
    '检查知识库', '知识检查', '健康度', '哪些页面有问题',
]
_SCHEMA_KWS = [
    '生成schema', '更新schema', 'schema', '生成规范', '更新规范', '重写规范',
]
_CORRECTION_KWS = [
    '不对', '不正确', '错了', '有误', '纠正', '修正', '更正', '应该是',
    '正确答案是', '实际上', '其实', '你说错了', '回答有误',
]
_QA_SAVE_KWS = [
    '存入wiki', '保存到知识库', '加入wiki', '记录到知识库', '存入知识库',
    '保存这个', '记录下来', '存下来',
]


def detect_intent(text: str) -> str | None:
    """Return 'lint'|'schema'|'correction'|'qa_save'|None."""
    for kw in _LINT_KWS:
        if kw in text:
            return 'lint'
    for kw in _SCHEMA_KWS:
        if kw.lower() in text.lower():
            return 'schema'
    for kw in _CORRECTION_KWS:
        if kw in text:
            return 'correction'
    for kw in _QA_SAVE_KWS:
        if kw in text:
            return 'qa_save'
    return None


def format_lint_result(result: dict) -> str:
    score      = result.get('health_score', 0)
    orphans    = result.get('orphans', [])
    gaps       = result.get('gaps', [])
    thin_pages = result.get('thin_pages', result.get('short_pages', []))
    sem_dups   = result.get('sem_dups', [])
    schema_gaps = result.get('schema_gaps', [])

    emoji = "🟢" if score >= 80 else ("🟡" if score >= 50 else "🔴")
    lines = [f"{emoji} 知识库健康度：**{score}%**\n"]

    if sem_dups:
        lines.append(f"\n**语义重复**（{len(sem_dups)} 对，建议合并）\n")
        for d in sem_dups[:3]:
            lines.append(f"- 「{d['titles'][0]}」≈「{d['titles'][1]}」（相似度 {d['similarity']}）\n")
    if orphans:
        lines.append(f"\n**孤立页面**（{len(orphans)} 个，无引用）\n")
        for p in orphans[:4]:
            lines.append(f"- {p['title']}\n")
    if gaps:
        lines.append(f"\n**概念缺口**（{len(gaps)} 个，被引用但不存在）\n")
        for g in gaps[:4]:
            lines.append(f"- {g['title']}\n")
    if thin_pages:
        lines.append(f"\n**内容单薄**（{len(thin_pages)} 个页面）\n")
        for p in thin_pages[:4]:
            lines.append(f"- {p['title']}（{p.get('chars', p.get('length',0))} 字）\n")
    if schema_gaps:
        lines.append(f"\n**Schema 覆盖缺口**（{len(schema_gaps)} 个领域无页面）\n")
        for g in schema_gaps[:4]:
            lines.append(f"- {g['domain']}\n")
    if not (orphans or gaps or thin_pages or sem_dups or schema_gaps):
        lines.append("\n知识库状态良好，暂无问题！")
    return "".join(lines)


# ── Q&A write-back & inline correction via compile pipeline ────────

def save_qa_to_wiki(
    repo_name: str,
    qa_content: str,
    title: str,
    category_hint: str = "",
    source_pages: list[str] | None = None,
    llm_client=None,
    model: str | None = None,
) -> str:
    """
    Route a Q&A answer through the compile pipeline for proper knowledge fusion.
    Returns job_id (string) on success, or a page_path string as fallback.
    """
    from .compile import start_feedback_compile

    now = datetime.now().strftime("%Y-%m-%d %H:%M")
    extra = ""
    if source_pages:
        refs  = "\n".join(f"- [[{p.split('/')[-1].replace('.md','')}]]" for p in source_pages)
        extra += f"\n\n## 参考来源\n\n{refs}"
    if category_hint:
        extra += f"\n\n## 关联分类\n\n{category_hint}"

    feedback_md = (
        f"# 问答知识沉淀 · {now}\n\n"
        f"> 来源：Prism Agent 对话 · 用户确认存入知识库\n\n"
        f"## {title}\n\n{qa_content}{extra}\n"
    )

    try:
        return start_feedback_compile(
            repo_name, feedback_md,
            f"问答沉淀：{title[:30]}",
            llm_client, model,
            source_type="wiki",
        )
    except Exception:
        # Fallback: direct page creation (no compile log)
        from . import vector_store as _vs
        slug      = re.sub(r"[^\w\u4e00-\u9fff-]", "-", title).lower().strip("-") or "qa-note"
        page_path = f"pages/qa-{slug[:50]}.md"
        date_str  = datetime.now().strftime("%Y-%m-%d")
        content   = f"# {title}\n\n> 来源：Q&A 对话沉淀 · {date_str}\n\n{qa_content}\n"
        if get_page(repo_name, page_path):
            old = get_page(repo_name, page_path)
            new_content = old["content"] + f"\n\n---\n\n## 补充（{date_str}）\n\n{qa_content}\n"
            update_page(repo_name, page_path, new_content)
            _vs.upsert_page(repo_name, page_path, new_content, title)
        else:
            create_page(repo_name, page_path, content=content, title=title)
            _vs.upsert_page(repo_name, page_path, content, title)
        build_graph(repo_name)
        return page_path


def quick_search(repo_name: str, query: str, n: int = 6) -> list[str]:
    """
    Lightweight page search for @ mention autocomplete.
    Returns up to `n` page paths sorted by relevance. No LLM calls.
    """
    pages = list_pages(repo_name) or []
    if not pages:
        return []

    q = (query or "").strip().lower()

    # If empty query, return most recently modified pages
    if not q:
        return [p["path"] for p in pages[:n]]

    # Score: title/path substring match + BM25 rank
    scored: list[tuple[float, str]] = []
    for p in pages:
        path  = p.get("path", "")
        title = (p.get("title") or path.split("/")[-1].replace(".md", "")).lower()
        score = 0.0
        if q in title:
            score += 10.0 + (1.0 if title.startswith(q) else 0.0)
        elif q in path.lower():
            score += 5.0
        else:
            # BM25 word overlap
            words = q.split()
            for w in words:
                if w in title:
                    score += 2.0
        if score > 0:
            scored.append((score, path))

    scored.sort(key=lambda x: -x[0])
    results = [p for _, p in scored[:n]]

    # Fallback: if nothing matched, return first N pages
    if not results:
        results = [p["path"] for p in pages[:n]]

    return results


def submit_inline_correction(
    repo_name: str,
    question: str,
    wrong_answer: str,
    correction: str,
    source_pages: list[str] | None = None,
    llm_client=None,
    model: str | None = None,
    source_type: str = "corr",
) -> str:
    """
    User-provided real-time correction or standalone knowledge feedback.
    source_type="corr"  → in-chat correction (用户标记错误并修正)
    source_type="know"  → standalone knowledge feedback (反馈知识面板)
    Returns job_id.
    """
    from .compile import start_feedback_compile

    now = datetime.now().strftime("%Y-%m-%d %H:%M")
    source_block = ""
    if source_pages:
        refs = "\n".join(f"- [[{p.split('/')[-1].replace('.md','')}]]" for p in source_pages)
        source_block = f"\n\n## 引用页面\n\n{refs}"

    if source_type == "know":
        # Standalone knowledge feedback — no wrong answer context
        feedback_md = (
            f"# 知识反馈材料 · {now}\n\n"
            f"> 来源：用户主动反馈 · 独立知识面板\n"
            f"> 类型：知识补充 / 修正\n\n"
            f"## 反馈内容（应整合到相关知识页面）\n\n"
            f"{correction}\n"
            f"{source_block}\n\n"
            f"## 处理说明\n\n"
            f"请将以上知识内容融合到最相关的知识页面中，如有冲突以本反馈为准。\n"
        )
        label = f"知识反馈：{correction[:30]}"
    else:
        # In-chat correction
        feedback_md = (
            f"# 知识修正材料 · {now}\n\n"
            f"> 来源：Prism Agent 对话反馈 · 用户实时修正\n"
            f"> 类型：错误修正（权威覆盖）\n\n"
            f"## 问题背景\n\n"
            f"用户提问：{question}\n\n"
            f"Agent 原始回答（已被用户标记为不准确）：\n> {wrong_answer}\n\n"
            f"## 正确知识（用户提供，应覆盖原有内容）\n\n"
            f"{correction}\n"
            f"{source_block}\n\n"
            f"## 修正说明\n\n"
            f"以上内容经用户确认，应以此为准更新知识库中相关页面的对应描述。\n"
            f"若与现有页面内容冲突，以本修正为准，并在页面中注明已修正。\n"
        )
        label = f"对话修正：{question[:30]}"

    return start_feedback_compile(
        repo_name, feedback_md, label,
        llm_client, model,
        source_type=source_type,
    )
