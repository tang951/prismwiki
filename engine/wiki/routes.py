from __future__ import annotations
"""
PrismWiki Flask Blueprint – mounted at /wiki by server.py.
All JSON API endpoints live under /wiki/api/*.
"""
import re
import json
from pathlib import Path

from flask import Blueprint, request, jsonify, Response, stream_with_context

wiki_bp = Blueprint("wiki", __name__)

_UPLOAD_EXTS = frozenset({
    ".txt", ".md", ".pdf", ".docx", ".doc",
    ".xlsx", ".xls", ".csv", ".png", ".jpg",
    ".jpeg", ".webp", ".gif", ".pptx", ".html",
})


# ── Helpers ───────────────────────────────────────────────────────

def _llm_client(provider: str, model: str | None = None):
    """Return (client, model_id) for the requested provider.
    Uses explicit http_client to avoid httpx>=0.28 proxies kwarg conflict."""
    try:
        import httpx
        from openai import OpenAI
        _http = httpx.Client()
        if provider == "bailian":
            from config import BAILIAN_API_KEY, BAILIAN_BASE_URL, BAILIAN_MODEL_LITE
            return OpenAI(api_key=BAILIAN_API_KEY, base_url=BAILIAN_BASE_URL,
                          http_client=_http), model or BAILIAN_MODEL_LITE
        from config import VOLC_API_KEY, VOLC_BASE_URL, MODEL_LITE
        return OpenAI(api_key=VOLC_API_KEY, base_url=VOLC_BASE_URL,
                      http_client=_http), model or MODEL_LITE
    except Exception as e:
        import logging
        logging.getLogger(__name__).error(f"[_llm_client] failed: {e}")
        return None, None


def _llm_from_config(repo: str, stage: str):
    """Build LLM client from repo's AI config for a given pipeline stage."""
    from engine.wiki.repo import get_ai_config
    cfg      = get_ai_config(repo)
    provider = cfg.get(f"{stage}_provider", "volc")
    model    = cfg.get(f"{stage}_model")
    return _llm_client(provider, model)


# ── Repository ────────────────────────────────────────────────────

@wiki_bp.route("/api/repos", methods=["GET", "POST"])
def api_repos():
    if request.method == "GET":
        from engine.wiki.repo import list_repos
        return jsonify({"repos": list_repos()})
    # POST — create repo
    from engine.wiki.repo import create_repo
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or "").strip()
    desc = (data.get("description") or "").strip()
    schema_template = (data.get("schema_template") or "general").strip()
    if not name:
        return jsonify({"error": "name 不能为空"}), 400
    try:
        return jsonify({"repo": create_repo(name, desc, schema_template)}), 201
    except ValueError as e:
        return jsonify({"error": str(e)}), 400


@wiki_bp.route("/api/repos/<repo>", methods=["GET", "DELETE"])
def api_repo(repo):
    if request.method == "GET":
        from engine.wiki.repo import get_repo_info
        info = get_repo_info(repo)
        return (jsonify({"repo": info}) if info
                else (jsonify({"error": "not found"}), 404))
    # DELETE
    from engine.wiki.repo import delete_repo
    try:
        delete_repo(repo)
        return jsonify({"ok": True})
    except ValueError as e:
        return jsonify({"error": str(e)}), 404


# ── Pages ─────────────────────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/pages", methods=["GET"])
def api_list_pages(repo):
    from engine.wiki.wiki_page import list_pages
    return jsonify({"pages": list_pages(repo)})


@wiki_bp.route("/api/repos/<repo>/page", methods=["GET", "POST", "PUT", "DELETE"])
def api_page(repo):
    if request.method == "GET":
        from engine.wiki.wiki_page import get_page
        path = request.args.get("path", "")
        if not path:
            return jsonify({"error": "path required"}), 400
        page = get_page(repo, path)
        return jsonify({"page": page}) if page else (jsonify({"error": "not found"}), 404)

    if request.method == "POST":
        from engine.wiki.wiki_page import create_page
        data = request.get_json(silent=True) or {}
        path    = (data.get("path") or "").strip()
        title   = (data.get("title") or "").strip()
        content = data.get("content", "")
        if not path:
            return jsonify({"error": "path required"}), 400
        try:
            return jsonify({"page": create_page(repo, path, content=content, title=title)}), 201
        except ValueError as e:
            return jsonify({"error": str(e)}), 400

    if request.method == "PUT":
        from engine.wiki.wiki_page import update_page
        data = request.get_json(silent=True) or {}
        path    = request.args.get("path") or data.get("path", "")
        content = data.get("content", "")
        if not path:
            return jsonify({"error": "path required"}), 400
        try:
            return jsonify({"page": update_page(repo, path, content)})
        except ValueError as e:
            return jsonify({"error": str(e)}), 404

    # DELETE
    from engine.wiki.wiki_page import delete_page
    path = request.args.get("path", "")
    if not path:
        return jsonify({"error": "path required"}), 400
    try:
        delete_page(repo, path)
        return jsonify({"ok": True})
    except ValueError as e:
        return jsonify({"error": str(e)}), 404


@wiki_bp.route("/api/repos/<repo>/search", methods=["GET"])
def api_search(repo):
    from engine.wiki.wiki_page import search_pages
    q = (request.args.get("q") or "").strip()
    return jsonify({"results": search_pages(repo, q) if q else []})


# ── Graph ─────────────────────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/graph", methods=["GET"])
def api_graph(repo):
    from engine.wiki.graph import get_graph
    rebuild = request.args.get("rebuild") == "1"
    return jsonify(get_graph(repo, force_rebuild=rebuild))


# ── Materials & Upload ────────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/materials", methods=["GET", "DELETE"])
def api_materials(repo):
    from engine.wiki.repo import REPOS_DIR
    repo_dir = REPOS_DIR / repo
    if not repo_dir.exists():
        return jsonify({"error": "repo not found"}), 404

    if request.method == "GET":
        from engine.wiki.repo import get_materials_index
        from engine.wiki.normalize.classifier import classify, label
        raw_dir   = repo_dir / "raw"
        mat_index = get_materials_index(repo)
        mats = []
        if raw_dir.exists():
            for f in sorted(raw_dir.iterdir()):
                if f.is_file():
                    tier      = classify(f)
                    mat_path  = f"raw/{f.name}"
                    idx_entry = mat_index.get(mat_path, {})
                    tier_override = idx_entry.get("tier_override")
                    mats.append({
                        "path":              mat_path,
                        "name":              f.name,
                        "tier":              tier_override or tier,   # effective tier
                        "tier_auto":         tier,                    # auto-detected
                        "tier_override":     tier_override,           # manual override (None if not set)
                        "tier_label":        label(tier_override or tier),
                        "size":              f.stat().st_size,
                        "modified":          f.stat().st_mtime,
                        "normalize_status":  idx_entry.get("normalize_status", "unprocessed"),
                        "normalize_time":    idx_entry.get("normalize_time"),
                        "processed_path":    idx_entry.get("processed_path"),
                        "processed_stats":   idx_entry.get("processed_stats", {}),
                        "compile_status":    idx_entry.get("last_job_status", "uncompiled"),
                        "compile_job_id":    idx_entry.get("last_job_id"),
                        "compile_time":      idx_entry.get("last_job_time"),
                        "pages_count":       idx_entry.get("pages_count", 0),
                        "pages_generated":   idx_entry.get("pages_generated", []),
                    })
        return jsonify({"materials": mats})

    # DELETE
    data     = request.get_json(silent=True) or {}
    mat_path = (data.get("path") or "").strip()
    if not mat_path:
        return jsonify({"error": "path required"}), 400
    target = (repo_dir / mat_path).resolve()
    try:
        target.relative_to(repo_dir.resolve())
    except ValueError:
        return jsonify({"error": "invalid path"}), 400
    if not target.exists():
        return jsonify({"error": "file not found"}), 404
    target.unlink()
    return jsonify({"ok": True})


@wiki_bp.route("/api/repos/<repo>/upload", methods=["POST"])
def api_upload(repo):
    from engine.wiki.repo import REPOS_DIR
    from engine.wiki.normalize.classifier import classify, label
    repo_dir = REPOS_DIR / repo
    if not repo_dir.exists():
        return jsonify({"error": "repo not found"}), 404
    if "file" not in request.files:
        return jsonify({"error": "no file field"}), 400
    f = request.files["file"]
    if not f.filename:
        return jsonify({"error": "empty filename"}), 400
    ext = Path(f.filename).suffix.lower()
    if ext not in _UPLOAD_EXTS:
        return jsonify({"error": f"不支持的文件类型：{ext}"}), 400
    raw_dir = repo_dir / "raw"
    raw_dir.mkdir(exist_ok=True)
    dest = raw_dir / f.filename
    f.save(str(dest))
    tier = classify(dest)
    return jsonify({
        "file": {
            "path":       f"raw/{f.filename}",
            "name":       f.filename,
            "tier":       tier,
            "tier_label": label(tier),
            "size":       dest.stat().st_size,
        }
    }), 201


# ── Compile ───────────────────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/compile", methods=["POST"])
def api_compile(repo):
    from engine.wiki.compile import start_compile
    from engine.wiki.repo import get_ai_config
    data     = request.get_json(silent=True) or {}
    mat_path = (data.get("material_path") or "").strip()
    if not mat_path:
        return jsonify({"error": "material_path required"}), 400
    client, model = _llm_from_config(repo, "compile")
    cfg   = get_ai_config(repo)
    depth = cfg.get("compile_depth", "standard")
    try:
        job_id = start_compile(repo, mat_path, llm_client=client,
                               model=model, compile_depth=depth)
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    return jsonify({"job_id": job_id})


@wiki_bp.route("/api/repos/<repo>/compile/batch", methods=["POST"])
def api_compile_batch(repo):
    """Batch compile normalized materials only; skips un-normalized files."""
    from engine.wiki.compile import start_batch_compile
    from engine.wiki.repo import get_ai_config, get_materials_index
    data  = request.get_json(silent=True) or {}
    paths = data.get("material_paths") or []
    if not paths or not isinstance(paths, list):
        return jsonify({"error": "material_paths must be a non-empty list"}), 400

    # Only compile files that have been normalized
    idx = get_materials_index(repo)
    normalized = [
        p for p in paths
        if idx.get(p, {}).get("normalize_status") in ("normalized", "approved", "review_needed")
    ]
    skipped = [p for p in paths if p not in normalized]

    if not normalized:
        return jsonify({
            "error": "所选素材均未完成标准化，请先标准化后再编译",
            "skipped": skipped,
        }), 400

    client, model = _llm_from_config(repo, "compile")
    cfg    = get_ai_config(repo)
    depth  = cfg.get("compile_depth", "standard")
    job_ids = start_batch_compile(repo, normalized, llm_client=client,
                                  model=model, compile_depth=depth)
    return jsonify({"job_ids": job_ids, "skipped": skipped})


@wiki_bp.route("/api/repos/<repo>/compile/<job_id>/stream", methods=["GET"])
def api_compile_stream(repo, job_id):
    """SSE endpoint: stream real-time events for any job (normalize or compile)."""
    from engine.wiki.jobs import subscribe_live

    def generate():
        for event in subscribe_live(repo, job_id):
            yield "data: " + json.dumps(event, ensure_ascii=False) + "\n\n"

    return Response(
        stream_with_context(generate()),
        content_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@wiki_bp.route("/api/repos/<repo>/compile/<job_id>/cancel", methods=["POST"])
def api_compile_cancel(repo, job_id):
    """
    Request cancellation of a running normalize or compile job.

    Accepts optional JSON body: {"interrupt": true}
      - interrupt=true  → final status will be 'interrupted' (page leave / browser close)
      - interrupt=false → final status will be 'cancelled'   (explicit user action)

    Two paths:
    - Live thread present  → set cancel flag (+ interrupt flag if requested);
      worker stops at the next checkpoint and writes the final status itself.
    - No live thread (server restarted / thread crashed) → write status
      directly to jobs.json and reset material status.

    Returns immediately in both cases.
    """
    from engine.wiki.jobs import (
        request_cancel, get_job, update_job, has_live_buffer,
        set_interrupt_mode,
    )
    from engine.wiki.repo import (
        update_material_status, update_material_normalize_status,
    )

    data          = request.get_json(silent=True) or {}
    use_interrupt = bool(data.get("interrupt", False))

    job = get_job(repo, job_id)
    if not job:
        return jsonify({"error": "job not found"}), 404

    if job["status"] not in ("running", "pending"):
        return jsonify({"status": "already_finished", "job_status": job["status"]})

    if has_live_buffer(repo, job_id):
        # Worker thread is alive — signal it to stop cooperatively.
        if use_interrupt:
            set_interrupt_mode(job_id)
        request_cancel(job_id)
        return jsonify({"status": "cancel_requested", "job_id": job_id})
    else:
        # No live buffer: server restarted or thread died abnormally.
        final_status = "interrupted" if use_interrupt else "cancelled"
        final_msg    = "页面关闭，任务已中断" if use_interrupt else "任务已强制取消（服务重启后残留）"
        update_job(repo, job_id, status=final_status, message=final_msg)

        mat_path  = (job.get("params") or {}).get("material")
        job_type  = job.get("type", "compile")
        if mat_path:
            try:
                if job_type == "normalize":
                    # normalize_status lives in a separate field — must use the correct helper
                    norm_st = "interrupted" if use_interrupt else "unprocessed"
                    update_material_normalize_status(repo, mat_path, norm_st)
                else:
                    update_material_status(repo, mat_path, job_id, final_status)
            except Exception:
                pass
        return jsonify({"status": final_status, "job_id": job_id, "job_type": job_type})


# ── Tier override ─────────────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/material-tier", methods=["PATCH"])
def api_material_tier(repo):
    """Set (or clear) a manual T-level override for a RAW material."""
    from engine.wiki.repo import REPOS_DIR, set_material_tier_override
    data     = request.get_json(silent=True) or {}
    mat_path = (data.get("path") or "").strip()
    tier_val = (data.get("tier") or "").strip().upper() or None
    if not mat_path:
        return jsonify({"error": "path required"}), 400
    if tier_val and tier_val not in ("T1", "T2", "T3"):
        return jsonify({"error": "tier must be T1, T2 or T3"}), 400
    repo_dir = REPOS_DIR / repo
    if not repo_dir.exists():
        return jsonify({"error": "repo not found"}), 404
    set_material_tier_override(repo, mat_path, tier_val)
    return jsonify({"ok": True, "path": mat_path, "tier_override": tier_val})


# ── Normalize (Phase 0) ───────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/normalize", methods=["POST"])
def api_normalize(repo):
    """Start a normalize-only job for a single material."""
    from engine.wiki.compile import start_normalize
    from engine.wiki.repo import get_materials_index
    data     = request.get_json(silent=True) or {}
    mat_path = (data.get("material_path") or "").strip()
    if not mat_path:
        return jsonify({"error": "material_path required"}), 400
    # Read any manual tier override persisted for this material
    mat_idx      = get_materials_index(repo)
    tier_override = mat_idx.get(mat_path, {}).get("tier_override")
    # Use normalize model for text extraction; OCR model is passed separately
    # for image-heavy PDFs inside compile._normalise()
    client, model = _llm_from_config(repo, "normalize")
    ocr_client, ocr_model = _llm_from_config(repo, "ocr")
    job_id = start_normalize(repo, mat_path,
                             llm_client=client, model=model,
                             ocr_client=ocr_client, ocr_model=ocr_model,
                             tier_override=tier_override)
    return jsonify({"job_id": job_id})


@wiki_bp.route("/api/repos/<repo>/normalize/batch", methods=["POST"])
def api_normalize_batch(repo):
    """Start normalize jobs for multiple materials."""
    from engine.wiki.compile import start_batch_normalize
    data  = request.get_json(silent=True) or {}
    paths = data.get("material_paths") or []
    if not paths or not isinstance(paths, list):
        return jsonify({"error": "material_paths must be a non-empty list"}), 400
    client, model = _llm_from_config(repo, "normalize")
    ocr_client, ocr_model = _llm_from_config(repo, "ocr")
    job_ids = start_batch_normalize(repo, paths,
                                    llm_client=client, model=model,
                                    ocr_client=ocr_client, ocr_model=ocr_model)
    return jsonify({"job_ids": job_ids})


# ── Processed files (read / edit) ────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/processed", methods=["GET", "PUT"])
def api_processed(repo):
    from engine.wiki.repo import REPOS_DIR
    repo_dir = REPOS_DIR / repo
    if not repo_dir.exists():
        return jsonify({"error": "repo not found"}), 404

    if request.method == "GET":
        path = (request.args.get("path") or "").strip()
        if not path:
            return jsonify({"error": "path required"}), 400
        fp = (repo_dir / path).resolve()
        try:
            fp.relative_to(repo_dir.resolve())
        except ValueError:
            return jsonify({"error": "invalid path"}), 400
        if not fp.exists():
            return jsonify({"error": "file not found"}), 404
        return jsonify({"content": fp.read_text(encoding="utf-8"), "path": path})

    # PUT — save edited content
    data    = request.get_json(silent=True) or {}
    path    = (data.get("path") or "").strip()
    content = data.get("content", "")
    if not path:
        return jsonify({"error": "path required"}), 400
    fp = (repo_dir / path).resolve()
    try:
        fp.relative_to(repo_dir.resolve())
    except ValueError:
        return jsonify({"error": "invalid path"}), 400
    fp.parent.mkdir(parents=True, exist_ok=True)
    fp.write_text(content, encoding="utf-8")
    return jsonify({"ok": True, "path": path})


@wiki_bp.route("/api/repos/<repo>/processed/approve", methods=["POST"])
def api_processed_approve(repo):
    """Mark a processed file as approved (T3 annotation complete)."""
    from engine.wiki.repo import update_material_normalize_status
    data     = request.get_json(silent=True) or {}
    mat_path = (data.get("material_path") or "").strip()
    if not mat_path:
        return jsonify({"error": "material_path required"}), 400
    update_material_normalize_status(repo, mat_path, "approved")
    return jsonify({"ok": True})


# ── Compile route preview ─────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/compile/route", methods=["POST"])
def api_compile_route(repo):
    """Return a compile plan (update/create page lists) without writing anything."""
    from engine.wiki.compile import route_preview
    data     = request.get_json(silent=True) or {}
    mat_path = (data.get("material_path") or "").strip()
    if not mat_path:
        return jsonify({"error": "material_path required"}), 400
    client, model = _llm_from_config(repo, "compile")
    if not client:
        return jsonify({"error": "LLM 客户端不可用"}), 503
    try:
        plan = route_preview(repo, mat_path, client, model)
        return jsonify({"plan": plan})
    except Exception as e:
        return jsonify({"error": str(e)}), 500


# ── Jobs ──────────────────────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/jobs", methods=["GET"])
def api_list_jobs(repo):
    from engine.wiki.jobs import list_jobs
    return jsonify({"jobs": list_jobs(repo)})


@wiki_bp.route("/api/repos/<repo>/jobs/<job_id>", methods=["GET"])
def api_get_job(repo, job_id):
    from engine.wiki.jobs import get_job
    job = get_job(repo, job_id)
    return jsonify({"job": job}) if job else (jsonify({"error": "not found"}), 404)


# ── Agent conversation history ────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/agent-history", methods=["GET", "PUT"])
def api_agent_history(repo):
    if request.method == "GET":
        from engine.wiki.repo import load_agent_history
        return jsonify({"history": load_agent_history(repo)})
    # PUT
    from engine.wiki.repo import save_agent_history
    data = request.get_json(silent=True) or {}
    save_agent_history(repo, data.get("messages", []))
    return jsonify({"ok": True})


# ── AI Config ─────────────────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/ai-config", methods=["GET", "PUT"])
def api_ai_config(repo):
    if request.method == "GET":
        from engine.wiki.repo import get_ai_config
        return jsonify({"config": get_ai_config(repo)})
    # PUT
    from engine.wiki.repo import update_ai_config
    data = request.get_json(silent=True) or {}
    return jsonify({"config": update_ai_config(repo, data)})


# ── Prism Agent ───────────────────────────────────────────────────

@wiki_bp.route("/api/repos/<repo>/agent/chat", methods=["POST"])
def api_agent_chat(repo):
    from engine.wiki.brain import (
        stream_agent_chat, detect_intent,
        run_lint, generate_schema_page,
        format_lint_result,
    )
    from engine.wiki.repo import get_ai_config
    data        = request.get_json(silent=True) or {}
    instruction = (data.get("instruction") or "").strip()
    if not instruction:
        return jsonify({"error": "instruction required"}), 400

    cfg           = get_ai_config(repo)
    client, model = _llm_client(cfg["agent_provider"], cfg["agent_model"])
    if not client:
        return jsonify({"error": "LLM 客户端不可用"}), 503

    intent = detect_intent(instruction)

    # Helper — avoids backslash-in-f-string (Python < 3.12 restriction)
    def _sse(payload: dict) -> str:
        return "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"

    def _stream_text(text: str):
        for line in text.splitlines(keepends=True):
            yield _sse({"content": line})

    def generate():
        # Send heartbeat immediately so HTTP 200 headers reach the browser before
        # any blocking work, then emit a thinking event so the UI shows activity.
        yield _sse({"heartbeat": True})

        try:
            if intent == 'lint':
                yield _sse({"content": "正在检查知识库健康状态…\n"})
                try:
                    result = run_lint(repo)
                    text   = format_lint_result(result)
                    yield from _stream_text(text)
                    yield _sse({"action": "lint", "result": result})
                except Exception as exc:
                    yield _sse({"content": "质检失败：" + str(exc)})

            elif intent == 'schema':
                yield _sse({"content": "正在生成 Schema 文档，请稍候…\n"})
                try:
                    schema_content = generate_schema_page(repo, client, model)
                    from engine.wiki.wiki_page import get_page, update_page, create_page
                    if get_page(repo, "pages/schema.md"):
                        update_page(repo, "pages/schema.md", schema_content)
                    else:
                        create_page(repo, "pages/schema.md", content=schema_content, title="Schema")
                    yield _sse({"content": "Schema 文档已生成/更新 (`pages/schema.md`)。\n\n可在 Wiki 页面中查看和编辑。"})
                    yield _sse({"action": "schema", "path": "pages/schema.md"})
                except Exception as exc:
                    yield _sse({"content": "Schema 生成失败：" + str(exc)})

            elif intent == 'correction':
                # User is correcting the agent's previous answer in-chat
                from engine.wiki.brain import submit_inline_correction
                history       = data.get("history") or []
                last_question = ""
                last_answer   = ""
                for msg in reversed(history[:-1]):
                    role = msg.get("role", "")
                    if role == "agent" and not last_answer:
                        last_answer = msg.get("content", "")
                    if role == "user" and not last_question:
                        last_question = msg.get("content", "")
                source_pages = data.get("last_source_pages") or []
                yield _sse({"content": "感谢您的纠正！正在将正确知识通过编译流水线更新到知识库，请稍候…\n"})
                try:
                    job_id = submit_inline_correction(
                        repo, last_question, last_answer,
                        instruction, source_pages, client, model,
                    )
                    yield _sse({
                        "content": (
                            f"\n✅ 修正内容已提交编译任务（`{job_id}`），"
                            f"知识库将在片刻后完成融合更新。\n\n"
                            f"相关页面将根据您的反馈进行修正，感谢帮助改善知识库质量！"
                        ),
                        "action":  "correction_submitted",
                        "job_id":  job_id,
                    })
                except Exception as exc:
                    yield _sse({"content": f"修正提交失败：{exc}"})

            elif intent == 'qa_save':
                # User wants to save the last agent answer into wiki via compile pipeline
                from engine.wiki.brain import save_qa_to_wiki
                history     = data.get("history") or []
                qa_content  = ""
                qa_title    = data.get("qa_title") or "问答笔记"
                source_pages = data.get("last_source_pages") or []
                for msg in reversed(history[:-1]):
                    if msg.get("role") == "agent":
                        qa_content = msg.get("content", "")
                        break
                if not qa_content:
                    yield _sse({"content": "未找到可存储的 Agent 回答，请先提问后再存入知识库。"})
                else:
                    yield _sse({"content": "正在将知识通过编译流水线存入知识库，请稍候…\n"})
                    try:
                        result = save_qa_to_wiki(
                            repo, qa_content, qa_title, "",
                            source_pages, client, model,
                        )
                        if result.startswith("pages/"):
                            yield _sse({"content": f"\n✅ 已直接存入：`{result}`", "action": "qa_saved", "page_path": result})
                        else:
                            yield _sse({
                                "content": (
                                    f"\n✅ 知识已提交编译任务（`{result}`），"
                                    f"正在与现有知识融合整合，片刻后生效。"
                                ),
                                "action": "qa_compile_submitted",
                                "job_id": result,
                            })
                    except Exception as exc:
                        yield _sse({"content": f"存入失败：{exc}"})

            else:
                # Normal Q&A — run hybrid retrieval first, then stream LLM
                from engine.wiki.brain import _build_retrieval_context
                yield _sse({"type": "thinking", "message": "正在检索知识库…"})
                retrieval_ctx, source_pages = _build_retrieval_context(repo, instruction)
                if source_pages:
                    yield _sse({"type": "sources", "pages": source_pages})
                for chunk in stream_agent_chat(
                    repo, instruction, client, model,
                    retrieval_ctx=retrieval_ctx,
                ):
                    yield _sse({"content": chunk})

        except Exception as exc:
            yield _sse({"content": f"\n\n[系统错误：{exc}]"})

        yield 'data: {"done":true}\n\n'

    return Response(
        stream_with_context(generate()),
        content_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@wiki_bp.route("/api/repos/<repo>/agent/lint", methods=["POST"])
def api_agent_lint(repo):
    """Stream lint results as SSE events so frontend can render progressively."""
    from engine.wiki.brain import stream_lint
    return Response(
        stream_with_context(stream_lint(repo)),
        content_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@wiki_bp.route("/api/repos/<repo>/agent/lint/cached", methods=["GET"])
def api_agent_lint_cached(repo):
    """Return last persisted lint report + history without re-running."""
    from engine.wiki.brain import get_lint_report, get_lint_history
    report  = get_lint_report(repo)
    history = get_lint_history(repo)
    return jsonify({"report": report, "history": history})


@wiki_bp.route("/api/repos/<repo>/agent/lint/add-to-index", methods=["POST"])
def api_lint_add_to_index(repo):
    """Add an orphan page link into index.md."""
    from engine.wiki.brain import lint_add_to_index
    data      = request.get_json(silent=True) or {}
    page_path = data.get("page_path", "")
    if not page_path:
        return jsonify({"error": "page_path required"}), 400
    try:
        lint_add_to_index(repo, page_path)
        return jsonify({"ok": True})
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@wiki_bp.route("/api/repos/<repo>/agent/lint/expand-page", methods=["POST"])
def api_lint_expand_page(repo):
    """Trigger compile pipeline to expand a thin page."""
    from engine.wiki.brain import lint_expand_page
    data      = request.get_json(silent=True) or {}
    page_path = data.get("page_path", "")
    if not page_path:
        return jsonify({"error": "page_path required"}), 400
    try:
        job_id = lint_expand_page(repo, page_path)
        return jsonify({"job_id": job_id})
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@wiki_bp.route("/api/repos/<repo>/agent/lint/normalize-links", methods=["POST"])
def api_lint_normalize_links(repo):
    """Global wiki-link normalization: convert title-based [[links]] to stem-based ones."""
    from engine.wiki.brain import normalize_all_wiki_links
    try:
        result = normalize_all_wiki_links(repo)
        return jsonify(result)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@wiki_bp.route("/api/repos/<repo>/agent/lint/ignore", methods=["POST"])
def api_lint_add_ignore(repo):
    """Add a concept name to the lint ignore list."""
    from engine.wiki.brain import lint_add_ignore
    data    = request.get_json(silent=True) or {}
    concept = (data.get("concept") or "").strip()
    if not concept:
        return jsonify({"error": "concept is required"}), 400
    ok = lint_add_ignore(repo, concept)
    return jsonify({"ok": ok})


@wiki_bp.route("/api/repos/<repo>/agent/lint/bulk-fix", methods=["POST"])
def api_lint_bulk_fix(repo):
    """Batch-fix auto-resolvable issues (orphans → index, gaps → skeleton pages)."""
    from engine.wiki.brain import lint_bulk_fix
    data      = request.get_json(silent=True) or {}
    fix_types = data.get("fix_types", ["orphans", "gaps"])
    try:
        result = lint_bulk_fix(repo, fix_types)
        return jsonify(result)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@wiki_bp.route("/api/repos/<repo>/agent/lint/deep", methods=["POST"])
def api_lint_deep(repo):
    """Stream LLM-powered deep analysis: accuracy, freshness, coverage gaps."""
    from engine.wiki.brain import stream_lint_deep
    from engine.wiki.repo import get_ai_config
    cfg           = get_ai_config(repo)
    client, model = _llm_client(cfg["agent_provider"], cfg["agent_model"])
    if not client:
        return jsonify({"error": "LLM 客户端不可用"}), 503
    return Response(
        stream_with_context(stream_lint_deep(repo, client, model)),
        content_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@wiki_bp.route("/api/repos/<repo>/agent/lint/create-page", methods=["POST"])
def api_lint_create_page(repo):
    """Create a skeleton page for a concept gap."""
    from engine.wiki.wiki_page import get_page, create_page
    from engine.wiki import vector_store as _vs
    data  = request.get_json(silent=True) or {}
    title = (data.get("title") or "").strip()
    if not title:
        return jsonify({"error": "title required"}), 400
    slug  = re.sub(r"[^\w\u4e00-\u9fff-]", "-", title).lower().strip("-") or "new-page"
    path  = f"pages/{slug[:60]}.md"
    if not get_page(repo, path):
        content = f"# {title}\n\n> 该页面由知识质检自动创建，请补充内容。\n"
        create_page(repo, path, content=content, title=title)
        _vs.upsert_page(repo, path, content, title)
    return jsonify({"page_path": path})


@wiki_bp.route("/api/repos/<repo>/agent/generate-schema", methods=["POST"])
def api_generate_schema(repo):
    """Generate (or regenerate) schema.md for the repository using AI."""
    from engine.wiki.brain import generate_schema_page
    from engine.wiki.wiki_page import get_page, create_page, update_page
    from engine.wiki.repo import get_ai_config
    cfg           = get_ai_config(repo)
    client, model = _llm_client(cfg["agent_provider"], cfg["agent_model"])
    if not client:
        return jsonify({"error": "LLM 客户端不可用"}), 503
    try:
        content = generate_schema_page(repo, client, model)
    except Exception as exc:
        return jsonify({"error": f"生成失败：{exc}"}), 500

    schema_path = "pages/schema.md"
    if get_page(repo, schema_path):
        update_page(repo, schema_path, content)
    else:
        create_page(repo, schema_path, content=content, title="Schema")
    return jsonify({"success": True, "path": schema_path, "content": content})


@wiki_bp.route("/api/repos/<repo>/vector/stats", methods=["GET"])
def api_vector_stats(repo):
    from engine.wiki.vector_store import collection_count
    from engine.wiki.repo import REPOS_DIR
    if not (REPOS_DIR / repo).exists():
        return jsonify({"error": f"知识库 '{repo}' 不存在"}), 404
    count = collection_count(repo)
    return jsonify({"repo": repo, "indexed": count})


@wiki_bp.route("/api/repos/<repo>/vector/reindex", methods=["POST"])
def api_vector_reindex(repo):
    from engine.wiki.vector_store import reindex_all
    from engine.wiki.repo import REPOS_DIR
    if not (REPOS_DIR / repo).exists():
        return jsonify({"error": f"知识库 '{repo}' 不存在"}), 404
    try:
        result = reindex_all(repo)
        return jsonify({
            "repo":       repo,
            "total":      result["total"],
            "indexed":    result["indexed"],
            "failed":     result["failed"],
            "errors":     result.get("errors", []),
            "embed_mode": result.get("embed_mode", "unknown"),
        })
    except Exception as e:
        import logging
        logging.getLogger(__name__).exception("[routes] reindex_all failed")
        return jsonify({"error": f"重建失败：{e}"}), 500


@wiki_bp.route("/api/embed/probe", methods=["GET"])
def api_embed_probe():
    """
    Probe embedding service availability.
    Returns { ark, ark_dims, bailian, bailian_dims, active_mode }.
    Used by App settings UI and main window to show embed status.
    """
    from engine.wiki.vector_store import probe_embed
    result = probe_embed()
    return jsonify(result)


@wiki_bp.route("/api/repos/<repo>/agent/save-qa", methods=["POST"])
def api_agent_save_qa(repo):
    from engine.wiki.brain import save_qa_to_wiki
    data         = request.get_json(silent=True) or {}
    content      = (data.get("content") or "").strip()
    title        = (data.get("title")   or "问答笔记").strip()
    cat          = (data.get("category_hint") or "").strip()
    source_pages = data.get("source_pages") or []
    if not content:
        return jsonify({"error": "content required"}), 400
    client, model = _llm_from_config(repo, "agent")
    result = save_qa_to_wiki(repo, content, title, cat, source_pages, client, model)
    if result.startswith("pages/"):
        return jsonify({"page_path": result}), 201
    return jsonify({"job_id": result, "message": "知识已提交编译流水线，正在融合整合"}), 202


@wiki_bp.route("/api/repos/<repo>/agent/confirm-qa", methods=["POST"])
def api_agent_confirm_qa(repo):
    """
    Lightweight positive feedback — user confirms the agent answer was accurate.
    Appends the Q&A pair to a lightweight feedback log that can feed future
    eval sets as pre-validated positive examples.

    Body: {question, answer, source_pages?: [str]}
    Returns: {ok: true}
    """
    data         = request.get_json(silent=True) or {}
    question     = (data.get("question")     or "").strip()
    answer       = (data.get("answer")       or "").strip()
    source_pages = data.get("source_pages")  or []
    if not answer:
        return jsonify({"error": "answer required"}), 400

    # Append to .meta/confirmed_qa.jsonl — simple append log, one JSON per line
    from engine.wiki.repo import _meta_dir
    log_path = _meta_dir(repo) / "confirmed_qa.jsonl"
    log_path.parent.mkdir(parents=True, exist_ok=True)
    import json as _json
    from datetime import datetime as _dt, timezone as _tz
    entry = {
        "ts":           _dt.now(_tz.utc).isoformat(),
        "question":     question,
        "answer":       answer,
        "source_pages": source_pages,
    }
    with open(log_path, "a", encoding="utf-8") as fh:
        fh.write(_json.dumps(entry, ensure_ascii=False) + "\n")
    return jsonify({"ok": True})


@wiki_bp.route("/api/repos/<repo>/agent/submit-correction", methods=["POST"])
def api_agent_submit_correction(repo):
    """
    Submit an inline knowledge correction from the Agent chat.
    Routes correction through the compile pipeline for proper knowledge fusion.

    Body: {question, wrong_answer, correction, source_pages?: [str]}
    Returns: {job_id}
    """
    from engine.wiki.brain import submit_inline_correction
    data         = request.get_json(silent=True) or {}
    question     = (data.get("question")    or "").strip()
    wrong_answer = (data.get("wrong_answer") or "").strip()
    correction   = (data.get("correction")  or "").strip()
    source_pages = data.get("source_pages") or []
    # "source" field lets the frontend distinguish standalone feedback from chat correction
    source_type  = data.get("source") or ("know" if question == "知识反馈" else "corr")
    if not correction:
        return jsonify({"error": "correction required"}), 400
    client, model = _llm_from_config(repo, "agent")
    try:
        job_id = submit_inline_correction(
            repo, question, wrong_answer, correction, source_pages, client, model,
            source_type=source_type,
        )
        label_map = {"know": "知识反馈", "corr": "对话修正"}
        return jsonify({"job_id": job_id, "message": f"{label_map.get(source_type,'修正')}已提交编译流水线"}), 202
    except Exception as exc:
        return jsonify({"error": f"提交失败：{exc}"}), 500


@wiki_bp.route("/api/repos/<repo>/agent/quick-search", methods=["GET"])
def api_agent_quick_search(repo):
    """
    快速页面搜索（@ mention 自动补全）。
    Query param: ?q=<query string>
    Returns: {"pages": ["pages/xx.md", ...]}
    """
    from engine.wiki.brain import quick_search
    q = request.args.get("q", "").strip()
    pages = quick_search(repo, q, n=6)
    return jsonify({"pages": pages})


@wiki_bp.route("/api/repos/<repo>/agent/ops-log", methods=["GET"])
def api_agent_ops_log(repo):
    """
    知识运营日志：返回该 repo 下所有 feedback 类型的编译任务记录。
    支持 ?limit=N（默认 50）。
    """
    from engine.wiki.jobs import get_all_jobs
    limit = min(int(request.args.get("limit", 50)), 200)
    all_jobs = get_all_jobs(repo)
    # Filter to feedback jobs; newest first
    fb_jobs = [
        j for j in reversed(all_jobs)
        if j.get("type") == "feedback"
    ][:limit]
    records = []
    for j in fb_jobs:
        meta = j.get("meta", {})
        records.append({
            "job_id":      j.get("id", ""),
            "status":      j.get("status", ""),
            "source_type": meta.get("source_type", "feedback"),
            "label":       meta.get("label", ""),
            "material":    meta.get("material", ""),
            "created_at":  j.get("created_at", ""),
            "updated_at":  j.get("updated_at", ""),
            "pages_created": j.get("pages_created", []),
            "n_new":       j.get("n_new", 0),
            "n_updated":   j.get("n_updated", 0),
        })
    return jsonify({"records": records, "total": len(records)})


# ════════════════════════════════════════════════════════════
# ── 知识评测飞轮 API ─────────────────────────────────────────
# ════════════════════════════════════════════════════════════

@wiki_bp.route("/api/repos/<repo>/eval/history", methods=["GET"])
def api_eval_history(repo):
    """返回评测历史汇总（准确率趋势）"""
    from engine.wiki.eval import get_eval_history
    return jsonify(get_eval_history(repo))


@wiki_bp.route("/api/repos/<repo>/eval/list", methods=["GET"])
def api_eval_list(repo):
    """列出该知识库所有评测集（摘要，最新在前）"""
    from engine.wiki.eval import list_eval_sets
    return jsonify({"evals": list_eval_sets(repo)})


@wiki_bp.route("/api/repos/<repo>/eval/<eval_id>", methods=["GET"])
def api_eval_get(repo, eval_id):
    """获取单个评测集完整内容（含各 item 的评审状态）"""
    from engine.wiki.eval import get_eval_set
    data = get_eval_set(repo, eval_id)
    if not data:
        return jsonify({"error": "not found"}), 404
    return jsonify(data)


@wiki_bp.route("/api/repos/<repo>/eval/<eval_id>/review", methods=["POST"])
def api_eval_review(repo, eval_id):
    """
    提交人工评审结果。

    Body: {"reviews": [{id, review: "correct"|"wrong"|"partial", correction?: str}]}
    """
    from engine.wiki.eval import submit_review
    data    = request.get_json(silent=True) or {}
    reviews = data.get("reviews")
    if not isinstance(reviews, list):
        return jsonify({"error": "reviews 字段必须是数组"}), 400
    try:
        updated = submit_review(repo, eval_id, reviews)
        return jsonify(updated)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 404


@wiki_bp.route("/api/repos/<repo>/eval/<eval_id>/apply", methods=["POST"])
def api_eval_apply(repo, eval_id):
    """
    将评审结果通过编译流水线写入知识库（SSE 流式输出进度）。
    评测反馈生成结构化 Markdown 素材，经 Route→Synthesize→Write→Index
    完整流水线处理，编译日志与普通素材编译相同。
    """
    from engine.wiki.eval import apply_eval_results
    from engine.wiki.jobs import subscribe_live

    client, model = _llm_from_config(repo, "agent")

    def _sse(payload: dict) -> str:
        return "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"

    def generate():
        yield _sse({"type": "start", "message": "正在组装评测反馈材料…"})
        try:
            result = apply_eval_results(repo, eval_id, client, model)

            job_id = result.get("job_id")
            if not job_id:
                yield _sse({"type": "done", "result": result,
                            "message": result.get("message", "无可写入的内容")})
                return

            yield _sse({
                "type":    "job_started",
                "job_id":  job_id,
                "message": (
                    f"知识反馈材料已提交编译流水线（任务 #{job_id}），"
                    f"正在进行知识路由与融合…"
                ),
            })

            # Pipe compile job live events directly to the client
            for event in subscribe_live(repo, job_id):
                yield _sse(event)
                if event.get("type") in ("done", "error", "cancelled"):
                    break

            yield _sse({
                "type":    "done",
                "result":  result,
                "message": "评测知识已成功整合入知识库，编译完成",
            })
        except ValueError as exc:
            yield _sse({"type": "error", "message": str(exc)})
        except Exception as exc:
            yield _sse({"type": "error", "message": f"写入失败：{exc}"})

    return Response(
        stream_with_context(generate()),
        content_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@wiki_bp.route("/api/repos/<repo>/eval/generate", methods=["POST"])
def api_eval_generate(repo):
    """
    启动评测集生成（SSE 流式）。

    Body (可选): {"n_questions": 10}
    """
    from engine.wiki.eval import generate_eval_set_stream
    from engine.wiki.repo import get_ai_config

    data        = request.get_json(silent=True) or {}
    n_questions = int(data.get("n_questions", 10))
    n_questions = max(3, min(20, n_questions))

    client, model = _llm_from_config(repo, "agent")
    if not client:
        return jsonify({"error": "LLM 客户端不可用"}), 503

    def _sse(payload: dict) -> str:
        return "data: " + json.dumps(payload, ensure_ascii=False) + "\n\n"

    def generate():
        yield _sse({"heartbeat": True})
        try:
            for event in generate_eval_set_stream(repo, client, model, n_questions=n_questions):
                yield _sse(event)
        except Exception as exc:
            yield _sse({"type": "error", "message": f"生成失败：{exc}"})

    return Response(
        stream_with_context(generate()),
        content_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
