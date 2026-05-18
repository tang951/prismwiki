# PrismWiki v2.2 · 生产部署手册

**版本**：v2.2 · 2026年4月  
**适用对象**：IT 后端工程师、运维  
**目标**：将 PrismWiki 部署至生产/预发布环境，支持内部团队知识底座使用及后续企微 Bot / 小程序接口接入  
**包结构**：本目录（`prismwiki/`）为自包含部署包，可直接部署运行

---

## 一、系统概述

PrismWiki 是一套基于 Flask + Python 的企业知识操作系统，核心功能：

- **知识编译流水线**：原始材料（PDF/Word/Excel/图片）→ LLM 标准化 → Wiki 页面自动生成
- **语义检索与问答**：ChromaDB 本地向量存储 + Prism Agent RAG 问答
- **知识评测飞轮**：Q&A 自动生成 → 业务评审 → 错误修正写回 → 持续优化
- **知识图谱**：页面间链接关系可视化
- **Web 管理界面**：SPA 单页应用，支持知识库管理、材料上传、Agent 对话

### 技术栈

| 层次 | 技术 |
|---|---|
| Web 框架 | Flask 3.x（Python 3.10+）|
| 前端 | 纯 Vanilla JS SPA（无框架依赖），~4700 行 |
| 向量存储 | ChromaDB（本地持久化）|
| Embedding | 火山引擎 ARK `doubao-embedding-large` 2048 维（主）/ 阿里云百炼 `text-embedding-v3` 1024 维（备）|
| LLM 推理 | 火山引擎 ARK（Doubao 系列）/ 阿里云百炼（Qwen 系列），可配置 |
| PDF 解析 | PyMuPDF（文字 PDF）+ 多模态 LLM OCR（图片/扫描件）|
| 文档解析 | python-docx · openpyxl · python-pptx · chardet |
| 异步任务 | Python 线程 + SSE 实时推流 |
| 存储格式 | 文件系统（Markdown 页面 + JSON 元数据 + ChromaDB 向量库）|

---

## 二、目录结构

```
prismwiki/                     # 自包含部署包根目录
├── server.py                  # Flask 主入口
├── config.py                  # LLM Provider 配置（⚠️ 填入真实 API Key 后再部署）
├── requirements.txt           # Python 依赖清单
├── .gitignore                 # 排除密钥和数据文件
│
├── engine/
│   ├── __init__.py
│   └── wiki/                  # PrismWiki 后端 Python 包
│       ├── __init__.py        # Flask Blueprint 导出（wiki_bp，挂载于 /wiki/api/*）
│       ├── routes.py          # 全部 API 路由（20+ 条）
│       ├── repo.py            # 知识仓库 CRUD
│       ├── wiki_page.py       # 页面 CRUD + 全文搜索
│       ├── graph.py           # 知识图谱构建
│       ├── brain.py           # Prism Agent（向量检索 + LLM 问答）
│       ├── eval.py            # 知识评测飞轮
│       ├── vector_store.py    # ChromaDB 向量存储封装
│       ├── jobs.py            # 异步任务队列（SSE 实时推流）
│       ├── compile.py         # 编译流水线（RAW → Wiki，1900+ 行）
│       └── normalize/         # 材料标准化子包
│           ├── classifier.py  #   材料分级（T1/T1+/T2/T3）
│           ├── t1_extract.py  #   轻量文档提取（PDF/Word/Excel/PPT/CSV）
│           └── pdf_extractor.py #   PDF 智能解析引擎（三轨路由 · 并发 OCR）
│
├── wiki/                      # PrismWiki 前端 SPA
│   ├── index.html             # SPA 入口
│   ├── app.js                 # 全部前端逻辑（~4700 行）
│   ├── app.css                # 极简深色主题
│   └── repos/                 # ⚠️ 知识仓库数据存储根目录（生产环境需挂载持久化存储）
│       └── {uuid}/            # 每个知识库以 UUID 唯一标识
│           ├── pages/         #   Wiki 页面（.md 文件）
│           ├── raw/           #   原始上传材料
│           ├── processed/     #   标准化后的 Markdown
│           └── .meta/         #   元数据 + 向量索引（ChromaDB）
│
├── vendor/                    # 前端第三方库（离线，无需 CDN）
│   ├── marked.min.js          #   Markdown 渲染
│   └── lucide.min.js          #   图标库
│
└── docs/                      # 交付文档
    ├── PrismWiki_生产部署手册_202604.md              # 本文档
    └── PrismWiki_接口集成需求_企微Bot_小程序_202604.md  # 接口集成需求
```

---

## 三、环境要求

### 3.1 运行环境

| 项目 | 最低要求 | 推荐配置 |
|---|---|---|
| Python | 3.10+ | 3.11 |
| 内存 | 2 GB | 4 GB+（ChromaDB 向量检索） |
| 磁盘 | 5 GB | 20 GB+（知识库数据 + ChromaDB 索引）|
| 操作系统 | Linux / macOS | Ubuntu 22.04 LTS |
| 网络 | 出网访问 LLM API | 火山引擎 ARK / 阿里云百炼 API 白名单 |

### 3.2 Python 依赖

```bash
# 推荐用虚拟环境隔离
python3 -m venv .venv && source .venv/bin/activate

pip3 install -r requirements.txt
```

> Embedding 使用火山引擎 `doubao-embedding-large` 2048 维（主）和阿里云百炼 `text-embedding-v3` 1024 维（备），两者均为云端 API，无需本地下载模型文件，但需确保服务器可访问对应 API 端点。

---

## 四、配置说明

### 4.1 LLM API Key 配置

编辑 `config.py`（或通过环境变量覆盖）：

```python
# 火山引擎 ARK（Doubao 系列）
VOLC_API_KEY         = "your-volc-api-key"
VOLC_BASE_URL        = "https://ark.cn-beijing.volces.com/api/v3"
VOLC_EMBED_ENDPOINT  = "ep-xxx"   # ARK 控制台 → doubao-embedding-large 接入点 ID
VOLC_EMBED_DIMS      = 2048       # MRL 截断支持：2048 / 1024 / 512 / 256
MODEL_PRO            = "doubao-seed-2-0-pro-260215"
MODEL_LITE           = "doubao-seed-2-0-lite-260215"
MODEL_MINI           = "doubao-seed-2-0-mini-260215"

# 阿里云百炼（Qwen 系列 · 备用 LLM + 备用 Embedding + Vision OCR）
BAILIAN_API_KEY      = "your-bailian-api-key"
BAILIAN_BASE_URL     = "https://dashscope.aliyuncs.com/compatible-mode/v1"
BAILIAN_EMBED_MODEL  = "text-embedding-v3"   # 备用 Embedding，1024 维
BAILIAN_EMBED_DIMS   = 1024
BAILIAN_MODEL_VISION = "qwen3.5-omni-plus"  # 多模态 OCR
BAILIAN_MODEL_PRO    = "qwen3.5-122b-a10b"
BAILIAN_MODEL_LITE   = "qwen3.5-35b-a3b"
BAILIAN_MODEL_MINI   = "qwen3.5-flash"
```

生产环境建议通过环境变量注入，不在代码中硬编码：

```bash
export VOLC_API_KEY="..."
export BAILIAN_API_KEY="..."
```

### 4.2 各阶段模型分配（PrismWiki）

每个知识库可在 Web UI「AI 配置中心」独立配置，也可修改默认值：

| 阶段 | 用途 | 当前默认 |
|---|---|---|
| Agent 对话 | Prism Agent 问答 | doubao-seed-2-0-pro-260215 |
| normalize | 材料标准化 | doubao-seed-2-0-pro-260215 |
| compile | 知识编译路由 + 合成 | doubao-seed-2-0-pro-260215 |
| organize | 目录整理 | doubao-seed-2-0-lite-260215 |
| ocr | 图片/扫描件识别 | qwen3.5-omni-plus（多模态）|

### 4.3 服务监听配置

`config.py` 中：

```python
SERVER_HOST = "0.0.0.0"   # 监听所有网卡
SERVER_PORT = 5001         # 服务端口
DEBUG       = False        # 生产环境务必设为 False
```

---

## 五、生产部署步骤

### 5.1 基础部署（Gunicorn + Nginx）

```bash
# 安装 Gunicorn
pip3 install gunicorn

# 启动（推荐 4 workers，SSE 需用 gevent 或 --worker-class gthread）
gunicorn -w 4 --worker-class gthread --threads 4 \
         -b 0.0.0.0:5001 \
         --timeout 300 \
         "server:app"
```

> **注意**：PrismWiki 使用 SSE（Server-Sent Events）进行实时推流，需确保 Nginx 配置 `proxy_buffering off` 和足够长的 `proxy_read_timeout`。

**Nginx 关键配置**：

```nginx
location /wiki/ {
    proxy_pass         http://127.0.0.1:5001;
    proxy_buffering    off;
    proxy_cache        off;
    proxy_read_timeout 300s;
    proxy_set_header   X-Real-IP $remote_addr;
    proxy_set_header   Host $host;

    # SSE 必须禁用 gzip
    gzip off;
}
```

### 5.2 数据持久化

`wiki/repos/` 是知识库数据根目录，包含所有 Markdown 页面、原始材料和 ChromaDB 向量索引，**必须挂载到持久化存储**（不能在容器重启后丢失）。

```bash
# 示例：挂载到 NAS 或云存储（在 prismwiki/ 根目录下执行）
ln -s /data/prismwiki-repos  wiki/repos
```

### 5.3 Docker 部署（参考）

```dockerfile
FROM python:3.11-slim

WORKDIR /app
COPY requirements.txt .
RUN pip3 install --no-cache-dir -r requirements.txt

COPY . .

EXPOSE 5001

CMD ["gunicorn", "-w", "4", "--worker-class", "gthread", \
     "--threads", "4", "-b", "0.0.0.0:5001", \
     "--timeout", "300", "server:app"]
```

```yaml
# docker-compose.yml
version: '3.8'
services:
  prismwiki:
    build: .
    ports:
      - "5001:5001"
    volumes:
      - /data/prismwiki-repos:/app/wiki/repos   # 持久化知识库数据
    environment:
      - VOLC_API_KEY=${VOLC_API_KEY}
      - BAILIAN_API_KEY=${BAILIAN_API_KEY}
      - DEBUG=False
    restart: unless-stopped
```

---

## 六、API 接口完整参考

所有接口挂载于 `/wiki/api/`，以下为完整路由列表。

### 6.1 知识仓库管理

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/wiki/api/repos` | 列出所有知识库 |
| `POST` | `/wiki/api/repos` | 创建知识库，返回 `{repo_id, uuid, name}` |
| `DELETE` | `/wiki/api/repos/<repo>` | 删除知识库（含所有数据）|
| `GET` | `/wiki/api/repos/<repo>/ai-config` | 获取该库 AI 模型配置 |
| `PUT` | `/wiki/api/repos/<repo>/ai-config` | 更新 AI 模型配置 |

### 6.2 页面 CRUD

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/wiki/api/repos/<repo>/pages` | 获取页面列表（层级结构）|
| `GET` | `/wiki/api/repos/<repo>/page?path=` | 读取页面内容（Markdown）|
| `POST` | `/wiki/api/repos/<repo>/page` | 创建页面 |
| `PUT` | `/wiki/api/repos/<repo>/page?path=` | 更新页面 |
| `DELETE` | `/wiki/api/repos/<repo>/page?path=` | 删除页面 |
| `GET` | `/wiki/api/repos/<repo>/search?q=` | 全文搜索，返回 `path · title · snippet · count` |
| `GET` | `/wiki/api/repos/<repo>/graph` | 知识图谱数据（nodes · links）|

### 6.3 素材上传与编译流水线

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/wiki/api/repos/<repo>/upload` | 上传单个原始材料（multipart/form-data）|
| `POST` | `/wiki/api/repos/<repo>/upload-folder` | 批量上传 |
| `GET` | `/wiki/api/repos/<repo>/materials` | 列出所有素材及编译状态 |
| `DELETE` | `/wiki/api/repos/<repo>/material` | 删除素材 |
| `POST` | `/wiki/api/repos/<repo>/normalize` | 启动标准化，返回 `job_id` |
| `POST` | `/wiki/api/repos/<repo>/compile` | 启动编译，返回 `job_id` |
| `GET` | `/wiki/api/repos/<repo>/compile/<job_id>/stream` | **SSE** 实时进度流 |
| `GET` | `/wiki/api/repos/<repo>/jobs` | 获取所有任务状态 |

### 6.4 向量索引

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/wiki/api/repos/<repo>/vector/stats` | 已索引页面数 |
| `POST` | `/wiki/api/repos/<repo>/vector/reindex` | 全量重建向量索引 |

### 6.5 Prism Agent（核心问答接口）

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/wiki/api/repos/<repo>/agent/chat` | **Agent 问答**（SSE 流式，含 `thinking` · `sources` · `delta` 事件）|
| `POST` | `/wiki/api/repos/<repo>/agent/lint` | 知识质量诊断 |
| `POST` | `/wiki/api/repos/<repo>/agent/save-qa` | 将对话存入 Wiki |
| `POST` | `/wiki/api/repos/<repo>/agent/submit-correction` | 提交纠错/知识反馈 |
| `GET` | `/wiki/api/repos/<repo>/agent/quick-search?q=` | 页面快速搜索 |
| `GET` | `/wiki/api/repos/<repo>/agent/ops-log?limit=N` | 知识运营日志 |

**Agent Chat 请求示例**：

```http
POST /wiki/api/repos/{repo_id}/agent/chat
Content-Type: application/json

{
  "message": "健康告知里有高血压需要补充哪些材料？",
  "history": [
    {"role": "user", "content": "..."},
    {"role": "assistant", "content": "..."}
  ],
  "context_pages": []   // 可附带 @ 引用的页面路径列表
}
```

**SSE 响应事件类型**：

```
thinking   检索上下文完成，前端可展示"正在思考"状态
sources    引用的知识页面路径列表
delta      模型输出 token（逐字流式）
status     任务完成/失败标记（done · error）
```

### 6.6 知识评测飞轮

| 方法 | 路径 | 说明 |
|---|---|---|
| `POST` | `/wiki/api/repos/<repo>/eval/generate` | SSE 流式生成 10 条 Q&A 评测集 |
| `POST` | `/wiki/api/repos/<repo>/eval/apply` | SSE 流式写回知识库 |
| `GET` | `/wiki/api/repos/<repo>/eval/history` | 历史评测记录 |
| `GET` | `/wiki/api/repos/<repo>/eval/summary` | 评测摘要（注入 Agent System Prompt）|

---

## 七、生产运维说明

### 7.1 日志与监控

- Flask 日志默认输出至 stdout，建议通过 supervisor 或 systemd 收集至日志平台
- 建议监控指标：服务响应时间、LLM API 调用次数/耗时/费用、向量检索延迟、任务队列积压数

### 7.2 API Key 费用控制

PrismWiki 在以下操作时调用 LLM API，建议在生产环境限制触发频率：

| 操作 | 调用次数估算 |
|---|---|
| 材料标准化（normalize） | 1–N 次（按页数，OCR 页每页 1 次）|
| 知识编译（compile） | 3–10 次（路由分析 + 每批次合成）|
| Prism Agent 问答 | 每次对话 1 次 |
| 评测集生成 | 1 次（流式推理）|
| 评测写回 | 1–3 次（FAQ 创建 + 来源页修正）|

### 7.3 数据备份

`wiki/repos/` 目录包含所有知识库数据，建议：
- 每日自动备份 Markdown 页面和元数据（`pages/` + `.meta/` 目录）
- ChromaDB 向量索引（`.meta/chroma/`）可从页面重建，非必须备份，但备份可避免重建开销

### 7.4 安全注意事项

当前 Demo 版本**没有内置鉴权机制**，生产部署必须在 Nginx 或应用层增加：

- 访问控制：内网 IP 白名单 / VPN 限制（管理界面）
- API 鉴权：外部接口（企微 Bot / 小程序）需增加 Token 验证或签名校验
- HTTPS：生产环境必须启用 TLS
- 敏感数据：材料上传接口涉及保险业务数据，需按公司数据安全规范处理存储路径和访问权限

---

## 八、已知限制与待优化项

| 问题 | 说明 | 优先级 |
|---|---|---|
| 无内置鉴权 | 所有接口无身份验证，生产必须在网关层处理 | 高 |
| 单机部署 | 向量存储和文件系统为本地，暂不支持多节点横向扩展 | 中 |
| SSE 长连接 | 编译任务可能持续 30–300 秒，Nginx 需正确配置超时 | 中 |
| ChromaDB 并发 | 高并发写入场景下 ChromaDB 可能存在竞争，建议编译任务串行执行 | 中 |
| 材料存储 | 原始材料存于本地文件系统，生产建议迁移至 OSS/S3 | 低 |
