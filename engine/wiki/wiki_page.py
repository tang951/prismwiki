from __future__ import annotations
"""
Wiki page CRUD and metadata extraction for PrismWiki.
"""
import re
import json
import threading
import logging
from pathlib import Path
from datetime import datetime, timezone

from .repo import REPOS_DIR, _meta_dir, _pages_dir

log = logging.getLogger(__name__)


# ── Vector sync helpers (async, non-blocking) ─────────────────────

def _async_upsert(repo_name: str, path: str, content: str, title: str) -> None:
    """Fire-and-forget: upsert page into vector store in a background thread."""
    def _run():
        try:
            from .vector_store import upsert_page
            upsert_page(repo_name, path, content, title)
        except Exception as e:
            log.warning(f"[wiki_page] async vector upsert failed ({path}): {e}")
    threading.Thread(target=_run, daemon=True).start()


def _async_delete(repo_name: str, paths: list[str]) -> None:
    """Fire-and-forget: delete pages from vector store in a background thread."""
    def _run():
        try:
            from .vector_store import delete_pages
            delete_pages(repo_name, paths)
        except Exception as e:
            log.warning(f"[wiki_page] async vector delete failed ({paths}): {e}")
    threading.Thread(target=_run, daemon=True).start()


# ── Markdown helpers ──────────────────────────────────────────────

def _extract_title(content: str) -> str:
    for line in content.splitlines():
        line = line.strip()
        if line.startswith("# "):
            return line[2:].strip()
    return "Untitled"


def _extract_tags(content: str) -> list:
    return re.findall(r"(?<!\[)#([a-zA-Z\u4e00-\u9fff][a-zA-Z0-9_\u4e00-\u9fff]*)", content)


def _extract_wiki_links(content: str) -> list:
    """Return list of raw link targets from [[link]] syntax.
    Targets may be bare stems or full rel-paths like 'Cat/PageName'.
    """
    return [m.strip() for m in re.findall(r"\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]", content)]


def _count_chars(content: str) -> int:
    """Count meaningful characters in Markdown content (CJK + Latin words).
    Strips code blocks, markdown syntax, and whitespace before counting.
    Far more accurate than split() for Chinese text.
    """
    # Remove fenced code blocks
    text = re.sub(r"```[\s\S]*?```", "", content)
    # Remove inline code
    text = re.sub(r"`[^`]+`", "", text)
    # Unwrap [[wiki-links]] and [text](url) — keep display text only
    text = re.sub(r"\[\[([^\]|]+?)(?:\|([^\]]+?))?\]\]",
                  lambda m: m.group(2) or m.group(1), text)
    text = re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text)
    # Strip markdown punctuation (headings, bold, italic, lists, tables, blockquotes)
    text = re.sub(r"[#*_~>`\-|\\]", "", text)
    # Strip URLs left over
    text = re.sub(r"https?://\S+", "", text)
    # Strip whitespace entirely
    text = re.sub(r"\s+", "", text)
    return len(text)


# ── CRUD ──────────────────────────────────────────────────────────

def list_pages(repo_name: str) -> list:
    pages_dir = _pages_dir(repo_name)
    if not pages_dir.exists():
        return []
    pages = []
    for md in sorted(pages_dir.rglob("*.md")):
        rel = str(md.relative_to(REPOS_DIR / repo_name)).replace("\\", "/")
        content = md.read_text(encoding="utf-8")
        st = md.stat()
        # category = sub-path between pages/ and the filename (for grouped sidebar)
        rel_from_pages = rel[len("pages/"):] if rel.startswith("pages/") else rel
        parts = rel_from_pages.replace(".md", "").split("/")
        category = "/".join(parts[:-1]) if len(parts) > 1 else ""
        pages.append({
            "path":       rel,
            "title":      _extract_title(content),
            "category":   category,
            "tags":       _extract_tags(content),
            "updated_at": datetime.fromtimestamp(st.st_mtime).isoformat(),
            "size":       st.st_size,
            "word_count": _count_chars(content),
        })
    return pages


def get_page(repo_name: str, path: str) -> dict | None:
    fp = REPOS_DIR / repo_name / path
    if not fp.exists() or fp.suffix != ".md":
        return None

    content = fp.read_text(encoding="utf-8")
    st = fp.stat()
    sidecar = {}
    sc_file = _meta_dir(repo_name) / "sidecars" / (fp.stem + ".json")
    if sc_file.exists():
        try:
            sidecar = json.loads(sc_file.read_text(encoding="utf-8"))
        except Exception:
            pass

    return {
        "path":       path,
        "title":      _extract_title(content),
        "content":    content,
        "tags":       _extract_tags(content),
        "links":      _extract_wiki_links(content),
        "updated_at": datetime.fromtimestamp(st.st_mtime).isoformat(),
        "size":       st.st_size,
        "word_count": _count_chars(content),
        "sidecar":    sidecar,
    }


def create_page(repo_name: str, path: str, content: str = "", title: str = "") -> dict:
    if not path.endswith(".md"):
        path = path + ".md"

    # Normalise path separators
    path = path.replace("\\", "/")

    fp = REPOS_DIR / repo_name / path
    if fp.exists():
        raise ValueError(f"页面 '{path}' 已存在")

    # Support subdirectory pages (e.g. pages/会员体系/等级划分.md)
    fp.parent.mkdir(parents=True, exist_ok=True)

    if not content:
        # Use the last path segment as title (Chinese-friendly)
        stem = fp.stem
        display = title or stem
        content = f"# {display}\n\n"

    fp.write_text(content, encoding="utf-8")
    _rebuild_wiki_index(repo_name)
    page_data = get_page(repo_name, path)
    # Async vector sync: non-blocking, best-effort
    _async_upsert(repo_name, path, content, page_data.get("title", title or fp.stem))
    return page_data


def update_page(repo_name: str, path: str, content: str) -> dict:
    fp = REPOS_DIR / repo_name / path
    if not fp.exists():
        raise ValueError(f"页面 '{path}' 不存在")

    fp.write_text(content, encoding="utf-8")
    _rebuild_wiki_index(repo_name)
    page_data = get_page(repo_name, path)
    # Async vector sync: non-blocking, best-effort
    _async_upsert(repo_name, path, content, page_data.get("title", fp.stem))
    return page_data


def delete_page(repo_name: str, path: str) -> None:
    fp = REPOS_DIR / repo_name / path
    if not fp.exists():
        raise ValueError(f"页面 '{path}' 不存在")
    fp.unlink()
    _rebuild_wiki_index(repo_name)
    # Async vector sync: remove deleted page from vector store
    _async_delete(repo_name, [path])


def search_pages(repo_name: str, query: str) -> list:
    query_lower = query.lower()
    results = []
    pd = _pages_dir(repo_name)
    if not pd.exists():
        return results

    for md in sorted(pd.rglob("*.md")):
        content = md.read_text(encoding="utf-8")
        content_lower = content.lower()
        if query_lower not in content_lower:
            continue
        rel   = str(md.relative_to(REPOS_DIR / repo_name))
        count = content_lower.count(query_lower)

        # 让关键词靠近 snippet 开头（20 字前缀 + 关键词 + 90 字后缀）
        # 避免中文宽字体下关键词被 2 行截断裁掉
        idx   = content_lower.find(query_lower)
        start = max(0, idx - 20)
        end   = min(len(content), idx + len(query_lower) + 90)
        raw   = content[start:end].replace("\n", " ").strip()
        snippet = ("…" if start > 0 else "") + raw + ("…" if end < len(content) else "")

        results.append({
            "path":    rel,
            "title":   _extract_title(content),
            "snippet": snippet,
            "count":   count,
        })
    return results


# ── Internal ──────────────────────────────────────────────────────

def _rebuild_wiki_index(repo_name: str) -> None:
    pages = list_pages(repo_name)
    meta  = _meta_dir(repo_name)
    meta.mkdir(parents=True, exist_ok=True)
    idx = {
        "repo":       repo_name,
        "pages":      pages,
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    (meta / "wiki_index.json").write_text(
        json.dumps(idx, ensure_ascii=False, indent=2), encoding="utf-8"
    )
