# Mock LLM Server

一个可配置的本地 mock LLM 服务：**React + Vite 管理台 + Node.js API + SQLite + 可选 Redis 限流 + HTTP MCP**，同时提供 OpenAI 和 Anthropic 兼容接口。

每个 mock 模型可以配置 QPM / TPM、输出长度范围、输出 TPS、TTFT、可用性百分比、失败等待时间和缓存命中率。所有范围在每次请求时随机抽样，支持流式 SSE、超长输出和高并发压测。

![管理台概览](docs/screenshot.png)

![模型配置](docs/models.png)

## 特性

- **API Key 管理**：生成、启用/停用、轮换、删除；`admin` / `inference` 两种 scope；数据库只保存 SHA-256 哈希。
- **Mock 模型**：QPM、TPM、输出 token 范围、TPS 范围、TTFT 范围、可用性百分比（0-100，支持小数）、失败等待时间、缓存命中率范围、思维链签名密钥。
- **OpenAI 兼容**：`GET /v1/models`、`POST /v1/chat/completions`，支持流式 / 非流式 / `seed` / `max_tokens`。
- **Anthropic 兼容**：`POST /v1/messages`，支持流式 / 非流式、`thinking` 开关和可选的思维链签名 / 前缀一致性校验。
- **高并发 + 超长输出**：所有并发流共用一个调度器；按需生成文本，不预分配整段输出；支持背压和客户端断开清理；可通过 `WORKERS` 启用 Node cluster 多进程。
- **真实感模拟**：按概率返回 503、429；缓存命中时以 3-12ms 的 TTFT 返回；响应头暴露采样结果。
- **MCP 配置模型**：Streamable HTTP 单端点 `/mcp`，提供 list / get / create / update / delete 模型和用量统计 tools。
- **Skill 文档**：`server/skills/mock-llm-server/SKILL.md`，可在管理台预览、复制、下载 ZIP。
- **SQLite 单文件存储**：无外部数据库；请求统计在内存缓冲后批量写入，避免压测时写放大。
- **调用记录**：管理台支持按时间范围、HTTP 状态（成功 / 失败 / 2xx / 4xx / 5xx / 具体状态码）和模型调用名筛选请求，支持分页和一键清除全部记录。
- **可选 Redis**：配置 `REDIS_URL` 后启用按 Key + 模型 + 自然分钟的 QPM/TPM 原子限流；不配置则限流关闭、服务正常可用。

## 技术栈

| 层 | 技术 |
| --- | --- |
| 前端 | React 18 + Vite 5，手写 CSS，无 UI 框架 |
| 后端 | Node.js ESM + Express 4 |
| 数据库 | SQLite（Node 内置 `node:sqlite`，旧版本回退 `better-sqlite3`） |
| 缓存/限流 | 进程内 LRU + 可选 Redis（ioredis） |
| MCP | `@modelcontextprotocol/sdk`（Streamable HTTP、stateless、JSON response） |
| 校验 | zod |

## 目录

```
mock-llm-server/
├─ server/
│  ├─ src/
│  │  ├─ index.js             # 启动、优雅关闭
│  │  ├─ app.js               # Express 组装、静态资源、错误处理
│  │  ├─ config.js            # .env / 默认配置
│  │  ├─ db/                  # SQLite 连接、schema、seed、bootstrap Key
│  │  ├─ domain/              # 模型、API Key、请求统计、zod schema
│  │  ├─ simulation/          # 词表、随机文本、流调度、LRU 缓存
│  │  ├─ ratelimit/           # 可选 Redis QPM/TPM
│  │  ├─ routes/              # /api/v1、/v1、/mcp
│  │  ├─ mcp/                 # MCP tools、Skill 读取与 ZIP 打包
│  │  └─ middleware/          # Bearer Key 鉴权
│  ├─ scripts/                # vocab 构建、smoke、loadtest
│  └─ skills/mock-llm-server/ # SKILL.md + references
├─ web/
│  └─ src/                    # React 管理台：概览、模型、Keys、调试台、MCP
├─ docs/                      # README 截图
├─ data/                      # 运行时生成：SQLite、bootstrap-key.txt
├─ .env.example
└─ package.json               # npm workspaces
```

## 快速开始

要求：**Node.js >= 22.13（推荐 24 LTS）**，使用内置 `node:sqlite`，无原生依赖。若当前 Node 的 `node:sqlite` 仍需实验 flag，请升级 Node，或手动安装 `better-sqlite3` 作为回退驱动。

```bash
npm install
cp .env.example .env      # Windows: copy .env.example .env
npm run dev
```

- 管理台：http://127.0.0.1:5173
- API / MCP：http://127.0.0.1:8787（Vite 已代理 `/api`、`/v1`、`/mcp`）

Vite 开发代理会读取仓库根目录 `.env` 的 `HOST` / `PORT`，所以把 `PORT` 改成 8788 后不需要额外改前端配置；也可以用 `MOCK_SERVER_URL` 显式覆盖代理目标。

首次启动会：

1. 在 `data/mock-llm.db` 创建 SQLite schema。
2. 创建 3 个演示模型（`mock-fast`、`mock-long`、`mock-cached`）。
3. 生成管理 Key 并打印到终端，同时写入 `data/bootstrap-key.txt`。

用该 Key 登录管理台。数据库只保存哈希，`bootstrap-key.txt` 是唯一明文副本。

生产构建：

```bash
npm run build     # 构建 web/dist
npm start         # 单端口 8787 同时提供 API + 管理台
```

## Docker 部署

仓库自带多阶段 `Dockerfile` 和 `docker-compose.yml`。镜像内已包含管理台静态文件，不需要单独启动前端。

```bash
# 只构建镜像
docker build -t mock-llm-server:local .

# 启动 app + Redis；APP_PORT 是宿主机端口，容器内始终是 8787
APP_PORT=8787 WORKERS=4 docker compose up -d --build
```

Windows PowerShell：

```powershell
$env:APP_PORT = "8787"
docker compose up -d --build
```

访问：

- 管理台 / API / MCP：`http://localhost:8787`
- API Key 首次启动后生成，登录用：

```bash
docker compose exec app cat /app/data/bootstrap-key.txt
```

说明：

- 数据持久化在 `mock-data` volume（SQLite、bootstrap key、请求统计）；Redis AOF 在 `redis-data` volume。
- `docker compose down` 保留数据；`docker compose down -v` 会删除两个 volume，重新初始化数据库。
- 默认启用 Redis QPM/TPM 限流；不需要 Redis 时可以删除 compose 中的 `redis` 服务并去掉 `REDIS_URL`。
- 可用环境变量：`APP_PORT`、`SEED_DEMO`、`BOOTSTRAP_API_KEY`、`LOG_REQUESTS`、`LOG_LEVEL`、`CORS_ORIGIN` 等；这些值通过 compose 的 `${...}` 注入，不会读取仓库根目录 `.env` 里的 `PORT` / `DATA_DIR` / `REDIS_URL`。
- 容器使用非 root 的 `node` 用户，默认以命名 volume 挂载 `/app/data`；如果改成宿主目录 bind mount，需要确保该目录对 uid 1000 可写。

## 模型指标

| 字段 | 说明 |
| --- | --- |
| `qpm_limit` | 每 API Key + 模型每分钟请求数；`0` 不限；仅 Redis 连接时生效 |
| `tpm_limit` | 每 API Key + 模型每分钟 token 数（提示词 + 预留输出）；`0` 不限 |
| `output_tokens_min` / `max` | 输出 token 范围，每次请求均匀抽样；受 `MAX_OUTPUT_TOKENS` 和上下文裁剪 |
| `tps_min` / `max` | 输出速度范围（tokens/秒），流式按此速度产出 |
| `ttft_ms_min` / `max` | 首 token 延迟范围（毫秒） |
| `availability_percent` | 可用性百分比，0-100，支持小数；每次请求按该概率成功，否则返回 503 |
| `availability_level` | 兼容旧版 1-5 等级（100% / 99.9% / 99% / 95% / 90%）；新配置请用 `availability_percent` |
| `failure_delay_ms` | 可用性抽样失败时先等待的毫秒数；`0` 或留空表示立即失败，不影响 429 / 停用等错误 |
| `cache_hit_rate_min` / `max` | 缓存命中概率范围（0-100）；命中时 3-12ms 返回缓存文本 |
| `thinking_key` | 思维链签名密钥；留空表示不启用。只写入数据库，不出现在模型列表响应里 |
| `thinking_consistency` | 是否校验回传 thinking block 的签名和 system / tools / 历史前缀；默认 `true` |
| `context_window` | 上下文窗口，必须 >= 输出上限 |

`failure_delay_ms` 只影响「可用性抽样失败」这一条路径：命中失败后先等待指定毫秒再返回 `503 model_unavailable`，方便模拟上游超时/重试；不填或 `0` 时立即失败。QPM/TPM 的 429 和模型停用的 503 不受它影响。

文本由 **2000 个英文词的内存词表** 随机抽样拼接，每个词的 token 数在启动 / 构建时预计算，生成时只做整数累加。句子长度、标点和大小写也会随机变化，便于观察流式效果。

更细的语义和调参建议见 [server/skills/mock-llm-server/references/metrics.md](server/skills/mock-llm-server/references/metrics.md)。

## API 示例

```bash
export MOCK_API_KEY=mllm_xxx

curl http://localhost:8787/v1/models \
  -H "Authorization: Bearer $MOCK_API_KEY"

curl http://localhost:8787/v1/chat/completions \
  -H "Authorization: Bearer $MOCK_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "mock-fast",
    "stream": true,
    "max_tokens": 256,
    "messages": [{"role": "user", "content": "hello"}]
  }'
```

非流式响应包含标准字段和额外的 `mock` 元数据：

```json
{
  "choices": [{"message": {"role": "assistant", "content": "..."}, "finish_reason": "stop"}],
  "usage": {"prompt_tokens": 12, "completion_tokens": 356, "total_tokens": 368},
  "mock": {"cache_hit": false, "ttft_ms": 241, "tps": 112.4, "availability_level": 1, "availability_percent": 100, "failure_delay_ms": 0}
}
```

流式响应是标准 SSE，最终以 `data: [DONE]` 结束。响应头会带 `x-mock-cache`、`x-mock-plan-ttft-ms`、`x-mock-plan-tps`、`x-mock-output-tokens`、`x-mock-availability-percent`、`x-mock-failure-delay-ms`、`x-ratelimit-*` 等调试信息。

### Anthropic 兼容：`POST /v1/messages`

请求体使用 Anthropic Messages 格式，`max_tokens` 必填；支持 `system` 字符串或 text block 数组：

```bash
curl http://localhost:8787/v1/messages \
  -H "x-api-key: $MOCK_API_KEY" \
  -H "anthropic-version: 2023-06-01" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "mock-fast",
    "max_tokens": 256,
    "system": "You are a concise mock assistant.",
    "messages": [{"role": "user", "content": "hello"}]
  }'
```

非流式响应：

```json
{
  "id": "msg_...",
  "type": "message",
  "role": "assistant",
  "model": "mock-fast",
  "content": [{"type": "text", "text": "..."}],
  "stop_reason": "end_turn",
  "stop_sequence": null,
  "usage": {
    "input_tokens": 18,
    "output_tokens": 256,
    "cache_creation_input_tokens": 0,
    "cache_read_input_tokens": 0
  },
  "mock": {"cache_hit": false, "ttft_ms": 241, "tps": 112.4}
}
```

流式请求设置 `"stream": true`，返回 Anthropic SSE 事件：

```text
event: message_start
data: {"type":"message_start","message":{...}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"..."}}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":256}}

event: message_stop
data: {"type":"message_stop"}
```

A 接口与 O 接口共用同一套模型指标、缓存、可用性、失败等待和 Redis QPM/TPM 限制；用量统计里的 `endpoint` 为 `/v1/messages`，`x-mock-protocol: anthropic` 表示当前协议，`x-mock-thinking` 表示思维链状态。

### 思维链签名（Thinking）

在管理台的模型编辑里填写 **签名密钥**（或通过 MCP / API 的 `thinking_key`），该模型才会生成思维链。密钥留空时不会返回 thinking block。请求通过 `thinking` 开关控制：

```json
{
  "model": "mock-thinking",
  "max_tokens": 256,
  "thinking": {"type": "enabled", "budget_tokens": 1024},
  "system": "You are a concise assistant.",
  "messages": [{"role": "user", "content": "hello"}]
}
```

开启后，响应在 text 前返回：

```json
{"type":"thinking","thinking":"分析请求 ...。先拆解约束，再组织最终回答。","signature":"..."}
```

签名是使用该模型密钥生成的确定性 HMAC，绑定 **model + system/tools + 该块之前的全部消息 + thinking 文本**。同一请求、同一会话前缀会得到相同签名；更换密钥、篡改签名或修改 system/tools/历史前缀都会失效。

模型开启 `thinking_consistency`（默认开）时，回传的 `thinking` / `redacted_thinking` block 会逐个校验：

```text
messages.1.content.0: Invalid `signature` in `thinking` block
```

如果签名有效但前缀变了，错误会追加：

```text
The block is bound to a different conversation. Remove the block, or set
`thinking.block_binding.prefix_mismatch_behavior` to "drop_block".
```

流式请求会先发 `content_block_start`（thinking）、`thinking_delta`、`signature_delta`、`content_block_stop`，再发 text block。响应头 `x-mock-thinking` 为 `signed` / `off` / `disabled`，便于确认当前行为。

完整接口见 [server/skills/mock-llm-server/references/api.md](server/skills/mock-llm-server/references/api.md)。

## 火山方舟 Mock

登录管理台并打开「方舟 Mock」。在这里可以签发用于素材 API 验签的 AK/SK，上传测试文件，配置审核时长范围和通过、拒绝样本，并为 `480p`、`720p`、`1080p`、`4k` 绑定视频样片。素材审核按文件 SHA-256 匹配，有拒绝样本命中即拒绝，其他情况通过。审核时长在提交时从配置范围抽取，文件就绪后开始计时。

| 用途 | 地址及鉴权 |
| --- | --- |
| 方舟素材 | `POST /?Action=<Action>&Version=2024-01-01`，AK/SK 签名使用 `cn-beijing/ark`，支持 `CreateAssetGroup`、`ListAssetGroups`、`CreateAsset`、`GetAsset`、`ListAssets` |
| 方舟视频 | `/api/v3`，使用项目已有的推理 API Key，支持创建及按 ID 查询视频任务 |

`CreateAsset` 接收文件 URL。Mock 下载外部文件并存入 `DATA_DIR/media`，业务端用 `GetAsset` 轮询结果。素材查询链接每次签发 12 小时，视频链接从任务成功起有效 24 小时。视频请求指定的档位缺少样片时，从其他已配置档位随机选择。若四档均未配置，任务返回 `failed`。

部署在反向代理后时，将 `PUBLIC_BASE_URL` 设为调用方可访问的服务地址，并保留客户端为素材请求签名时使用的 `Host` 请求头。

## Redis 限流（可选）

```env
REDIS_URL=redis://127.0.0.1:6379/0
```

- **不配置**：QPM/TPM 不生效，服务正常可用；响应头 `x-mock-ratelimit: off`。
- **已连接**：按 `API Key + 模型 + 自然分钟` 用 Lua 原子预扣 QPM 和 TPM；超限返回 429 + `retry-after`。
- **配置了但连接失败**：fail-open，服务继续可用，响应头 `x-mock-ratelimit: degraded`，管理台显示警告。
- Redis key 前缀默认 `mockllm`，可通过 `REDIS_PREFIX` 修改。

本机开发时如果 Redis 由 Docker 映射到非默认端口，按实际端口配置即可，例如：

```env
REDIS_URL=redis://127.0.0.1:33670/0
```

当前仓库本地 `.env` 已按本机 Redis 端口配置；启动日志会显示 `Redis 已连接（QPM/TPM 生效）`。管理台顶栏和概览页会显示 Redis 状态。没有 Redis 也可以完整使用模型、缓存、可用性等所有其他能力。

## MCP 配置模型

MCP 地址：`http://localhost:8787/mcp`，标准 **Streamable HTTP**，无状态，`POST /mcp`。

```json
{
  "mcpServers": {
    "mock-llm-server": {
      "url": "http://localhost:8787/mcp"
    }
  }
}
```

仅支持 stdio 的客户端可以用 `npx mcp-remote http://localhost:8787/mcp` 转接。

**当前 MCP 不鉴权**（按需求实现）。默认只监听 `127.0.0.1`；如果暴露到局域网/公网，请在反向代理层加访问控制，并注意任何能访问 `/mcp` 的客户端都能增删模型。

Tools：

| Tool | 说明 |
| --- | --- |
| `get_server_info` | 地址、鉴权方式、Redis 状态、词表、指标语义 |
| `list_models` / `get_model` | 查询模型 |
| `create_model` | 创建模型，参数与 REST 一致 |
| `update_model` | 局部更新指标 |
| `delete_model` | 删除模型 |
| `get_usage_stats` | 1h/6h/24h/7d 用量统计 |

MCP 只做模型配置和统计，不提供 Key 管理，避免绕过 API Key 鉴权。

## Skill

```bash
curl http://localhost:8787/api/v1/skill
curl -o mock-llm-server.zip http://localhost:8787/api/v1/skill/download
```

管理台的「MCP & Skills」页可以预览全文、复制、下载 ZIP。Skill 描述了 MCP tools、模型指标语义、OpenAI 接口、错误码和限流行为，适合直接交给 Agent 使用。

## 高并发与超长输出

- **多进程**：设置 `WORKERS=4` 后由 Node cluster 启动 4 个 HTTP worker，共享同一个 SQLite 和 Redis 限流；清空请求、模型缓存更新会跨 worker 同步。默认 `WORKERS=1`。
- **单一调度器**：每个 worker 的流式请求共享一个 20ms `setInterval`，每个流按 `elapsed * tps` 计算应发送的 token，不为每个请求创建独立定时器。
- **按需生成**：流式请求只在 tick 时生成需要发送的词，不会预先构建整段超长文本；非流式才一次性构建。
- **背压**：`res.write()` 返回 false 时暂停该流，等待 `drain` 后追赶；客户端断开立即从调度器移除并记录 499。
- **统计批量写入**：请求记录先入内存队列，每秒批量写 SQLite；`last_used_at` 每 Key 最多 30 秒写一次。
- **认证缓存**：API Key 校验结果缓存 5 秒，撤销/轮换时主动失效。
- **输出上限**：`MAX_OUTPUT_TOKENS` 默认 1,000,000，防止误配置打满内存。生成 100 万 token 的非流式请求会占用较多内存，压测时请控制并发。
- **压测脚本**：

```bash
npm run loadtest -- --requests 500 --concurrency 100 --max-tokens 64
npm run loadtest -- --requests 200 --concurrency 50 --stream
```

- 独立的 Python 压测场景（成功率 / RPS / p50 / p95 / p99 / TTFT，带报告）：见 [api-test 的 MockLlmLoadTest](D:/project/api-test/README.md)。

## 词表

- 源词表：`server/src/simulation/wordlist.js`（约 2000+ 词，去重后截取 2000）。
- token 数：由 `server/src/lib/tokens.js` 的离线规则计算，启动时缓存；也可以生成静态文件：

```bash
npm run vocab:build
# 生成 server/src/simulation/vocab.generated.json
```

后续启动优先读取 `vocab.generated.json`，请求路径不再分词。管理台「概览」会显示实际词数和平均 token/词。

## 配置

复制 `.env.example` 为 `.env`：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `HOST` / `PORT` | `127.0.0.1` / `8787` | 监听地址 |
| `WORKERS` | `1` | Node cluster worker 数；建议不超过 CPU 核心数 |
| `DATA_DIR` | `./data` | SQLite 和 bootstrap Key 目录 |
| `DB_PATH` | `data/mock-llm.db` | 直接指定数据库文件 |
| `REDIS_URL` | 空 | 配置后启用限流 |
| `REDIS_PREFIX` | `mockllm` | Redis key 前缀 |
| `BOOTSTRAP_API_KEY` | 自动生成 | 首次启动使用的固定管理 Key（缺少 `mllm_` 前缀时自动补上） |
| `SEED_DEMO` | `true` | 空库时创建演示模型 |
| `MAX_OUTPUT_TOKENS` | `1000000` | 单次生成硬上限 |
| `CACHE_TTL_MS` | `600000` | 模拟缓存 TTL |
| `CACHE_MAX_ENTRIES` | `300` | 每个模型缓存条数 |
| `CACHE_MAX_CHARS` | `200000` | 单条缓存文本上限 |
| `REQUESTS_RETENTION` | `20000` | 请求历史保留条数 |
| `PUBLIC_BASE_URL` | 自动 | 对外地址，用于 MCP / Skill 展示 |
| `CORS_ORIGIN` | `*` | 允许的跨域来源 |
| `LOG_REQUESTS` | `false` | 是否打印每个请求 |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |

## 脚本

| 命令 | 说明 |
| --- | --- |
| `npm run dev` | 同时启动 API（8787）与 Vite（5173） |
| `npm run dev:server` / `npm run dev:web` | 单独启动 |
| `npm run build` | 构建前端到 `web/dist` |
| `npm start` | 生产模式，单端口 8787 |
| `npm run vocab:build` | 预生成词表 token 数据 |
| `npm run smoke` | 冒烟测试（需要服务已启动） |
| `npm run loadtest -- --requests 500 --concurrency 100` | 并发压测 |

## 数据模型

- `api_keys`：名称、SHA-256 哈希、前缀、scopes、启用状态、过期时间、最后使用时间。
- `models`：全部 mock 指标。
- `requests`：请求 ID、Key、模型、状态、token、缓存、TTFT、耗时、TPS；默认保留 2 万条，每 5 分钟清理。

SQLite 连接使用 WAL、`synchronous=NORMAL` 和 5 秒 busy timeout。

## 安全说明

这是一个本地 mock / 压测工具，不是生产级 LLM 网关：

- MCP 端点当前不鉴权。
- 默认监听 `127.0.0.1`，不要直接暴露到公网。
- 管理 Key 明文只存在于 `data/bootstrap-key.txt`，不要提交到 Git（`data/` 已忽略）。
- 没有用户体系、没有登录密码、没有审计日志；只有 API Key scope。
- 生成的文本是随机词表拼接，不包含真实模型输出。

## 常见问题

**`node:sqlite` 报错 / 无法打开数据库？**
升级到 Node 24 LTS（内置 `node:sqlite` 无需 flag）。旧版本可手动安装回退驱动：`npm install better-sqlite3 -w server`。

**为什么 QPM/TPM 不生效？**
需要同时满足：模型 `qpm_limit` / `tpm_limit` 大于 0，且 `REDIS_URL` 已连接。管理台顶栏会显示 `Redis 未配置 · 限流关闭`。

**为什么缓存不命中？**
请求 messages、`max_tokens`、`temperature`、`seed` 必须完全一致；抽样也必须落在缓存命中概率内。先用相同请求多试几次。

**流式输出很慢？**
TPS 是模型配置里抽样的，检查模型 TPS 范围。`mock-long` 默认 20-45 tok/s，长输出会很久；调高 TPS 或减小输出范围即可。

**Key 丢了怎么办？**
首次启动的 Key 在 `data/bootstrap-key.txt`。如果删除了所有 Key，可以停服务、删除 `data/mock-llm.db`（会丢失配置）后重启重新生成；或重启前设置 `BOOTSTRAP_API_KEY`，并删除数据库。
