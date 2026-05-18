# PrismWiki v2.3 · 企业知识操作系统

> 访问地址：**http://localhost:5001/wiki**
> 引擎路径：`DEMO/engine/wiki/`

PrismWiki 是一个本地运行的企业知识库系统，核心理念是**把非结构化材料通过 LLM 流水线自动转化为可检索、可关联、可持续生长的 Wiki 页面**。每个知识库都是完全隔离的沙盒（UUID 唯一标识），支持多库并行管理。

v2.1 新增**知识评测飞轮**（Knowledge Eval Loop）：一键生成 10 条 Q&A 评测集 → 业务人员评审 → 知识写回与修正 → Prism Agent 持续优化，让回答质量从主观感知变为客观可量化。

v2.3 新增 **任务中断恢复机制**：
- **中断状态检测**：服务重启或意外关闭时，所有正在运行或排队的任务自动标记为 `interrupted`（而非 `error`），同时重置对应素材的编译状态，防止界面永久转圈
- **中断日志 Banner**：下次进入素材页面时，顶部自动展示「上次任务被中断」横幅，列出所有未完成任务（文件名、当时所处阶段、进度百分比及最后日志）
- **一键重新运行**：每条中断记录配有「重新解析」或「重新编译」按钮，点击后自动导航到对应素材并重新启动任务
- **状态持久化**：已忽略的中断记录写入 `localStorage`，刷新后不再重复提示；同时会话级别记录用户离开时正在运行的任务，辅助判断中断来源
- **运营日志集成**：`interrupted` 状态在知识运营日志面板中以琥珀色「已中断」标识展示，保持可溯源性

v2.2 新增 **知识反馈闭环与运营日志全链路**：
- **Compile Job Card**：所有「写入知识库」操作（存入 Wiki / 评测写回 / 知识反馈）均展示实时进度卡片，包含合成页面 Chips 与编译日志；**完成后展示受影响页面**（+新建 / ↻更新），可点击跳转
- **命名规范**：编译材料自动附带来源标签（`_eval_` / `_wiki_` / `_corr_` / `_know_`）+ 时间戳 + 摘要 slug，知识日志可溯源
- **存入 Wiki 内联表单**：点击「存入 Wiki」弹出标题输入框，完成后进入编译流水线，按钮变为「已存入」badge
- **知识反馈面板**：在 Prism Agent 头部点击「反馈知识」，输入正确知识内容并可附带 @ 页面引用，提交后自动触发编译（material 前缀 `_know_`）
- **@ 页面引用**：在对话输入框中键入 `@` 即弹出页面搜索下拉，选中后页面作为 Chip 附于输入框上方，发送时作为上下文传给 Agent
- **评测全量校验**：评测集「确认写入知识库」按钮须完成全部条目评审才可点击，textarea 输入实时同步到 state（刷新不丢失），material 前缀 `_eval_`
- **按钮状态持久化**：「已确认」「已提交修正」「已存入 Wiki」均进入不可逆 badge 状态，防止误操作
- **知识运营日志面板**：头部「运营日志」按钮展开侧边面板，按来源分类（评测/存Wiki/纠错/知识反馈）展示全量编译记录，含完成状态与受影响页面列表
- **eval_summary 持久化**：修正记录 append-only 累积（全历史不丢失），薄弱页面跨轮次累计统计，Prism Agent 注入精简版「知识处方」降低 token 消耗

---

## 目录结构

```
wiki/                              # PrismWiki 前端 + 数据根目录
├── README.md                      # 本文档
├── index.html                     # 前端 SPA 入口
├── app.css                        # 极简深色主题（Obsidian 风格，CSS 变量驱动）
├── app.js                         # SPA 全部逻辑（~4700 行，纯 Vanilla JS）
│
├── docs/                          # PrismWiki 产品 & 技术文档
│   ├── index.html                 # ⭐ 架构全览可视化展示页（科技感 · 飞轮图 · 流水线 · 功能矩阵）
│   ├── PrismWiki产品方案_202604.md         # v2.1：知识评测飞轮产品设计
│   ├── PrismWiki技术方案_202604.md         # v2.1：eval.py 模块 + CSV 技术规格
│   ├── PrismWiki功能版本管理_202604.md     # v2.1：模块十七~二十（评测飞轮全栈）
│   ├── PrismWiki知识库运营手册_202604.md   # v2.1：评测飞轮运营指南
│   ├── PrismWiki_v2迭代方案_202604.md
│   └── PrismWiki素材管理Dashboard方案_202604.md
│
└── repos/                         # 知识仓库存储根（每个知识库一个子目录）
    └── {repo-name}/
        ├── pages/                 # Wiki 页面（层级 .md 文件）
        │   ├── index.md           #   知识索引（自动维护）
        │   ├── log.md             #   编译日志（自动追加）
        │   ├── schema.md          #   知识库规范（Prism Agent 维护）
        │   └── {category}/        #   层级目录（如 会员体系/ · 服务指南/）
        │       └── {page}.md
        ├── raw/                   # 原始上传材料（PDF · Word · Excel · 图片等）
        ├── processed/             # 标准化后的 Markdown（{stem}_normalized.md）
        └── .meta/                 # 元数据目录
            ├── repo_info.json     #   知识库信息（UUID · name · created_at · ai_config）
            ├── wiki_index.json    #   页面索引（path · title · word_count · updated_at）
            ├── materials_index.json # 素材索引（status · job_id · compiled_pages）
            ├── link_graph.json    #   知识图谱数据（nodes · links）
            ├── jobs.json          #   任务历史记录
            ├── route_cache/       #   路由预分析缓存（避免重复分析）
            └── chroma/            #   本地向量索引（ChromaDB 持久化存储）
```

---

## 后端引擎结构

```
engine/wiki/                       # PrismWiki 后端 Python 包
├── __init__.py                    # Flask Blueprint 导出（wiki_bp）
├── routes.py                      # 全部 API 路由（/wiki/api/*，20+ 条）
├── repo.py                        # 知识仓库 CRUD（UUID 沙盒 · AI 配置 · 素材索引）
├── wiki_page.py                   # Wiki 页面 CRUD + 全文搜索 + CJK 字符统计
├── graph.py                       # 知识图谱构建（层级 rel-path 节点 · 三级链接解析）
├── brain.py                       # Prism Agent（向量检索上下文 · 意图识别 · Lint）
├── eval.py                        # 知识评测飞轮（生成评测集 · 流式写回 · FAQ 创建）⭐ v2.1
├── vector_store.py                # 本地向量存储（ChromaDB · ARK/本地双模 Embedding）
├── query.py                       # 关键词检索引擎（已弃用路由，保留备用）
├── jobs.py                        # 异步任务队列（线程安全 · SSE 实时事件缓冲）
├── compile.py                     # RAW→PROCESSED→Wiki 编译流水线（1900+ 行）
└── normalize/                     # 材料标准化子包
    ├── classifier.py              #   材料分级（T1 / T1+ / T2 / T3）
    └── pdf_extractor.py           #   智能 PDF 解析引擎（三轨路由 · 并发 OCR）
```

---

## 核心流水线：RAW → PROCESSED → Wiki

```
上传 raw/         标准化 normalize        编译 compile          结果
原始材料   ──→   _normalized.md   ──→   pages/{dir}/{page}.md  ──→  图谱 · 搜索 · Agent
```

### Phase 0 — Normalize 标准化

将原始材料提取为结构化 Markdown，写入 `processed/`。

| 格式 | 处理方式 |
|------|---------|
| `.pdf` | 三轨智能路由（见 PDF 策略） |
| `.docx` / `.doc` | python-docx 段落 + 表格（多优先级标题识别，保留合并单元格）|
| `.xlsx` / `.xls` | openpyxl 转 Markdown 表格 |
| `.md` / `.txt` | 直读，零处理 |
| `.png` / `.jpg` / `.webp` 等 | 多模态 LLM OCR（自动缩放至 30MP 以内）|

**PDF 三轨路由**：

```
第一级  元数据预判：Creator/Producer 含 PowerPoint/Canva/扫描件关键字
第二级  页面特征：字符密度 + 图片覆盖率（全页扫描）
第三级  综合分级：横版占比 + 二级结论 → T1 / T1+ / T2 / T3
```

| 分级 | 描述 | 路由策略 |
|------|------|---------|
| T1 | 纯文字 PDF | text_direct（PyMuPDF 本地提取，零 LLM）|
| T1+ | 混合型（稀疏页）| text_llm（LLM 补充格式化，max 6 并发）|
| T2 | 图密型 / 演示 PDF | image_ocr（多模态 OCR，max 3 并发）|
| T3 | 扫描件 / 全图 | image_ocr（多模态 OCR，max 3 并发）|

**图片像素安全**：所有图片在发送 OCR 前自动检查 `W × H`，超过 30MP 或最大边超过 4000px 时等比缩放，防止 API 报错。

**实时解析日志面板（3 层）**：

```
Layer 1  状态头：文件类型分级 · 总页数分布（直提/LLM/OCR） · 进度条 · 计时
Layer 2  页面网格：每页一个 chip（绿=直提 · 蓝=LLM · 紫=OCR · 红=失败）
Layer 3  日志流：实时追加，每页完成后自动滚动到底
```

### Phase 1–5 — Compile 编译

将标准化内容通过 LLM 路由 + 知识合成，生成层级结构 Wiki 页面。

| 阶段 | 说明 |
|------|------|
| Route Preview | LLM 分析文档结构，预测要创建/更新的页面（可独立执行，结果缓存在 `route_cache/`）|
| Knowledge Synthesis | 分块 LLM 合成，中文层级命名（`一级域/二级主题/知识点`）|
| Link Fixup Pass | 全量修复 `[[页面名]]` → `[[类别/页面名]]`（编译后自动执行）|
| Graph Rebuild | 自动触发知识图谱重建（防抖 3 秒）|
| Vector Upsert | 每个写入页面自动 upsert 向量索引 |

**二次编译**：对同一 PROCESSED 文件重新编译时，自动删除上次生成的关联页面（含向量），确保内容替换而非重复叠加。

#### 大文档分段编译（v2.3 · Level 2）

超过 **15,000 字符**（约 20–30 页法规类文档）的 processed 文件自动进入分段编译模式，彻底解决超长文本因单次路由/合成预算不足而导致内容丢失的问题。

```
检测 char_count > 15,000
        ↓
_segment_by_sections()          按 # / ## / 第X章节 边界切分
        ↓
每段（目标 ≤ 8,000 字符）独立走完整 Route → Synthesize 流水线
        ↓
同名页面跨段合并（--- 分隔），最终写入 Wiki
```

- 段内失败自动降级 `_extract_llm`，其余段不受影响
- 编译日志实时显示 `段 N/M 完成 | 累计 P 页`
- 适用场景：法规文件、作业细则、产品手册等大体量知识库素材

#### 关键词章节全量覆盖（v2.3 · Level 1）

`_extract_relevant_sections` 升级为两阶段策略，防止关键词分散在多章节的文档被截断丢失：

- **Phase 1**：强制保留所有含关键词或表格的章节（不受预算限制过滤）
- **Phase 2**：剩余预算填入高分非匹配章节
- 每页内容预算从 3,000–3,500 字符提升至 **6,000–7,000** 字符
- 向量检索命中数从 5 提升至 **8**

---

## 本地向量存储（vector_store.py）

PrismWiki 内置基于 [ChromaDB](https://www.trychroma.com/) 的本地向量存储，每个知识库独立持久化，为 Prism Agent 提供**语义检索**能力。

### Embedding 策略

| 优先级 | 方案 | 说明 |
|--------|------|------|
| 主 | Volcano ARK `doubao-embedding-large` | 2048 维，中文优化，需账号开通 |
| 备 | ChromaDB 内置 `all-MiniLM-L6-v2` | ONNX 本地推理，~80MB 首次下载，无需 API |

### 自动触发时机

- 编译页面**新建/更新/合并**时 → `upsert_page`
- 重新编译同文件时 → 先 `delete_pages` 清旧向量
- 手动"重建向量索引" → `reindex_all`（清空后全量重建）

### Agent 检索流程

```
用户输入 → search_similar(top-6) → 取每页前 900 字拼接上下文 → LLM 回答
                ↓（向量库为空时 fallback）
          build_global_summary() → 全量页面摘要（前 250 字）
```

### 管理入口

AI 配置弹窗 → **⑥ 向量索引** → 显示已索引页面数 + 「重建向量索引」按钮

---

## 知识图谱

- 节点 ID 为层级相对路径（如 `会员体系/会员分级规则`），全库唯一
- 三级链接解析（精确 rel-path → stem → 末段名）
- 节点大小按引用权重，D3 force 布局
- 预热 ticks 消除初始飘入动画，点击高亮 + 悬浮 tooltip

---

## 侧边栏

- 层级目录树（文件夹折叠/展开，`会员体系/` → 下级页面）
- 拖拽改变宽度（180px–280px），宽度跨会话持久化
- `[[wiki-link]]` 点击自动跳转，未找到时显示"页面不存在"占位视图
- 页面字数统计（CJK 字符 + ASCII 单词，混合文本精确计数）

---

## Prism Agent

- 全局知识管家，感知当前知识库所有页面
- 向量语义检索提供精准上下文（非全量摘要）
- 支持自然语言指令：知识质检 / 生成新页面 / Schema 生成 / 知识问答
- 对话历史以知识库 UUID 为 key 存入 `localStorage`，沙盒隔离
- 回复中 `[[页面名]]` 高亮可点击跳转
- **欢迎页（v2.3）**：移除固定快捷按钮，改为纯文字引导（"向我提问知识内容，或指令运行知识质检、生成新页面；输入 @ 可引用页面作为上下文"），避免功能描述过时

### 知识评测飞轮（v2.1）

- **生成评测集**：点击「生成评测」，LLM 流式推理生成 10 条 Q&A，含实时思考过程展示
- **内联评审气泡**：评测集以可交互气泡嵌入对话，手风琴展开逐条评审，支持全屏模式
- **CSV 离线工作流**：导出 CSV（UTF-8 BOM）→ Excel 批量填写 → 导入自动回填
- **知识写回**：确认写入后，FAQ 自动创建为 Wiki 页，错误内容修正来源页，向量索引同步更新
- **持续校准**：历史评测摘要注入 System Prompt，Agent 持续感知已确认的准确与薄弱领域

---

## AI 配置中心

每个知识库独立配置各阶段 LLM 模型（存储于 `.meta/repo_info.json`）：

| 阶段 | 用途 | 默认模型 |
|------|------|---------|
| ① Agent | Prism Agent 对话 | doubao-seed-2-0-pro-260215 |
| ② normalize | 文本格式化 / 结构提取 | doubao-seed-2-0-pro-260215 |
| ③ compile | 路由分析 + 知识合成 | doubao-seed-2-0-pro-260215 |
| ④ organize | 目录整理 | doubao-seed-2-0-lite-260215 |
| ⑤ ocr | 图片 / 扫描件 OCR | qwen3.5-omni-plus（多模态）|
| ⑥ vector | 本地向量索引管理 | — |
| ⑦ schema | Schema 页面生成 | 同 Agent |

---

## API 接口（/wiki/api/*）

### 知识仓库

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/wiki/api/repos` | 列出所有知识库 |
| `POST` | `/wiki/api/repos` | 创建知识库（返回 UUID）|
| `DELETE` | `/wiki/api/repos/<repo>` | 删除知识库 |
| `GET` | `/wiki/api/repos/<repo>/ai-config` | 获取 AI 配置 |
| `PUT` | `/wiki/api/repos/<repo>/ai-config` | 更新 AI 配置 |

### Wiki 页面

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/wiki/api/repos/<repo>/pages` | 列出所有页面（层级结构）|
| `GET` | `/wiki/api/repos/<repo>/page?path=` | 读取页面内容 |
| `POST` | `/wiki/api/repos/<repo>/page` | 创建页面 |
| `PUT` | `/wiki/api/repos/<repo>/page?path=` | 更新页面 |
| `DELETE` | `/wiki/api/repos/<repo>/page?path=` | 删除页面 |
| `GET` | `/wiki/api/repos/<repo>/search?q=` | 全文搜索（返回 `path` · `title` · `snippet` · `count`；关键词靠近摘要开头，前端高亮显示）|
| `GET` | `/wiki/api/repos/<repo>/graph` | 获取知识图谱数据 |
| `GET` | `/wiki/api/repos/<repo>/directory` | 目录整理结果 |

### 素材 & 编译流水线

| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/wiki/api/repos/<repo>/upload` | 上传原始材料（单文件）|
| `POST` | `/wiki/api/repos/<repo>/upload-folder` | 批量上传（文件夹）|
| `DELETE` | `/wiki/api/repos/<repo>/material` | 删除素材 |
| `GET` | `/wiki/api/repos/<repo>/materials` | 列出所有素材（含状态）|
| `POST` | `/wiki/api/repos/<repo>/normalize` | 启动标准化 → 返回 job_id |
| `POST` | `/wiki/api/repos/<repo>/normalize/batch` | 批量标准化 |
| `GET` | `/wiki/api/repos/<repo>/processed?path=` | 读取标准化内容 |
| `PUT` | `/wiki/api/repos/<repo>/processed?path=` | 保存编辑后内容 |
| `POST` | `/wiki/api/repos/<repo>/route-preview` | 路由预分析（不写入）|
| `POST` | `/wiki/api/repos/<repo>/compile` | 启动编译 → 返回 job_id |
| `POST` | `/wiki/api/repos/<repo>/compile/batch` | 批量编译 |
| `GET` | `/wiki/api/repos/<repo>/compile/<job_id>/stream` | **SSE** 实时事件流 |
| `GET` | `/wiki/api/repos/<repo>/jobs` | 获取所有任务状态 |

### 向量索引

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET` | `/wiki/api/repos/<repo>/vector/stats` | 已索引页面数 |
| `POST` | `/wiki/api/repos/<repo>/vector/reindex` | 全量重建向量索引 |

### Prism Agent

| 方法 | 路径 | 说明 |
|------|------|------|
| `POST` | `/wiki/api/repos/<repo>/agent/chat` | Agent 对话（SSE 流式，含 `thinking` · `sources` 事件）|
| `POST` | `/wiki/api/repos/<repo>/agent/organize` | AI 目录整理 |
| `POST` | `/wiki/api/repos/<repo>/agent/lint` | 知识质量诊断 |
| `POST` | `/wiki/api/repos/<repo>/agent/save-qa` | 将对话存入 Wiki（返回 job_id，前端展示 Compile Job Card）|
| `POST` | `/wiki/api/repos/<repo>/agent/confirm-qa` | 确认已保存（标记 confirmed）|
| `POST` | `/wiki/api/repos/<repo>/agent/submit-correction` | 提交纠错/知识反馈（返回 job_id）|
| `GET`  | `/wiki/api/repos/<repo>/agent/quick-search` | @ 引用页面快速搜索（?q=）|
| `GET`  | `/wiki/api/repos/<repo>/agent/ops-log` | 知识运营日志（?limit=N）|
| `POST` | `/wiki/api/repos/<repo>/agent/generate-schema` | AI 生成 Schema 页面 |

### 知识评测飞轮（v2.1）

| 方法 | 路径 | 说明 |
|------|------|------|
| `GET`  | `/wiki/api/repos/<repo>/eval/history` | 历史评测记录列表 |
| `POST` | `/wiki/api/repos/<repo>/eval/generate` | **SSE** 流式生成 10 条 Q&A 评测集 |
| `POST` | `/wiki/api/repos/<repo>/eval/apply` | **SSE** 流式写回知识库（FAQ 创建 + 来源页修正）|
| `GET`  | `/wiki/api/repos/<repo>/eval/summary` | 获取评测摘要文本 |
| `POST` | `/wiki/api/repos/<repo>/eval/save` | 持久化评审结果至 `pages/eval_summary.md` |
| `GET`  | `/wiki/api/repos/<repo>/eval/latest` | 获取最新一次评测结果 |

### SSE 事件类型（normalize & compile 共用）

```
classify          PDF 分级结果（tier · total · text_pages · image_pages）
page_start        每页开始处理（page · mode · total）
page_done         每页完成（page · mode · chars · total）
log               普通日志文本
llm_prompt        LLM 调用开始（stage · chars）
llm_token         LLM 输出 delta（流式 token，评测生成时用于展示思考推理过程）
llm_done          LLM 调用完成（stage · chars）
llm_waiting       LLM 等待心跳（TTFT sentinel，前端展示 waiting 动画）⭐ v2.2
heartbeat         SSE 连接保活（防超时）
eval_qa           单条 Q&A 完成（question · answer · strategy · source_pages）⭐ v2.1
synth_init        合成阶段开始（pages: [{path, title}]）⭐ v2.2
synth_page_start  单页合成开始（path）⭐ v2.2
synth_page_done   单页合成完成（path）⭐ v2.2
thinking          Agent 检索上下文完成（前端展示 thinking 气泡）⭐ v2.2
sources           Agent 引用来源（paths: [...]）⭐ v2.2
progress          进度更新（value 0~1 · message）
status            任务状态变更（done · error · cancelled）；done 时附带 pages_created / n_new / n_updated ⭐ v2.2
```

### 编译材料命名规范（v2.2）

所有反馈来源的编译材料文件名格式：

```
{prefix}{slug}_{YYYYMMDD_HHMM}_{fbid}.md

前缀说明：
_eval_   评测写回（apply_eval_results）
_wiki_   存入 Wiki（save_qa_to_wiki / agent save-qa）
_corr_   Agent 对话纠错反馈（submit-correction）
_know_   独立知识反馈面板（feedback panel / source:'know'）
```

---

## 依赖安装

```bash
pip3 install chromadb pymupdf pillow python-docx openpyxl
```

> `chromadb` 首次使用时会下载 `all-MiniLM-L6-v2` ONNX 模型（~80MB）至 `~/.cache/chroma/`，此后离线可用。

完整依赖见 `DEMO/README.md` 快速启动章节。
