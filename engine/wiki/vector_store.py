from __future__ import annotations
"""
PrismWiki — Local Vector Store (ChromaDB + API Embedding)

Architecture:
  - ChromaDB persistent storage at .meta/chroma/ per repo
  - Embedding priority (per-repo configurable):
      1. Volcano ARK   doubao-embedding-vision-251215 (multimodal, 2048-dim, MRL support)
      2. Bailian/Qwen  text-embedding-v3              (1024-dim, Chinese optimized)
  - Query vs document distinction: ARK uses instruction-tuned query prefix
  - ChromaDB always receives embedding_function=None; all vectors are supplied
    explicitly via API (no local ONNX model required).
  - Public API: upsert_page, delete_pages, search_similar, reindex_all, probe_embed
"""
import math
import logging
import os
import threading
from pathlib import Path

log = logging.getLogger(__name__)

from .repo import REPOS_DIR, _meta_dir

# ── Constants ──────────────────────────────────────────────────────
_EMBED_MODEL_BAILIAN  = "text-embedding-v3"   # 1024-dim
_ARK_QUERY_INSTRUCTION = (
    "Instruct: Given a web search query, retrieve relevant passages that answer the query\n"
    "Query: {query}"
)
_COLLECTION    = "wiki_pages"
_MAX_DOC_CHARS = 8000
_SEARCH_TOP_K  = 6

# ── Client cache ──────────────────────────────────────────────────
_client_cache: dict[str, object] = {}
_cache_lock = threading.Lock()

# Per-mode embed client cache: 'ark' | 'bailian' → client | "unavailable"
_embed_clients: dict[str, object] = {}
_embed_lock = threading.Lock()


def _chroma_dir(repo_name: str) -> Path:
    return _meta_dir(repo_name) / "chroma"


# ── L2 normalisation (for MRL truncation) ─────────────────────────

def _l2_normalize(vec: list[float]) -> list[float]:
    norm = math.sqrt(sum(x * x for x in vec))
    return [x / norm for x in vec] if norm > 0 else vec


# ── Embedding clients ──────────────────────────────────────────────

class _ArkEmbedClient:
    """
    Volcano ARK doubao-embedding-vision via volcenginesdkarkruntime.
    Uses multimodal_embeddings API (/api/v3/embeddings/multimodal).
    Input format: [{"type":"text","text":"..."}]
    Supports MRL dimension truncation (2048 → 1024/512/256).
    Uses query instruction prefix for retrieval queries.
    """
    mode = "ark"

    def __init__(self, api_key: str, endpoint_id: str, dims: int = 2048):
        from volcenginesdkarkruntime import Ark
        self._client  = Ark(api_key=api_key)
        self.model    = endpoint_id
        self.dims     = dims

    def _make_input(self, texts: list[str], is_query: bool) -> list[list[dict]]:
        """Each call embeds ONE item (a list of content parts). We send texts one by one."""
        result = []
        for t in texts:
            text = _ARK_QUERY_INSTRUCTION.format(query=t) if is_query else t
            result.append([{"type": "text", "text": text}])
        return result

    def embed(self, texts: list[str], is_query: bool = False) -> list[list[float]]:
        inputs = self._make_input(texts, is_query)
        vecs = []
        for item_input in inputs:
            resp = self._client.multimodal_embeddings.create(
                model=self.model,
                input=item_input,
            )
            # multimodal response: resp.data is a single MultimodalEmbedding object,
            # NOT a list — access .embedding directly (not resp.data[0].embedding)
            vec = list(resp.data.embedding)
            vecs.append(vec)
        # MRL: truncate + renormalise if a smaller dimension is requested
        full_dim = len(vecs[0]) if vecs else 2048
        if self.dims and self.dims < full_dim:
            vecs = [_l2_normalize(v[:self.dims]) for v in vecs]
        return vecs


class _BailianEmbedClient:
    """Bailian/Qwen text-embedding-v3 via OpenAI-compatible API (1024-dim)."""
    mode  = "bailian"
    model = _EMBED_MODEL_BAILIAN
    dims  = 1024

    def __init__(self, api_key: str, base_url: str):
        import httpx
        from openai import OpenAI
        self._client = OpenAI(
            api_key=api_key,
            base_url=base_url,
            http_client=httpx.Client(),
        )

    def embed(self, texts: list[str], is_query: bool = False) -> list[list[float]]:
        resp = self._client.embeddings.create(model=self.model, input=texts)
        return [list(item.embedding) for item in resp.data]


# ── Client initialisation ──────────────────────────────────────────

def _read_embed_config() -> tuple[str, str, str, int]:
    """
    Read embedding config from (1) config.py, (2) env vars injected by Electron.
    Returns (volc_key, embed_endpoint, bailian_key, embed_dims).
    """
    volc_key = bailian_key = embed_endpoint = ""
    embed_dims = 2048

    # config.py (web server / dev)
    try:
        from config import VOLC_API_KEY, BAILIAN_API_KEY, BAILIAN_BASE_URL
        volc_key    = VOLC_API_KEY
        bailian_key = BAILIAN_API_KEY
    except Exception:
        pass
    try:
        from config import VOLC_EMBED_ENDPOINT
        embed_endpoint = VOLC_EMBED_ENDPOINT
    except Exception:
        pass
    try:
        from config import VOLC_EMBED_DIMS
        embed_dims = int(VOLC_EMBED_DIMS)
    except Exception:
        pass

    # Env vars override (Electron App injects these)
    volc_key       = os.environ.get("PRISMWIKI_VOLC_KEY",      volc_key).strip()
    embed_endpoint = os.environ.get("PRISMWIKI_EMBED_ENDPOINT", embed_endpoint).strip()
    embed_dims_env = os.environ.get("PRISMWIKI_EMBED_DIMS",    "").strip()
    if embed_dims_env.isdigit():
        embed_dims = int(embed_dims_env)
    bailian_key    = os.environ.get("PRISMWIKI_BAILIAN_KEY",   bailian_key).strip()

    return volc_key, embed_endpoint, bailian_key, embed_dims


def _bailian_url() -> str:
    try:
        from config import BAILIAN_BASE_URL
        return BAILIAN_BASE_URL
    except Exception:
        return os.environ.get("BAILIAN_BASE_URL",
                              "https://dashscope.aliyuncs.com/compatible-mode/v1")


def _get_embed_client_for(mode: str):
    """
    Return a cached embedding client for the given mode ('ark' | 'bailian').
    Thread-safe. Returns None if the requested mode is unavailable.
    """
    with _embed_lock:
        if mode in _embed_clients:
            v = _embed_clients[mode]
            return None if v == "unavailable" else v

        volc_key, embed_endpoint, bailian_key, embed_dims = _read_embed_config()

        if mode == "ark":
            if volc_key and embed_endpoint:
                try:
                    cli = _ArkEmbedClient(volc_key, embed_endpoint, embed_dims)
                    cli.embed(["probe"], is_query=False)
                    _embed_clients["ark"] = cli
                    log.info(f"[vector_store] ARK {embed_endpoint} ready ({embed_dims}-dim)")
                    return cli
                except Exception as e:
                    log.warning(f"[vector_store] ARK unavailable: {e}")
            _embed_clients["ark"] = "unavailable"
            return None

        if mode == "bailian":
            if bailian_key:
                try:
                    cli = _BailianEmbedClient(bailian_key, _bailian_url())
                    cli.embed(["probe"], is_query=False)
                    _embed_clients["bailian"] = cli
                    log.info(f"[vector_store] Bailian {_EMBED_MODEL_BAILIAN} ready (1024-dim)")
                    return cli
                except Exception as e:
                    log.warning(f"[vector_store] Bailian unavailable: {e}")
            _embed_clients["bailian"] = "unavailable"
            return None

        return None


def _get_embed_client(mode: str = "auto"):
    """
    mode: 'ark' | 'bailian' | 'auto'
    'auto' → ARK first, then Bailian.
    """
    if mode == "auto":
        cli = _get_embed_client_for("ark")
        return cli if cli is not None else _get_embed_client_for("bailian")
    return _get_embed_client_for(mode)


def _get_repo_embed_mode(repo_name: str) -> str:
    """Read the embed_mode preference from the repo's AI config."""
    try:
        from engine.wiki.repo import get_ai_config
        return get_ai_config(repo_name).get("embed_mode", "auto")
    except Exception:
        return "auto"


def _embed(texts: list[str], is_query: bool = False,
           mode: str = "auto") -> list[list[float]] | None:
    """Embed texts using the specified mode ('ark'|'bailian'|'auto')."""
    cli = _get_embed_client(mode)
    if cli is None:
        log.warning(f"[vector_store] embed client unavailable (mode={mode})")
        return None
    try:
        return cli.embed(texts, is_query=is_query)
    except Exception as e:
        log.warning(f"[vector_store] embed failed (mode={mode}): {e}")
        return None


# ── Public: probe embedding availability ──────────────────────────

def probe_embed() -> dict:
    """
    Test embedding availability without using the module-level cached client.
    Used by the /api/embed/probe endpoint so settings UI can show live status.
    Returns: {ark: bool, ark_dims: int, bailian: bool, active_mode: str}
    """
    volc_key, embed_endpoint, bailian_key, embed_dims = _read_embed_config()

    ark_ok = False
    bailian_ok = False

    if volc_key and embed_endpoint:
        try:
            cli = _ArkEmbedClient(volc_key, embed_endpoint, embed_dims)
            cli.embed(["probe"], is_query=False)
            ark_ok = True
        except Exception:
            pass

    if bailian_key:
        try:
            bailian_url = os.environ.get(
                "BAILIAN_BASE_URL",
                "https://dashscope.aliyuncs.com/compatible-mode/v1"
            )
            try:
                from config import BAILIAN_BASE_URL
                bailian_url = BAILIAN_BASE_URL
            except Exception:
                pass
            cli = _BailianEmbedClient(bailian_key, bailian_url)
            cli.embed(["probe"])
            bailian_ok = True
        except Exception:
            pass

    active_mode = "ark" if ark_ok else ("bailian" if bailian_ok else "none")
    return {
        "ark":         ark_ok,
        "ark_dims":    embed_dims if ark_ok else 2048,
        "bailian":     bailian_ok,
        "bailian_dims": 1024,
        "active_mode": active_mode,
    }


# ── ChromaDB collection ────────────────────────────────────────────

def _get_collection(repo_name: str):
    """
    Get or create ChromaDB collection for a repo (persistent, cached).

    We always pass embedding_function=None so ChromaDB never attempts to
    instantiate DefaultEmbeddingFunction. All vectors are produced explicitly
    by _ArkEmbedClient or _BailianEmbedClient and passed directly to upsert/query.

    get_collection() is tried first so ChromaDB does not try to reconcile
    stored embedding function metadata on an existing collection.
    """
    import chromadb
    chroma_path = str(_chroma_dir(repo_name))
    with _cache_lock:
        if chroma_path not in _client_cache:
            _chroma_dir(repo_name).mkdir(parents=True, exist_ok=True)
            _client_cache[chroma_path] = chromadb.PersistentClient(path=chroma_path)
        client = _client_cache[chroma_path]

    # Try to get the existing collection first; only create if it does not exist yet.
    try:
        return client.get_collection(
            name=_COLLECTION,
            embedding_function=None,  # type: ignore[arg-type]
        )
    except Exception:
        return client.create_collection(
            name=_COLLECTION,
            embedding_function=None,  # type: ignore[arg-type]
            metadata={"hnsw:space": "cosine"},
        )


# ── Public API ─────────────────────────────────────────────────────

def upsert_page(repo_name: str, page_path: str, content: str,
                title: str = "") -> bool:
    """Embed and store/update a single wiki page in the vector store."""
    try:
        col  = _get_collection(repo_name)
        doc  = f"# {title}\n\n{content}".strip() if title else content
        doc  = doc[:_MAX_DOC_CHARS]
        meta = {"path": page_path, "title": title}

        mode = _get_repo_embed_mode(repo_name)
        vecs = _embed([doc], mode=mode)
        if not vecs:
            # No embedding service available (ARK and Bailian both unreachable).
            log.warning(f"[vector_store] no embedding available, skipping upsert ({page_path})")
            return False
        col.upsert(ids=[page_path], embeddings=vecs,
                   documents=[doc], metadatas=[meta])
        return True
    except Exception as e:
        log.warning(f"[vector_store] upsert failed ({page_path}): {e}")
        return False


def delete_pages(repo_name: str, page_paths: list[str]) -> bool:
    """Remove pages from the vector store by path."""
    if not page_paths:
        return True
    try:
        col = _get_collection(repo_name)
        col.delete(ids=page_paths)
        return True
    except Exception as e:
        log.warning(f"[vector_store] delete failed: {e}")
        return False


def search_similar(repo_name: str, query: str,
                   n_results: int = _SEARCH_TOP_K) -> list[dict]:
    """
    Semantic search over wiki pages.
    Returns list of {path, title, excerpt, distance}.
    """
    try:
        col = _get_collection(repo_name)
        total = col.count()
        if total == 0:
            return []
        k = min(n_results, total)

        mode = _get_repo_embed_mode(repo_name)
        vecs = _embed([query], is_query=True, mode=mode)
        if not vecs:
            log.warning("[vector_store] no embedding available, cannot perform vector search")
            return []
        res = col.query(
            query_embeddings=vecs,
            n_results=k,
            include=["documents", "metadatas", "distances"],
        )

        hits = []
        for i, doc_id in enumerate(res["ids"][0]):
            meta = res["metadatas"][0][i]
            doc  = res["documents"][0][i]
            dist = res["distances"][0][i]
            hits.append({
                "path":     doc_id,
                "title":    meta.get("title", ""),
                "excerpt":  doc[:900],
                "distance": round(dist, 4),
            })
        return hits
    except Exception as e:
        log.warning(f"[vector_store] search failed: {e}")
        return []


def _drop_collection(repo_name: str) -> None:
    """
    Drop the ChromaDB collection for a repo to ensure a clean slate before reindex.
    Invalidates the client cache if delete fails (so a fresh client is used).
    Raises RuntimeError if the collection cannot be cleared after retrying.
    """
    import chromadb
    chroma_path = str(_chroma_dir(repo_name))
    _chroma_dir(repo_name).mkdir(parents=True, exist_ok=True)

    with _cache_lock:
        client = _client_cache.get(chroma_path)
        if client is None:
            client = chromadb.PersistentClient(path=chroma_path)
            _client_cache[chroma_path] = client

    try:
        client.delete_collection(_COLLECTION)
        log.info(f"[vector_store] collection dropped for {repo_name}")
        return
    except Exception as e:
        log.warning(f"[vector_store] delete_collection failed ({e}); invalidating cache and retrying")

    # Invalidate cache, recreate client, retry once
    with _cache_lock:
        _client_cache.pop(chroma_path, None)
    client = chromadb.PersistentClient(path=chroma_path)
    with _cache_lock:
        _client_cache[chroma_path] = client
    try:
        client.delete_collection(_COLLECTION)
        log.info(f"[vector_store] collection dropped on retry for {repo_name}")
    except Exception as e2:
        # Collection may simply not exist yet — that's fine
        log.info(f"[vector_store] delete_collection retry: {e2} (may not exist yet, continuing)")


def reindex_all(repo_name: str) -> dict:
    """
    Re-embed every page in the repo from scratch.
    Clears the existing collection first, then re-inserts all pages.

    Returns:
        {
          "total":   int,   # number of pages found
          "indexed": int,   # successfully upserted
          "failed":  int,   # failed upserts
          "errors":  list,  # up to 10 failed page paths
          "embed_mode": str # "ark" | "default"
        }
    """
    from .wiki_page import list_pages, get_page

    # Determine embedding mode BEFORE touching the collection so the whole run
    # uses a single, consistent strategy (prevents dimension mixing).
    repo_mode  = _get_repo_embed_mode(repo_name)   # 'ark' | 'bailian' | 'auto'
    embed_cli  = _get_embed_client(repo_mode)
    embed_mode = embed_cli.mode if embed_cli else "none"
    embed_model = embed_cli.model if embed_cli else "n/a"
    log.info(f"[vector_store] reindex_all({repo_name}): repo_mode={repo_mode} embed_mode={embed_mode} model={embed_model}")

    # Drop collection for a clean slate (handles stale dimension mismatch too)
    try:
        _drop_collection(repo_name)
    except Exception as e:
        log.warning(f"[vector_store] could not drop collection: {e}")

    pages = list_pages(repo_name)
    total   = len(pages)
    indexed = 0
    failed  = 0
    errors: list[str] = []

    for p in pages:
        pd = get_page(repo_name, p["path"])
        if not pd:
            failed += 1
            errors.append(p["path"])
            continue
        content = pd.get("content", "")
        title   = p.get("title") or p["path"].split("/")[-1].replace(".md", "")
        if upsert_page(repo_name, p["path"], content, title):
            indexed += 1
        else:
            failed += 1
            errors.append(p["path"])

    log.info(
        f"[vector_store] reindex_all({repo_name}): "
        f"{indexed}/{total} indexed, {failed} failed, mode={embed_mode}"
    )
    return {
        "total":      total,
        "indexed":    indexed,
        "failed":     failed,
        "errors":     errors[:10],
        "embed_mode": embed_mode,
    }


def collection_count(repo_name: str) -> int:
    """Return the number of vectors currently stored for this repo."""
    try:
        return _get_collection(repo_name).count()
    except Exception as e:
        log.warning(f"[vector_store] collection_count failed for {repo_name}: {e}")
        return 0
