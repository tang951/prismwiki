from __future__ import annotations
"""
Async job tracking for PrismWiki processing tasks.
"""
import uuid
import json
import time
import threading
from collections import deque
from datetime import datetime, timezone
from pathlib import Path

from .repo import _meta_dir

_lock = threading.RLock()

# ── In-memory live event buffers ───────────────────────────────────
# Keyed by (repo_name, job_id). Each buffer holds a deque of events
# and a Condition variable so SSE subscribers can tail in real-time.

_live: dict = {}
_live_lock = threading.Lock()

# ── Cancel flags ────────────────────────────────────────────────────
# Keyed by job_id. Set to True when user requests cancellation.
# Compile worker polls this at safe checkpoints.

_cancel_flags: dict[str, bool] = {}
_cancel_lock = threading.Lock()


def request_cancel(job_id: str) -> None:
    """Signal a running job to stop at the next safe checkpoint."""
    with _cancel_lock:
        _cancel_flags[job_id] = True


def is_cancelled(job_id: str) -> bool:
    """Return True if cancellation has been requested for this job."""
    return _cancel_flags.get(job_id, False)


def clear_cancel(job_id: str) -> None:
    """Remove the cancel flag (and any interrupt flag) after the job has stopped."""
    with _cancel_lock:
        _cancel_flags.pop(job_id, None)
    clear_interrupt_mode(job_id)


# ── Interrupt mode flags ─────────────────────────────────────────────
# When set alongside a cancel flag, the worker will use 'interrupted'
# status (page leave / browser close) instead of 'cancelled' (user action).

_interrupt_flags: dict[str, bool] = {}
_interrupt_lock = threading.Lock()


def set_interrupt_mode(job_id: str) -> None:
    """Mark this cancel as coming from a page-leave event."""
    with _interrupt_lock:
        _interrupt_flags[job_id] = True


def is_interrupt_mode(job_id: str) -> bool:
    """Return True if this job was cancelled due to page leave."""
    return _interrupt_flags.get(job_id, False)


def clear_interrupt_mode(job_id: str) -> None:
    with _interrupt_lock:
        _interrupt_flags.pop(job_id, None)


def has_live_buffer(repo_name: str, job_id: str) -> bool:
    """Return True if an active worker thread exists for this job (live buffer present)."""
    return (repo_name, job_id) in _live


def cleanup_all_stale_jobs() -> int:
    """
    Scan all repos and mark any jobs whose status is still 'running' or 'pending'
    as 'interrupted'.  Also resets the corresponding material's compile/normalize
    status so the frontend does not show a forever-spinning progress bar.
    Call this once at server startup to recover from an unclean shutdown.
    Returns the total number of jobs cleaned up.
    """
    from .repo import REPOS_DIR, update_material_status, update_material_normalize_status
    total = 0
    if not REPOS_DIR.exists():
        return 0
    for repo_dir in REPOS_DIR.iterdir():
        if not repo_dir.is_dir():
            continue
        repo_name = repo_dir.name
        jobs = _load(repo_name)
        dirty = False
        for job in jobs:
            if job.get("status") in ("running", "pending"):
                job["status"]    = "interrupted"
                job["message"]   = "服务中断，任务未完成，可重新运行"
                job["updated_at"] = _now()
                dirty = True
                total += 1
                # Reset the material's persisted status so the UI no longer
                # shows a "running" spinner after reload.
                mat_path = (job.get("params") or {}).get("material")
                if mat_path:
                    try:
                        if job.get("type") == "normalize":
                            update_material_normalize_status(repo_name, mat_path, "interrupted")
                        else:
                            update_material_status(repo_name, mat_path, job["id"], "interrupted")
                    except Exception:
                        pass
        if dirty:
            _save(repo_name, jobs)
    return total


def _jobs_file(repo_name: str) -> Path:
    return _meta_dir(repo_name) / "jobs.json"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _ts() -> str:
    """Short timestamp for log lines: HH:MM:SS"""
    return datetime.now().strftime("%H:%M:%S")


def _load(repo_name: str) -> list:
    with _lock:
        f = _jobs_file(repo_name)
        if f.exists():
            try:
                return json.loads(f.read_text(encoding="utf-8")).get("jobs", [])
            except Exception:
                pass
    return []


def _save(repo_name: str, jobs: list) -> None:
    f = _jobs_file(repo_name)
    f.parent.mkdir(parents=True, exist_ok=True)
    with _lock:
        f.write_text(
            json.dumps({"jobs": jobs}, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )


def create_job(repo_name: str, job_type: str, params: dict | None = None) -> dict:
    job = {
        "id":         str(uuid.uuid4())[:8],
        "type":       job_type,
        "status":     "pending",
        "params":     params or {},
        "created_at": _now(),
        "updated_at": _now(),
        "progress":   0.0,
        "message":    "等待中…",
        "result":     None,
        "error":      None,
        "logs":       [],
    }
    with _lock:
        jobs = _load(repo_name)
        jobs.insert(0, job)
        # Cap history while never dropping:
        #   - interrupted rows (for recovery UX)
        #   - pending/running rows (active jobs must remain addressable)
        HARD_CAP = 100
        if len(jobs) > HARD_CAP:
            interrupted = [j for j in jobs if j.get("status") == "interrupted"]
            active = [j for j in jobs if j.get("status") in ("pending", "running")]
            terminal = [
                j for j in jobs
                if j.get("status") not in ("interrupted", "pending", "running")
            ]
            base = interrupted + active
            if len(base) >= HARD_CAP:
                jobs = base
            else:
                room = HARD_CAP - len(base)
                jobs = base + terminal[:room]
            jobs.sort(key=lambda j: j.get("created_at", ""), reverse=True)
        _save(repo_name, jobs)
    return job


def update_job(repo_name: str, job_id: str, **kwargs) -> None:
    with _lock:
        jobs = _load(repo_name)
        for job in jobs:
            if job["id"] == job_id:
                job.update(kwargs)
                job["updated_at"] = _now()
                break
        _save(repo_name, jobs)


def append_log(repo_name: str, job_id: str, message: str) -> None:
    """Append a timestamped log line to the job's logs array."""
    with _lock:
        jobs = _load(repo_name)
        for job in jobs:
            if job["id"] == job_id:
                if "logs" not in job:
                    job["logs"] = []
                job["logs"].append(f"[{_ts()}] {message}")
                job["updated_at"] = _now()
                break
        _save(repo_name, jobs)


def get_job(repo_name: str, job_id: str) -> dict | None:
    for job in _load(repo_name):
        if job["id"] == job_id:
            return job
    return None


def list_jobs(repo_name: str) -> list:
    return _load(repo_name)


def get_all_jobs(repo_name: str) -> list:
    """Return all jobs for the given repo (alias for list_jobs, exposed for ops log)."""
    return _load(repo_name)


# ── Live SSE buffer API ────────────────────────────────────────────

def init_live_buffer(repo_name: str, job_id: str) -> None:
    """Create in-memory buffer for this job (call before submitting to executor)."""
    key = (repo_name, job_id)
    with _live_lock:
        _live[key] = {
            "events": deque(maxlen=500),
            "done":   False,
            "cond":   threading.Condition(),
        }


def push_live_event(repo_name: str, job_id: str, event: dict) -> None:
    """Push an event dict into the live buffer and wake any waiting subscribers."""
    key = (repo_name, job_id)
    buf = _live.get(key)
    if buf is None:
        return
    with buf["cond"]:
        buf["events"].append(event)
        buf["cond"].notify_all()


def close_live_buffer(repo_name: str, job_id: str) -> None:
    """Mark the buffer as finished so subscribers can exit cleanly."""
    key = (repo_name, job_id)
    buf = _live.get(key)
    if buf is None:
        return
    with buf["cond"]:
        buf["done"] = True
        buf["cond"].notify_all()


def subscribe_live(repo_name: str, job_id: str):
    """
    Generator that yields live event dicts for a job.
    - If the job is still running: replays buffered events then tails new ones.
    - If the job is already done (no live buffer): replays persisted logs.
    - Emits heartbeat events every 5 s when silent, so the frontend knows
      the connection is alive and the worker is still processing.
    Always ends with {"type": "done"}.
    """
    key = (repo_name, job_id)
    buf = _live.get(key)

    if buf is None:
        # Job finished before SSE subscriber connected — replay persisted logs
        job = get_job(repo_name, job_id)
        if job:
            for msg in (job.get("logs") or []):
                yield {"type": "log", "message": msg}
            yield {"type": "status", "status": job.get("status", "unknown")}
        yield {"type": "done"}
        return

    idx = 0
    start_ts = time.monotonic()
    while True:
        # Snapshot current buffer state
        with buf["cond"]:
            events_snap = list(buf["events"])
            done_snap   = buf["done"]

        # Drain events since last read
        while idx < len(events_snap):
            yield events_snap[idx]
            idx += 1

        if done_snap and idx >= len(events_snap):
            break

        # Block until new events arrive or 5-second timeout
        with buf["cond"]:
            notified = buf["cond"].wait(timeout=5)

        # If timeout with no new events → send heartbeat to keep SSE alive
        # and let frontend display elapsed time / alive indicator
        if not notified:
            elapsed_s = int(time.monotonic() - start_ts)
            yield {"type": "heartbeat", "elapsed_s": elapsed_s}

    # Cleanup stale buffer after subscriber exits
    with _live_lock:
        _live.pop(key, None)

    yield {"type": "done"}
