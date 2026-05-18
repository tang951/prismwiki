"""
PrismWiki v2.2 · 独立部署服务

启动：python3 server.py
地址：http://0.0.0.0:5001/wiki
"""

import sys
import os
import logging

from flask import Flask, redirect, send_from_directory
from flask_cors import CORS

# ── 日志 ─────────────────────────────────────────────────────
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)s  %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger(__name__)

# ── 路径 ─────────────────────────────────────────────────────
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE_DIR)

# ── 配置 ─────────────────────────────────────────────────────
from config import SERVER_HOST, SERVER_PORT, DEBUG

# ── Flask App ─────────────────────────────────────────────────
app = Flask(__name__, static_folder=None)
app.secret_key = os.environ.get("FLASK_SECRET_KEY") or os.urandom(24)
CORS(app)

# ── PrismWiki Blueprint（/wiki/api/*）────────────────────────
from engine.wiki import wiki_bp
app.register_blueprint(wiki_bp, url_prefix="/wiki")
log.info("✅ PrismWiki Blueprint 注册完成")

# 清理上次未正常退出时残留的 running/pending 任务，防止重启后 UI 卡住
try:
    from engine.wiki.jobs import cleanup_all_stale_jobs
    _stale = cleanup_all_stale_jobs()
    if _stale:
        log.info(f"🧹 已清理 {_stale} 个残留任务（服务重启前未完成）")
except Exception as _cleanup_err:
    log.warning(f"⚠️  残留任务清理失败: {_cleanup_err}")

# ── 静态文件路由 ──────────────────────────────────────────────

WIKI_DIR   = os.path.join(BASE_DIR, "wiki")
VENDOR_DIR = os.path.join(BASE_DIR, "vendor")


@app.route("/")
def root():
    """根路径重定向到 PrismWiki"""
    return redirect("/wiki")


@app.route("/wiki")
@app.route("/wiki/")
def wiki_index():
    """PrismWiki SPA 入口"""
    return send_from_directory(WIKI_DIR, "index.html")


@app.route("/wiki/<path:filename>")
def wiki_static(filename):
    """
    PrismWiki 静态资源（app.js / app.css / docs/*）。
    注意：/wiki/api/* 优先被 wiki_bp Blueprint 处理，不会到达此函数。
    """
    target = os.path.join(WIKI_DIR, filename)
    if os.path.isfile(target):
        return send_from_directory(WIKI_DIR, filename)
    return "Not Found", 404


@app.route("/vendor/<path:filename>")
def vendor_static(filename):
    """前端第三方库（marked / mermaid / lucide）"""
    return send_from_directory(VENDOR_DIR, filename)


@app.route("/api/health")
def health():
    return {"status": "ok", "service": "PrismWiki", "version": "2.2"}


# ── 启动 ──────────────────────────────────────────────────────
if __name__ == "__main__":
    log.info(f"🚀 PrismWiki v2.2 → http://{SERVER_HOST}:{SERVER_PORT}/wiki")
    app.run(
        host=SERVER_HOST,
        port=SERVER_PORT,
        debug=DEBUG,
        threaded=True,   # 支持 SSE 并发长连接
    )
