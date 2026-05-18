from __future__ import annotations
"""
Knowledge graph builder for PrismWiki.

Node ID  = relative path without 'pages/' prefix and '.md' suffix
           e.g. "会员体系/会员分级规则"  (unique even across directories)

Link resolution: supports both bare stem ("会员分级规则") and full rel-path
("会员体系/会员分级规则") produced by the Phase-4.5 link fixup pass.

Folder colour is derived from the first path segment of the node id
(i.e. the immediate sub-directory under pages/).
"""
import re
import json
from pathlib import Path

from .repo import REPOS_DIR, _meta_dir, _pages_dir
from .wiki_page import _extract_title

_PALETTE = [
    "#7c6af7",  # purple  — default / root pages
    "#4ade80",  # green
    "#60a5fa",  # blue
    "#fbbf24",  # yellow
    "#f87171",  # red
    "#2dd4bf",  # teal
    "#fb923c",  # orange
    "#e879f9",  # pink
]

_WIKI_LINK_RE    = re.compile(r"\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]")
# Strip trailing parenthetical version/date suffixes from link targets
# e.g. "复星康养官方介绍（2026V1.0）" → "复星康养官方介绍"
_VERSION_SFXRE   = re.compile(r"\s*[（(【\[]\s*.{1,30}?\s*[）)】\]]\s*$")

# pages that should never appear as graph nodes
_SKIP_STEMS = {"schema", "index", "log"}


def _extract_wiki_links(content: str) -> list[str]:
    """Return raw link targets from [[...]] syntax (may be stem or rel-path)."""
    return [m.strip() for m in _WIKI_LINK_RE.findall(content)]


def build_graph(repo_name: str) -> dict:
    """
    Walk every .md file under pages/, parse [[wiki-links]], and emit
    {nodes: [...], edges: [...]} suitable for D3 force simulation.

    Node schema:
      id       – rel-path without pages/ and .md  (e.g. "会员体系/会员分级规则")
      title    – H1 heading or filename
      path     – full relative path  (e.g. "pages/会员体系/会员分级规则.md")
      category – first path segment under pages/  (e.g. "会员体系")
      weight   – 1 + backlinks * 2
      color    – colour hex per category
    """
    pd = _pages_dir(repo_name)
    if not pd.exists():
        return {"nodes": [], "edges": []}

    # ── Collect all page files ────────────────────────────────────────
    # registry:    node_id → node-dict
    # stem_index:  bare filename → [node_ids]   for [[PageName]] links
    # title_index: page H1 title → [node_ids]   for [[Page Title (V1.0)]] links
    registry:    dict[str, dict]       = {}
    stem_index:  dict[str, list[str]]  = {}
    title_index: dict[str, list[str]]  = {}

    # First pass: gather all page metadata
    for md_fp in sorted(pd.rglob("*.md")):
        stem = md_fp.stem
        if stem in _SKIP_STEMS:
            continue

        # rel_path = "pages/会员体系/会员分级规则.md"
        rel_path = str(md_fp.relative_to(REPOS_DIR / repo_name))
        # node_id  = "会员体系/会员分级规则"
        node_id  = rel_path.replace("pages/", "", 1).removesuffix(".md")
        # category = "会员体系"  (first segment under pages/)
        segments = node_id.split("/")
        category = segments[0] if len(segments) > 1 else ""

        content = md_fp.read_text(encoding="utf-8")
        title   = _extract_title(content)

        registry[node_id] = {
            "id":        node_id,
            "title":     title,
            "path":      rel_path,
            "category":  category,
            "links_to":  _extract_wiki_links(content),
            "backlinks": 0,
            "color":     "",   # filled in second pass
        }

        stem_index.setdefault(stem, []).append(node_id)

        # Index the full title and the title stripped of version/date suffixes
        # so that [[复星康养官方介绍（2026V1.0）]] resolves to the page whose
        # file is named 复星康养官方介绍.md
        if title and title != "Untitled":
            title_index.setdefault(title, []).append(node_id)
            base_title = _VERSION_SFXRE.sub("", title).strip()
            if base_title and base_title != title:
                title_index.setdefault(base_title, []).append(node_id)

    # ── Assign colours per category ───────────────────────────────────
    categories = sorted({p["category"] for p in registry.values() if p["category"]})
    cat_colour: dict[str, str] = {
        cat: _PALETTE[(i + 1) % len(_PALETTE)]
        for i, cat in enumerate(categories)
    }
    for node in registry.values():
        node["color"] = cat_colour.get(node["category"], _PALETTE[0])

    # ── Resolve a raw link target → node_id (or None) ─────────────────
    def _resolve(raw: str) -> str | None:
        raw = raw.strip()
        # 1. Exact full rel-path match  ("会员体系/会员分级规则")
        if raw in registry:
            return raw
        # 2. Bare stem match  ("会员分级规则")
        candidates = stem_index.get(raw, [])
        if len(candidates) == 1:
            return candidates[0]
        if len(candidates) > 1:
            for c in candidates:
                if c.split("/")[-1] == raw:
                    return c
            return candidates[0]
        # 3. Last-segment match in full paths
        for nid in registry:
            if nid.split("/")[-1] == raw:
                return nid
        # 4. Exact title match  ("复星康养官方介绍（2026V1.0）" → page titled exactly that)
        tc = title_index.get(raw, [])
        if len(tc) == 1:
            return tc[0]
        if len(tc) > 1:
            # Prefer the node whose last path segment most closely resembles raw
            for c in tc:
                if c.split("/")[-1] in raw:
                    return c
            return tc[0]
        # 5. Fuzzy title match — strip trailing version/date suffix then retry
        #    e.g. "复星康养官方介绍（2026V1.0）" → "复星康养官方介绍" → stem match
        base = _VERSION_SFXRE.sub("", raw).strip()
        if base and base != raw:
            fc = title_index.get(base, [])
            if len(fc) == 1:
                return fc[0]
            fs = stem_index.get(base, [])
            if len(fs) == 1:
                return fs[0]
            for nid in registry:
                if nid.split("/")[-1] == base:
                    return nid
        return None

    # ── Count backlinks ───────────────────────────────────────────────
    for page in registry.values():
        for raw_link in page["links_to"]:
            target_id = _resolve(raw_link)
            if target_id:
                registry[target_id]["backlinks"] += 1

    # Also count backlinks from index.md (and other _SKIP_STEMS pages that
    # serve as navigation hubs). These files are not graph nodes themselves,
    # but their outgoing links should still contribute to backlink counts so
    # pages added to index.md via "一键修复" are not flagged as orphans.
    _NAV_STEMS = {"index"}   # extend here if other nav pages are needed
    for md_fp in sorted(pd.rglob("*.md")):
        if md_fp.stem not in _NAV_STEMS:
            continue
        try:
            nav_content = md_fp.read_text(encoding="utf-8")
        except Exception:
            continue
        for raw_link in _extract_wiki_links(nav_content):
            target_id = _resolve(raw_link)
            if target_id and target_id in registry:
                registry[target_id]["backlinks"] += 1

    # ── Build nodes list ──────────────────────────────────────────────
    nodes = [
        {
            "id":       p["id"],
            "title":    p["title"],
            "path":     p["path"],
            "category": p["category"],
            "weight":   1 + p["backlinks"] * 2,
            "color":    p["color"],
        }
        for p in registry.values()
    ]

    # ── Build edges (deduplicated, directed source→target) ────────────
    edge_set: set[tuple] = set()
    edges: list[dict] = []
    for source_id, page in registry.items():
        for raw_link in page["links_to"]:
            target_id = _resolve(raw_link)
            if target_id and target_id != source_id:
                key = (source_id, target_id)
                rev = (target_id, source_id)
                # Keep directed edges but deduplicate A↔B pairs
                if key not in edge_set and rev not in edge_set:
                    edge_set.add(key)
                    edges.append({"source": source_id, "target": target_id})

    result = {"nodes": nodes, "edges": edges}

    meta = _meta_dir(repo_name)
    meta.mkdir(parents=True, exist_ok=True)
    (meta / "link_graph.json").write_text(
        json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return result


def get_graph(repo_name: str, force_rebuild: bool = False) -> dict:
    cache = _meta_dir(repo_name) / "link_graph.json"
    if cache.exists() and not force_rebuild:
        try:
            return json.loads(cache.read_text(encoding="utf-8"))
        except Exception:
            pass
    return build_graph(repo_name)
