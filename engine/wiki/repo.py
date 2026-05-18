from __future__ import annotations
"""
Repository management for PrismWiki.
Each repo is a directory under REPOS_DIR with standardised layout.
Each repo has an immutable UUID ('id') generated at creation time.
All client-side isolation (localStorage, etc.) uses this UUID, not the name.
"""
import os
import re
import json
import uuid
import shutil
import threading
from pathlib import Path
from datetime import datetime, timezone

# DEMO/ is 3 levels above this file (engine/wiki/repo.py)
DEMO_DIR  = Path(__file__).parent.parent.parent

# 优先读取环境变量（Electron App 打包模式下由 launcher.py 注入），
# 其次回退到 DEMO/wiki/repos（开发模式）
_env_repos = os.environ.get('PRISMWIKI_REPOS_PATH', '').strip()
REPOS_DIR: Path = Path(_env_repos) if _env_repos else (DEMO_DIR / "wiki" / "repos")
_materials_lock = threading.RLock()


# ── Internal helpers ──────────────────────────────────────────────

def _meta_dir(repo_name: str) -> Path:
    return REPOS_DIR / repo_name / ".meta"

def _pages_dir(repo_name: str) -> Path:
    return REPOS_DIR / repo_name / "pages"

def _raw_dir(repo_name: str) -> Path:
    return REPOS_DIR / repo_name / "raw"


# ── Public API ────────────────────────────────────────────────────

def list_repos() -> list:
    """Return metadata for every repository."""
    if not REPOS_DIR.exists():
        return []
    repos = []
    for d in sorted(REPOS_DIR.iterdir()):
        if d.is_dir() and not d.name.startswith("."):
            info = get_repo_info(d.name)
            if info:
                repos.append(info)
    return repos


def get_repo_info(repo_name: str) -> dict | None:
    """Return repo metadata dict, or None if the repo doesn't exist.
    Automatically backfills a UUID 'id' for repos that predate this field.
    """
    repo_dir = REPOS_DIR / repo_name
    if not repo_dir.exists():
        return None

    meta_file = _meta_dir(repo_name) / "repo_info.json"
    if meta_file.exists():
        try:
            with open(meta_file, encoding="utf-8") as f:
                info = json.load(f)
            # Backfill UUID for repos created before this field was added
            if "id" not in info:
                info["id"] = str(uuid.uuid4())
                meta_file.write_text(
                    json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8"
                )
            return info
        except Exception:
            pass

    # Fallback for repos with no meta file at all
    page_count = len(list(_pages_dir(repo_name).rglob("*.md"))) if _pages_dir(repo_name).exists() else 0
    info = {
        "id":          str(uuid.uuid4()),
        "name":        repo_name,
        "description": "",
        "created_at":  datetime.fromtimestamp(repo_dir.stat().st_ctime).isoformat(),
        "page_count":  page_count,
    }
    meta_file.parent.mkdir(parents=True, exist_ok=True)
    meta_file.write_text(json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8")
    return info


# ── Schema templates ──────────────────────────────────────────────

SCHEMA_TEMPLATES: dict[str, str] = {
    "business": """\
# Schema — {name}

## 知识库定位
业务规则与操作规范知识库，服务于内部员工查询和 AI 问答系统。

## 知识域定义
| 域 ID | 名称 | 描述 |
|---|---|---|
| KD-1 | 核心概念 | 产品、服务、基础术语的定义 |
| KD-2 | 操作流程 | 步骤化操作指引和流程说明 |
| KD-3 | 业务规则 | 条件、限制、例外规定 |
| KD-4 | 常见问题 | FAQ 和典型场景处理 |

## 命名规范
- 概念页：`概念名称.md`（如：核保条件.md）
- 流程页：`流程-操作名称.md`（如：流程-保单激活.md）
- 规则页：`规则-规则名称.md`（如：规则-宽限期.md）

## AI 编译指令
摄入新来源时：
1. 提炼可独立查阅的知识点，每点单独成页
2. 操作步骤必须编号；条件必须用表格列出
3. 矛盾信息必须标注 `> ⚠️ 来源冲突：…`
4. 每页末尾注明来源文件

## 质量标准
- 每个概念页：必须有定义 + 适用范围
- 每个流程页：必须有步骤 + 前提条件 + 注意事项
- 每个规则页：必须有条件 + 例外 + 来源引用
""",
    "research": """\
# Schema — {name}

## 知识库定位
研究调研知识库，积累行业洞见、数据和方法论。

## 知识域定义
| 域 ID | 名称 | 描述 |
|---|---|---|
| KD-1 | 核心发现 | 重要结论、数据和洞见 |
| KD-2 | 方法论 | 研究方法、分析框架 |
| KD-3 | 案例 | 典型案例和实例 |
| KD-4 | 争议 | 不同来源的分歧观点 |

## 命名规范
- 发现页：`发现-主题.md`
- 方法页：`方法-名称.md`
- 案例页：`案例-名称.md`

## AI 编译指令
1. 区分「事实」和「观点」，标注来源
2. 不同来源的矛盾数据必须同时保留并标注
3. 优先提炼可被引用的核心结论
4. 数据必须注明来源和时间
""",
    "project": """\
# Schema — {name}

## 知识库定位
项目知识管理，记录决策、需求、技术方案和会议纪要。

## 知识域定义
| 域 ID | 名称 | 描述 |
|---|---|---|
| KD-1 | 决策记录 | 重要决定、背景和理由 |
| KD-2 | 需求文档 | 功能需求、验收标准 |
| KD-3 | 技术方案 | 架构设计、技术选型 |
| KD-4 | 会议纪要 | 讨论内容、行动项 |

## 命名规范
- 决策页：`决策-主题.md`
- 需求页：`需求-功能名.md`
- 技术页：`技术-方案名.md`
- 会议页：`会议-日期-主题.md`

## AI 编译指令
1. 决策类：提炼「决定了什么」+「为什么这么决定」
2. 需求类：提炼「要做什么」+「不做什么」+「验收标准」
3. 会议类：提炼行动项，注明负责人和时间节点
""",
    "general": """\
# Schema — {name}

## 知识库定位
通用知识库，记录各类知识、经验和资料。

## 命名规范
- **页面文件名**：小写字母，连字符分隔，如 `my-concept.md`
- **页面标题**：中英文均可，在首行 `# 标题` 中声明
- **标签**：使用 `#标签名` 格式

## 内部链接
- 基本格式：`[[page-name]]`
- 带显示文本：`[[page-name|显示文本]]`

## AI 编译指令
1. 每个独立知识点单独成页
2. 添加 [[内部链接]] 关联相关概念
3. 矛盾信息用 `> ⚠️ 来源冲突：…` 标注
4. 每页末尾注明来源

## 材料分级
| 级别 | 类型 | 处理方式 |
|------|------|----------|
| T0   | 纯文本 / Markdown | 直接编译 |
| T1   | PDF / Word / Excel | 提取文本后编译 |
| T2   | 图像型 PDF | 逐页 OCR 后编译 |
| T3   | 图片 / 截图 | OCR → 编译 |
""",
}


def create_repo(name: str, description: str = "",
                schema_template: str = "general") -> dict:
    """Scaffold a new repository with default pages and meta files."""
    if not re.match(r"^[a-zA-Z0-9_\-\u4e00-\u9fff]+$", name):
        raise ValueError("仓库名包含非法字符，只允许字母、数字、连字符、下划线和中文")

    repo_dir = REPOS_DIR / name
    if repo_dir.exists():
        raise ValueError(f"知识库 '{name}' 已存在")

    REPOS_DIR.mkdir(parents=True, exist_ok=True)
    for sub in ("pages", "raw", "processed", ".meta/sidecars"):
        (repo_dir / sub).mkdir(parents=True)

    now = datetime.now(timezone.utc).isoformat()

    # ── Default pages ──────────────────────────────────────────────
    index_md = f"""# {name}

> **{name}** 的知识库首页，由 PrismWiki 自动创建。

## 概览

本知识库尚未添加内容。您可以：

1. 在「素材」标签上传 PDF / Word / 图片等原始材料
2. 点击「编译」让 AI 自动整理为 Wiki 页面
3. 或直接点击左侧 **+** 新建页面

## 目录

- [[schema|结构定义]] — 知识库的 Schema 与规范
"""

    tpl_key = schema_template if schema_template in SCHEMA_TEMPLATES else "general"
    schema_md = SCHEMA_TEMPLATES[tpl_key].format(name=name)

    (repo_dir / "pages" / "index.md").write_text(index_md, encoding="utf-8")
    (repo_dir / "pages" / "schema.md").write_text(schema_md, encoding="utf-8")

    # ── Meta files ─────────────────────────────────────────────────
    repo_id = str(uuid.uuid4())
    info = {
        "id":          repo_id,
        "name":        name,
        "description": description,
        "created_at":  now,
        "page_count":  2,
    }
    (_meta_dir(name) / "repo_info.json").write_text(
        json.dumps(info, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    wiki_index = {
        "repo": name,
        "pages": [
            {"path": "pages/index.md",  "title": "首页",  "tags": [], "updated_at": now, "backlinks": []},
            {"path": "pages/schema.md", "title": "Schema","tags": [], "updated_at": now, "backlinks": []},
        ],
        "updated_at": now,
    }
    (_meta_dir(name) / "wiki_index.json").write_text(
        json.dumps(wiki_index, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    (_meta_dir(name) / "link_graph.json").write_text(
        json.dumps({"nodes": [], "edges": []}, indent=2), encoding="utf-8"
    )
    (_meta_dir(name) / "jobs.json").write_text(
        json.dumps({"jobs": []}, indent=2), encoding="utf-8"
    )

    return info


def delete_repo(name: str) -> None:
    """Permanently delete a repository directory."""
    repo_dir = REPOS_DIR / name
    if not repo_dir.exists():
        raise ValueError(f"知识库 '{name}' 不存在")
    shutil.rmtree(repo_dir)


# ── Materials index ───────────────────────────────────────────────
# Tracks per-file compilation status in .meta/materials_index.json

def _materials_index_file(repo_name: str) -> Path:
    return _meta_dir(repo_name) / "materials_index.json"


def _load_materials_index(repo_name: str) -> dict:
    with _materials_lock:
        f = _materials_index_file(repo_name)
        if f.exists():
            try:
                return json.loads(f.read_text(encoding="utf-8"))
            except Exception:
                pass
    return {}


def _save_materials_index(repo_name: str, index: dict) -> None:
    with _materials_lock:
        f = _materials_index_file(repo_name)
        f.parent.mkdir(parents=True, exist_ok=True)
        f.write_text(json.dumps(index, ensure_ascii=False, indent=2), encoding="utf-8")


def update_material_status(
    repo_name: str,
    mat_path: str,
    job_id: str,
    status: str,          # "running" | "done" | "error"
    pages_generated: list | None = None,
) -> None:
    """Record the latest compilation result for a material file."""
    with _materials_lock:
        index = _load_materials_index(repo_name)
        entry = index.get(mat_path, {})
        entry["last_job_id"]    = job_id
        entry["last_job_status"] = status
        entry["last_job_time"]  = datetime.now(timezone.utc).isoformat()
        if pages_generated is not None:
            entry["pages_generated"] = pages_generated
            entry["pages_count"]     = len(pages_generated)
        index[mat_path] = entry
        _save_materials_index(repo_name, index)


def update_material_normalize_status(
    repo_name: str,
    mat_path: str,
    status: str,                    # "normalizing" | "normalized" | "review_needed" | "approved" | "error"
    processed_path: str | None = None,
    processed_stats: dict | None = None,   # {chars, headings, tables}
) -> None:
    """Record the normalization phase status for a material file."""
    with _materials_lock:
        index = _load_materials_index(repo_name)
        entry = index.get(mat_path, {})
        entry["normalize_status"] = status
        entry["normalize_time"]   = datetime.now(timezone.utc).isoformat()
        if processed_path is not None:
            entry["processed_path"] = processed_path
        if processed_stats is not None:
            entry["processed_stats"] = processed_stats
        index[mat_path] = entry
        _save_materials_index(repo_name, index)


def compute_processed_stats(md_content: str) -> dict:
    """Count chars, headings, and markdown tables in a processed MD file."""
    lines    = md_content.splitlines()
    headings = sum(1 for l in lines if l.lstrip().startswith("#"))
    tables   = sum(1 for l in lines if l.strip().startswith("|") and "---" in l)
    return {
        "chars":    len(md_content),
        "headings": headings,
        "tables":   tables,
    }


# ── AI Configuration ──────────────────────────────────────────────

_DEFAULT_AI_CONFIG = {
    "agent_provider":      "volc",
    "agent_model":         "doubao-seed-2-0-pro-260215",
    "normalize_provider":  "volc",
    "normalize_model":     "doubao-seed-2-0-pro-260215",   # text extraction & cleaning
    "compile_provider":    "volc",
    "compile_model":       "doubao-seed-2-0-pro-260215",   # route + synthesis
    "compile_depth":       "standard",
    "organize_provider":   "volc",
    "organize_model":      "doubao-seed-2-0-lite-260215",
    "ocr_provider":        "bailian",
    "ocr_model":           "qwen3.5-omni-plus",            # multimodal image OCR
    # Embedding model selection: 'ark' | 'bailian' | 'auto'
    # 'auto' → ARK if available, else Bailian
    "embed_mode":          "ark",
}


def _ai_config_file(repo_name: str) -> Path:
    return _meta_dir(repo_name) / "ai_config.json"


def get_ai_config(repo_name: str) -> dict:
    """Return merged AI config (defaults overridden by saved values)."""
    f = _ai_config_file(repo_name)
    if f.exists():
        try:
            stored = json.loads(f.read_text(encoding="utf-8"))
            return {**_DEFAULT_AI_CONFIG, **stored}
        except Exception:
            pass
    return dict(_DEFAULT_AI_CONFIG)


def update_ai_config(repo_name: str, config: dict) -> dict:
    """Persist AI config, merging with defaults."""
    merged = {**_DEFAULT_AI_CONFIG, **config}
    f = _ai_config_file(repo_name)
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(json.dumps(merged, ensure_ascii=False, indent=2), encoding="utf-8")
    return merged


def get_materials_index(repo_name: str) -> dict:
    """Return the full materials index dict keyed by mat_path."""
    return _load_materials_index(repo_name)


def set_material_tier_override(
    repo_name: str,
    mat_path: str,
    tier_override: str | None,      # "T1" | "T2" | "T3" | None（None = 清除覆盖）
) -> None:
    """Persist (or clear) a manual tier override for one material."""
    index = _load_materials_index(repo_name)
    entry = index.get(mat_path, {})
    if tier_override:
        entry["tier_override"] = tier_override
    else:
        entry.pop("tier_override", None)
    index[mat_path] = entry
    _save_materials_index(repo_name, index)


# ── Route plan cache (per-material) ───────────────────────────────

def save_route_cache(repo_name: str, mat_path: str, raw_plan: dict) -> None:
    """Persist a raw _route() plan so the next compile can skip re-routing."""
    index = _load_materials_index(repo_name)
    entry = index.get(mat_path, {})
    entry["route_cache"] = {
        "plan":      raw_plan,
        "cached_at": datetime.now(timezone.utc).isoformat(),
    }
    index[mat_path] = entry
    _save_materials_index(repo_name, index)


def get_route_cache(repo_name: str, mat_path: str) -> dict | None:
    """Return cached raw route plan, or None if absent."""
    entry = _load_materials_index(repo_name).get(mat_path, {})
    cache = entry.get("route_cache")
    if cache and isinstance(cache.get("plan"), dict):
        return cache["plan"]
    return None


# ── Agent conversation history (per-repo, filesystem) ─────────────

_AGENT_HISTORY_LIMIT = 200

def _agent_history_file(repo_name: str) -> Path:
    return _meta_dir(repo_name) / "agent_history.json"


def load_agent_history(repo_name: str) -> list:
    """Return saved agent conversation history for a repo (newest last)."""
    f = _agent_history_file(repo_name)
    if f.exists():
        try:
            return json.loads(f.read_text(encoding="utf-8"))
        except Exception:
            pass
    return []


def save_agent_history(repo_name: str, messages: list) -> None:
    """Persist agent conversation history to .meta/agent_history.json."""
    f = _agent_history_file(repo_name)
    f.parent.mkdir(parents=True, exist_ok=True)
    to_save = [m for m in messages if not m.get("streaming")][-_AGENT_HISTORY_LIMIT:]
    f.write_text(json.dumps(to_save, ensure_ascii=False, indent=2), encoding="utf-8")


def clear_route_cache(repo_name: str, mat_path: str) -> None:
    """Remove cached route plan after it has been consumed."""
    index = _load_materials_index(repo_name)
    entry = index.get(mat_path, {})
    entry.pop("route_cache", None)
    index[mat_path] = entry
    _save_materials_index(repo_name, index)


# ── Compiled pages tracking (per-material) ────────────────────────

def save_compiled_pages(repo_name: str, mat_path: str, page_paths: list) -> None:
    """Record which wiki pages were produced from this material's last compile."""
    index = _load_materials_index(repo_name)
    entry = index.get(mat_path, {})
    entry["compiled_pages"] = page_paths
    index[mat_path] = entry
    _save_materials_index(repo_name, index)


def get_compiled_pages(repo_name: str, mat_path: str) -> list:
    """Return the list of wiki page paths produced by the last compile of mat_path."""
    entry = _load_materials_index(repo_name).get(mat_path, {})
    return entry.get("compiled_pages", [])
