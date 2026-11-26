# Mock LLM Server API 参考

Base URL：`http://localhost:8787`（可用 `HOST` / `PORT` 修改）。

## 鉴权

```http
Authorization: Bearer mllm_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

也接受 `x-api-key: mllm_...`。`admin` scope 用于管理接口，`inference` scope 用于 `/v1`。

## 管理 API（`/api/v1`，需要 admin）

| Method | Path | 说明 |
| --- | --- | --- |
| GET | `/health` | 公开健康检查 |
| GET | `/auth/whoami` | 任意有效 Key，返回当前 Key 与 scope |
| GET | `/meta` | 可用性百分比/兼容等级、默认值、限制、接口地址 |
| GET | `/system` | 版本、Redis、词表、缓存、数据库、活跃流 |
| GET | `/models` | 模型列表 |
| POST | `/models` | 创建模型 |
| GET | `/models/:id` | 模型详情 |
| PATCH | `/models/:id` | 局部更新模型 |
| DELETE | `/models/:id` | 删除模型 |
| GET | `/api-keys` | Key 列表（含 24h 用量） |
| POST | `/api-keys` | 创建 Key，明文 token 只返回一次 |
| PATCH | `/api-keys/:id` | 改名 / 启用停用 |
| POST | `/api-keys/:id/rotate` | 轮换 Key |
| DELETE | `/api-keys/:id` | 删除 Key |
| GET | `/requests?limit=&page=&model=&key=&status=&from=&to=` | 分页请求历史；返回 `items`、`total`、`page`、`limit`、`total_pages`。`from`/`to` 为毫秒时间戳，`status` 支持 `success`、`error`、`2xx`、`4xx`、`5xx` 或具体状态码 |
| DELETE | `/requests` | 清空全部调用记录（包括尚未落盘的缓冲），返回删除行数 |
| GET | `/stats?window=24h&series=60` | 概览、分钟序列、按模型聚合、最近请求 |
| POST | `/cache/clear` | 清空模拟缓存 |
| GET | `/skill` | Skill 文本（公开） |
| GET | `/skill/download` | Skill ZIP（公开） |

创建模型请求体：

```json
{
  "id": "mock-fast",
  "display_name": "Mock Fast",
  "description": "demo",
  "qpm_limit": 0,
  "tpm_limit": 0,
  "output_tokens_min": 128,
  "output_tokens_max": 1024,
  "tps_min": 80,
  "tps_max": 140,
  "ttft_ms_min": 120,
  "ttft_ms_max": 350,
  "availability_level": 1,
  "availability_percent": 100,
  "failure_delay_ms": 0,
  "cache_hit_rate_min": 10,
  "cache_hit_rate_max": 35,
  "context_window": 128000,
  "enabled": true
}
```

## OpenAI 兼容 API（`/v1`，需要 inference）

### GET /v1/models

返回启用中的模型，额外带 `mock` 指标字段。

### POST /v1/chat/completions

请求字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `model` | string | 必填 |
| `messages` | array | 必填，支持 content 为字符串或 text part 数组 |
| `stream` | boolean | 默认 false |
| `max_tokens` / `max_completion_tokens` | number | 可选，裁剪本次输出 |
| `temperature` | number | 可选，进入缓存键 |
| `seed` | number | 可选，仅生成文本可复现；TTFT/TPS/可用性/缓存仍每请求随机 |
| `stream_options.include_usage` | boolean | 流式最后追加 usage 帧 |

非流式响应示例：

```json
{
  "id": "chatcmpl-...",
  "object": "chat.completion",
  "created": 1760000000,
  "model": "mock-fast",
  "choices": [
    {
      "index": 0,
      "message": {"role": "assistant", "content": "..."},
      "finish_reason": "stop",
      "logprobs": null
    }
  ],
  "usage": {
    "prompt_tokens": 12,
    "completion_tokens": 356,
    "total_tokens": 368,
    "prompt_tokens_details": {"cached_tokens": 0},
    "completion_tokens_details": {"reasoning_tokens": 0}
  },
  "mock": {
    "cache_hit": false,
    "ttft_ms": 241,
    "tps": 112.4,
    "availability_level": 1,
    "availability_percent": 100,
    "failure_delay_ms": 0,
    "output_tokens_planned": 356,
    "output_tokens_actual": 357
  }
}
```

流式响应为标准 SSE：

```
data: {"choices":[{"delta":{"role":"assistant","content":""},"finish_reason":null,...}]}

data: {"choices":[{"delta":{"content":"..."},"finish_reason":null,...}]}

data: {"choices":[{"delta":{},"finish_reason":"stop",...}]}

data: [DONE]
```

## Anthropic 兼容 API（`/v1/messages`，需要 inference）

请求头可使用 `Authorization: Bearer <API_KEY>` 或 `x-api-key: <API_KEY>`；`anthropic-version` 会被忽略。

请求字段：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `model` | string | 必填 |
| `messages` | array | 必填，`role` 为 `user` / `assistant`；content 支持字符串或 text block 数组 |
| `max_tokens` | number | 必填，裁剪本次输出 |
| `stream` | boolean | 默认 false |
| `system` | string / array | 可选，支持 text block 数组，计入输入 token |
| `temperature` | number | 可选，进入缓存键 |
| `thinking` | object / boolean | 可选；`{"type":"enabled","budget_tokens":1024}` 或 `{"type":"adaptive"}` 开启，`{"type":"disabled"}` 关闭 |

非流式响应示例：

```json
{
  "id": "msg_...",
  "type": "message",
  "role": "assistant",
  "model": "mock-fast",
  "content": [{"type": "text", "text": "..."}],
  "stop_reason": "max_tokens",
  "stop_sequence": null,
  "usage": {
    "input_tokens": 18,
    "output_tokens": 256,
    "cache_creation_input_tokens": 0,
    "cache_read_input_tokens": 0
  },
  "mock": {
    "cache_hit": false,
    "ttft_ms": 241,
    "tps": 112.4,
    "availability_level": 1,
    "availability_percent": 100,
    "failure_delay_ms": 0,
    "output_tokens_planned": 356,
    "output_tokens_actual": 256
  }
}
```

流式响应为 Anthropic SSE 事件：

```
event: message_start
data: {"type":"message_start","message":{...}}

event: content_block_start
data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}

event: content_block_delta
data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"..."}}

event: content_block_stop
data: {"type":"content_block_stop","index":0}

event: message_delta
data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":256}}

event: message_stop
data: {"type":"message_stop"}
```

错误响应为 Anthropic 格式：

```json
{"type": "error", "error": {"type": "rate_limit_error", "message": "..."}}
```

`stop_reason` 为 `end_turn` 或 `max_tokens`；`model` 不存在返回 `not_found_error`，可用性抽样失败返回 `overloaded_error`。A 接口与 O 接口共用 Redis QPM/TPM、缓存、可用性和失败等待。

### 思维链（thinking）

模型配置了 `thinking_key` 且请求 `thinking` 开启时，响应会在 text 前包含：

```json
{"type":"thinking","thinking":"分析请求 ...。先拆解约束，再组织最终回答。","signature":"..."}
```

签名使用模型密钥做确定性 HMAC，绑定 model、system、tools、该块之前的消息和 thinking 文本。`thinking_consistency` 开启（默认）时，回传的 thinking / redacted_thinking block 会校验签名和前缀；不通过返回 400：

```text
messages.1.content.0: Invalid `signature` in `thinking` block
```

前缀变化时追加：

```text
The block is bound to a different conversation. Remove the block, or set
`thinking.block_binding.prefix_mismatch_behavior` to "drop_block".
```

不同模型密钥签发的 block 同样返回第一句错误。模型没有 `thinking_key` 时不生成思维链，`x-mock-thinking` 为 `disabled`；有密钥但请求关闭时为 `off`。

## 响应头

| Header | 说明 |
| --- | --- |
| `x-request-id` | 请求 ID |
| `x-mock-protocol` | `anthropic`（A 接口）；O 接口不带此头 |
| `x-mock-thinking` | A 接口：`signed` / `off` / `disabled` |
| `x-mock-cache` | `hit` / `miss` / `off` |
| `x-mock-plan-ttft-ms` | 本次抽样的 TTFT |
| `x-mock-plan-tps` | 本次抽样的 TPS |
| `x-mock-output-tokens` | 本次计划输出 token |
| `x-mock-availability-level` | 兼容旧版的可用性等级 |
| `x-mock-availability-percent` | 当前配置的可用性百分比 |
| `x-mock-failure-delay-ms` | 可用性失败时的等待毫秒数（仅 503 模拟失败响应携带） |
| `x-ratelimit-limit-requests` / `remaining` | QPM 限流（Redis 已连接时） |
| `x-ratelimit-limit-tokens` / `remaining` | TPM 限流 |
| `x-ratelimit-reset` | 当前分钟窗口剩余秒数 |
| `retry-after` | 429 / 503 建议重试秒数 |

## 错误格式

```json
{
  "error": {
    "message": "QPM 限流：每个 Key 每分钟最多 60 次请求，请 12s 后重试",
    "type": "rate_limit_error",
    "param": null,
    "code": "rate_limit_exceeded"
  }
}
```

可用性失败时返回 `503 model_unavailable`；如果模型配置了 `failure_delay_ms`，服务会先等待该毫秒数再返回，响应头带 `x-mock-failure-delay-ms`。QPM/TPM 的 429 和模型停用的 503 不等待。

管理接口错误：

```json
{
  "error": {
    "code": "validation_error",
    "message": "参数校验失败",
    "details": [{"path": "tps_min", "message": "..."}]
  }
}
```
