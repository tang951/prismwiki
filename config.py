# =============================================================
# PrismWiki v2.2 · 配置文件
#
# ⚠️  部署前必须手动填写所有 API Key，否则服务无法启动
# ⚠️  本文件含密钥，请勿提交到 Git / 对外发布
# =============================================================

# ── 火山引擎 ARK（主力 LLM + 主 Embedding）─────────────────
# 获取地址：https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey
VOLC_API_KEY  = ""   # 必填
VOLC_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3"

# ARK 控制台 → 推理接入点 → 创建 doubao-embedding-large 接入点后获取 ep-xxx 格式 ID
VOLC_EMBED_ENDPOINT = "ep-20260429092444-r6hr7"     # 必填，格式：ep-xxxxxxxxxxxxxxxx-xxxxx
VOLC_EMBED_DIMS     = 2048   # 支持 2048 / 1024 / 512 / 256（MRL 截断）

# 火山引擎模型（三档，一般无需修改）
MODEL_PRO     = "doubao-seed-2-0-pro-260215"    # 复杂推理 · 主力
MODEL_LITE    = "doubao-seed-2-0-lite-260215"   # 中等复杂 · 速度均衡
MODEL_MINI    = "doubao-seed-2-0-mini-260215"   # 简单问答 · 低延迟
DEFAULT_MODEL = MODEL_PRO

# ── 阿里云百炼（备用 LLM + 备 Embedding + Vision OCR）───────
# 获取地址：https://bailian.console.aliyun.com/ → API Key 管理
BAILIAN_API_KEY  = ""   # 必填
BAILIAN_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1"

# 备用 Embedding：当 VOLC_EMBED_ENDPOINT 为空时自动降级
BAILIAN_EMBED_MODEL = "text-embedding-v3"
BAILIAN_EMBED_DIMS  = 1024

# 百炼模型（Qwen3.6，与 DEMO/config.py 保持同步）
BAILIAN_MODEL_PRO    = "qwen3.6-max-preview"  # 旗舰·强推理 · 知识提取
BAILIAN_MODEL_LITE   = "qwen3.6-plus"         # 效果均衡 · 报告生成
BAILIAN_MODEL_MINI   = "qwen3.6-flash"        # 极速低延迟
BAILIAN_MODEL_VISION = "qwen3.6-plus"         # 多模态视觉 · PDF OCR

# ── 服务配置 ─────────────────────────────────────────────────
SERVER_HOST = "0.0.0.0"
SERVER_PORT = 5001
DEBUG       = False   # 生产环境保持 False
