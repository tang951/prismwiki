from __future__ import annotations
"""
Knowledge Q&A engine for PrismWiki.
Retrieves relevant pages, builds context, calls LLM with streaming.

Retrieval strategy (P3):
  1. Always include index.md as navigation context if it exists.
  2. Keyword score all pages, boost index.md for structural queries.
  3. De-duplicate and rank; inject top-N into the LLM prompt.
"""
import re
from pathlib import Path

from .repo import REPOS_DIR, _pages_dir
from .wiki_page import _extract_title

_SKIP_STEMS = {"log"}   # always exclude log.md from Q&A context


def _read_index_md(repo_name: str) -> str | None:
    """Return the content of index.md if it has real page links."""
    idx_path = _pages_dir(repo_name) / "index.md"
    if not idx_path.exists():
        return None
    content = idx_path.read_text(encoding="utf-8")
    if "[[" in content and len(content) > 200:
        return content
    return None


def _score_pages(repo_name: str, question: str, max_results: int = 6):
    """
    Keyword-based retrieval.
    Returns (score, path, content) tuples sorted by relevance.
    """
    keywords = re.findall(r"\w+", question.lower())
    pd = _pages_dir(repo_name)
    if not pd.exists():
        return []

    scored = []
    for md in pd.rglob("*.md"):
        stem = md.stem
        if stem in _SKIP_STEMS:
            continue
        content = md.read_text(encoding="utf-8")
        low = content.lower()
        base_score = sum(kw in low for kw in keywords)
        if base_score == 0:
            continue
        rel = str(md.relative_to(REPOS_DIR / repo_name))
        boost = 2 if stem == "index" else 0
        scored.append((base_score + boost, rel, content))

    scored.sort(key=lambda x: -x[0])
    return scored[:max_results]


def build_context(repo_name: str, question: str) -> tuple[str, list]:
    """
    Return (context_text, source_pages).
    Prepends index.md navigation overview + top scored page excerpts.
    """
    hits = _score_pages(repo_name, question)
    index_content = _read_index_md(repo_name)

    parts: list[str] = []
    sources: list[dict] = []

    if index_content:
        title = _extract_title(index_content)
        parts.append(f"### 知识库目录（{title}）\n\n{index_content[:600]}")
        sources.append({"path": "pages/index.md", "title": title})

    for _, path, content in hits:
        if path == "pages/index.md" and index_content:
            continue
        title = _extract_title(content)
        excerpt = content[:900].rstrip()
        parts.append(f"### {title}\n\n{excerpt}")
        sources.append({"path": path, "title": title})

    if not parts:
        return "", []

    return "\n\n---\n\n".join(parts), sources


def stream_query(repo_name: str, question: str, client, model: str,
                  provider: str = "volc"):
    """
    Generator – yields text chunks (str) for a streaming LLM response.
    Must be consumed inside a Flask stream_with_context.
    """
    context, sources = build_context(repo_name, question)

    if not context:
        system = (
            "你是一个知识库助手。当前知识库暂无内容，"
            "请引导用户先上传材料并编译。"
        )
        user = question
    else:
        system = (
            "你是 PrismWiki 知识库助手。\n"
            "基于提供的知识库内容回答问题：\n"
            "1. 优先使用知识库中的信息；引用具体页面时用**粗体页面名**标注\n"
            "2. 若知识库目录（index.md）能帮助导航，主动提示查阅相关页面\n"
            "3. 回答使用 Markdown 结构化格式，语言简洁准确，用中文回答\n"
            "4. 若知识库内容不足以回答，坦诚说明，并建议上传更多材料"
        )
        user = (
            "以下是相关知识库内容：\n\n"
            "---\n" + context + "\n---\n\n"
            "问题：" + question
        )

    try:
        stream = client.chat.completions.create(
            model=model,
            messages=[
                {"role": "system", "content": system},
                {"role": "user",   "content": user},
            ],
            stream=True,
            temperature=0.3,
            max_tokens=2000,
        )
        for chunk in stream:
            if chunk.choices and chunk.choices[0].delta.content:
                yield chunk.choices[0].delta.content

        if sources:
            ref = "\n\n---\n**参考页面：**" + "".join(
                f"\n- {s['title']}（`{s['path']}`）" for s in sources
            )
            yield ref

    except Exception as exc:
        yield f"\n\n[错误：{exc}]"
