# PrismWiki v2.4 · 独立部署包

> 企业知识底座 · 语义检索 · RAG 问答 · 全流程工程化就绪

本目录是 PrismWiki 的**自包含部署包**，可直接在生产服务器上运行，无需依赖 Demo 项目的其他模块。

---

## 目录结构

```
prismwiki/
├── server.py                    # Flask 入口
├── config.py                    # API Key 与模型配置（⚠️ 填入真实 Key 后再部署）
├── requirements.txt             # Python 依赖
├── .gitignore                   # 排除密钥和数据文件
│
├── engine/
│   └── wiki/                    # PrismWiki 后端引擎
│       ├── __init__.py          #   Blueprint 导出（wiki_bp）
│       ├── routes.py            #   API 路由（/wiki/api/*）
│       ├── repo.py              #   知识仓库管理
│       ├── wiki_page.py         #   页面 CRUD
│       ├── brain.py             #   LLM 调用（ARK / 百炼）
│       ├── vector_store.py      #   ChromaDB 向量存储
│       ├── query.py             #   语义检索 · RAG 问答
│       ├── graph.py             #   知识图谱
│       ├── eval.py              #   知识评估飞轮
│       ├── jobs.py              #   后台任务（SSE 进度）
│       ├── compile.py           #   LLM 材料标准化流水线
│       └── normalize/
│           ├── classifier.py    #   材料分级（T0–T3）
│           ├── t1_extract.py    #   轻量文档提取（PDF/Word/Excel/PPT/CSV）
│           └── pdf_extractor.py #   智能 PDF 解析（三轨路由 · 并发 OCR）
│
├── wiki/
│   ├── index.html               # SPA 入口
│   ├── app.js                   # SPA 全部前端逻辑
│   ├── app.css                  # 深色极简主题
│   └── repos/                   # 知识仓库存储根（运行时自动创建子目录）
│
├── vendor/
│   ├── marked.min.js            # Markdown 渲染
│   └── lucide.min.js            # 图标库
│
└── docs/
    ├── PrismWiki_生产部署手册_202604.md           # 完整技术框架 · 部署步骤 · API 参考 · 运维说明
    └── PrismWiki_接口集成需求_企微Bot_小程序_202604.md  # 企微 Bot + 小程序集成需求与产品规格
```

---

## 快速启动

### 1. 填写配置

编辑 `config.py`，填入真实 API Key：

```python
VOLC_API_KEY         = "你的火山引擎 ARK API Key"
VOLC_EMBED_ENDPOINT  = "ep-xxx（doubao-embedding-large 接入点）"
BAILIAN_API_KEY      = "你的阿里云百炼 API Key"
```

> 也可以通过环境变量注入，避免明文存储：
> ```bash
> export VOLC_API_KEY="..."
> export VOLC_EMBED_ENDPOINT="..."
> export BAILIAN_API_KEY="..."
> ```

### 2. 安装依赖

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

### 3. 开发模式启动

```bash
python3 server.py
# 访问：http://localhost:5001/wiki
```

### 4. 生产环境启动（Gunicorn + Nginx）

```bash
# Gunicorn（4 worker · SSE 需要 gevent 或 threaded）
gunicorn server:app \
  --workers 4 \
  --worker-class gthread \
  --threads 4 \
  --bind 0.0.0.0:5001 \
  --timeout 120 \
  --keep-alive 75
```

Nginx 配置参见 `docs/PrismWiki_生产部署手册_202604.md` §4.3。

### 5. Docker 启动

```bash
# 镜像构建（见部署手册 §5）
docker build -t prismwiki:2.4 .
docker run -d \
  -p 5001:5001 \
  -e VOLC_API_KEY="..." \
  -e VOLC_EMBED_ENDPOINT="..." \
  -e BAILIAN_API_KEY="..." \
  -v $(pwd)/wiki/repos:/app/wiki/repos \
  -v $(pwd)/chroma_db:/app/chroma_db \
  prismwiki:2.4
```

---

## API 端点速查

| 端点 | 方法 | 说明 |
|---|---|---|
| `/wiki` | GET | PrismWiki SPA 入口 |
| `/wiki/api/repos` | GET | 列出所有知识仓库 |
| `/wiki/api/repos` | POST | 创建知识仓库 |
| `/wiki/api/repos/{id}/materials` | GET | 列出所有素材（含状态）|
| `/wiki/api/repos/{id}/upload` | POST | 上传原始材料 |
| `/wiki/api/repos/{id}/normalize` | POST | 启动标准化 → 返回 job_id |
| `/wiki/api/repos/{id}/compile` | POST | 启动编译 → 返回 job_id |
| `/wiki/api/repos/{id}/compile/{job_id}/stream` | GET | **SSE** 实时事件流 |
| `/wiki/api/repos/{id}/compile/{job_id}/cancel` | POST | 取消任务（支持 `{"interrupt":true}`）|
| `/wiki/api/repos/{id}/jobs` | GET | 获取所有任务状态 |
| `/wiki/api/repos/{id}/pages` | GET | 列出仓库页面 |
| `/wiki/api/repos/{id}/query` | POST | 语义问答（RAG）|
| `/wiki/api/repos/{id}/eval` | GET/POST | 知识评估飞轮 |
| `/wiki/api/repos/{id}/graph` | GET | 知识图谱导出 |
| `/wiki/api/repos/{id}/vector/reindex` | POST | 全量重建向量索引 |
| `/api/health` | GET | 服务健康检查 |

完整 API 规格见 `docs/PrismWiki_生产部署手册_202604.md`。

---

## 变更历史

### v2.4（当前）— 任务中断健壮性全面加固

| 层 | 修复内容 |
|---|---|
| **后端 routes.py** | `cancel` 端点 dead-normalize-job 分支改用 `update_material_normalize_status`（原错误调用 `update_material_status`），P0 修复 |
| **后端 jobs.py** | 历史 job 上限从 50 提升至 100；`interrupted` 状态 job 永不被截断淘汰 |
| **前端 app.js** | `rerunInterruptedJob` 改为轮询（最长 20s）确认旧 job 已终止后再提交新任务，避免 LLM mid-flight 造成双重执行 |
| **前端 app.js** | 页面刷新后，workbench 若检测到 `normalize_status = normalizing` 且对应 job 仍存活，自动初始化 normalizePanel 并重连 SSE 进度 |
| **前端 app.js** | `compileFile` 前置校验 `_effectiveNS`：素材为 `interrupted` 时提示"请先重新解析"，从前端拦截，不走后端 |

### v2.3 — 任务中断恢复机制

- 页面离开时主动中断后端任务（`keepalive fetch + interrupt flag`）
- 刷新后展示中断 banner，支持"重新解析 / 重新编译 / 全部忽略"
- 同材料重复中断记录自动去重（仅保留最新一条）
- 中断状态视觉区分：⚡ 已中断徽章、RAW 面板中断提示

---

## 阅读说明

| 文档 | 适合读者 |
|---|---|
| `docs/PrismWiki_生产部署手册_202604.md` | IT 后端工程师、运维 |
| `docs/PrismWiki_接口集成需求_企微Bot_小程序_202604.md` | IT 后端工程师、产品 |
