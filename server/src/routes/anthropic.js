import express from "express";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { config } from "../config.js";
import { logger } from "../logger.js";
import { delay } from "../lib/async.js";
import { newMessageId } from "../lib/ids.js";
import {
  AppError,
  anthropicErrorBody,
  anthropicErrorType,
} from "../lib/errors.js";
import { uniform, uniformInt } from "../lib/random.js";
import { getModel, getModelSigningKey } from "../domain/models.js";
import { recordRequest } from "../domain/usage.js";
import { availabilityPercentForModel } from "../domain/constants.js";
import {
  buildThinkingText,
  signThinking,
  thinkingPrefix,
  thinkingTextOf,
  verifyThinking,
} from "../simulation/thinking.js";
import { rateLimiter, rateLimitHeaders } from "../ratelimit/index.js";
import { getCached, putCached } from "../simulation/cache.js";
import {
  buildText,
  countMessageTokens,
  extractMessageText,
  WordStream,
} from "../simulation/generator.js";
import { countTextTokens } from "../simulation/vocab.js";
import { streamScheduler } from "../simulation/scheduler.js";
import { requireApiKey } from "../middleware/auth.js";

export const anthropicRouter = express.Router();

function invalid(message, code = "invalid_request") {
  const error = new AppError(400, code, message);
  error.anthropicType = "invalid_request_error";
  return error;
}

function modelError(status, type, message, code) {
  const error = new AppError(status, code, message);
  error.anthropicType = type;
  return error;
}

function parseThinking(value) {
  if (value === undefined || value === null || value === false) {
    return { enabled: false, budgetTokens: null };
  }
  if (value === true) return { enabled: true, budgetTokens: null };
  if (typeof value !== "object" || Array.isArray(value)) {
    throw invalid("thinking 必须是对象或布尔值", "invalid_thinking");
  }
  const type = typeof value.type === "string" ? value.type : "";
  if (type === "disabled") return { enabled: false, budgetTokens: null };
  if (type !== "enabled" && type !== "adaptive") {
    throw invalid(
      "thinking.type 必须是 enabled、adaptive 或 disabled",
      "invalid_thinking",
    );
  }
  let budgetTokens = null;
  if (value.budget_tokens !== undefined && value.budget_tokens !== null) {
    budgetTokens = Number(value.budget_tokens);
    if (!Number.isFinite(budgetTokens) || budgetTokens < 1) {
      throw invalid(
        "thinking.budget_tokens 必须是大于 0 的整数",
        "invalid_thinking",
      );
    }
    budgetTokens = Math.floor(budgetTokens);
  }
  return { enabled: true, budgetTokens };
}

function parseMessageRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("请求体必须是 JSON 对象");
  }

  const model = typeof body.model === "string" ? body.model.trim() : "";
  if (!model) throw invalid("缺少 model 字段", "model_required");

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    throw invalid("messages 必须是非空数组", "messages_required");
  }
  body.messages.forEach((message, index) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      throw invalid(`messages[${index}] 必须是对象`, "invalid_messages");
    }
    if (message.role !== "user" && message.role !== "assistant") {
      throw invalid(
        `messages[${index}].role 必须是 user 或 assistant`,
        "invalid_messages",
      );
    }
    if (message.content !== undefined && message.content !== null) {
      if (
        typeof message.content !== "string" &&
        !Array.isArray(message.content)
      ) {
        throw invalid(
          `messages[${index}].content 必须是字符串或 block 数组`,
          "invalid_messages",
        );
      }
    }
  });

  const rawMax = body.max_tokens;
  if (rawMax === undefined || rawMax === null || rawMax === "") {
    throw invalid("缺少 max_tokens 字段", "max_tokens_required");
  }
  const maxTokens = Number(rawMax);
  if (!Number.isFinite(maxTokens) || maxTokens < 1) {
    throw invalid("max_tokens 必须是大于 0 的整数", "invalid_max_tokens");
  }

  const systemText = extractMessageText(body.system);
  const temperature = Number.isFinite(Number(body.temperature))
    ? Number(body.temperature)
    : 1;

  return {
    model,
    messages: body.messages,
    systemText,
    systemValue: body.system ?? null,
    tools: body.tools ?? null,
    thinking: parseThinking(body.thinking),
    stream: body.stream === true,
    maxTokens: Math.floor(maxTokens),
    temperature,
  };
}

function samplePlan(model, rng) {
  const capacityPercent = availabilityPercentForModel(model);
  const availabilityRoll = rng() * 100;
  const available = availabilityRoll < capacityPercent;

  const cacheHitRate = uniform(
    model.cache_hit_rate_min,
    model.cache_hit_rate_max,
    rng,
  );
  const cacheRoll = rng() * 100;
  const wantsCache = cacheHitRate > 0 && cacheRoll < cacheHitRate;

  const plannedTokens = uniformInt(
    model.output_tokens_min,
    model.output_tokens_max,
    rng,
  );
  const tps = Math.max(0.1, uniform(model.tps_min, model.tps_max, rng));
  const ttftMs = uniformInt(model.ttft_ms_min, model.ttft_ms_max, rng);

  return {
    capacityPercent,
    availabilityRoll,
    available,
    cacheHitRate,
    cacheRoll,
    wantsCache,
    plannedTokens,
    tps,
    ttftMs,
  };
}

function buildCacheKey(modelId, parsed) {
  const material = JSON.stringify({
    protocol: "anthropic",
    model: modelId,
    system: parsed.systemText,
    messages: parsed.messages.map((message) => ({
      role: message.role,
      content: extractMessageText(message.content),
    })),
    max_tokens: parsed.maxTokens,
    temperature: parsed.temperature,
    thinking: parsed.thinking.enabled,
  });
  return createHash("sha256").update(material).digest("hex");
}

function thinkingSource(parsed) {
  return {
    system: parsed.systemValue,
    tools: parsed.tools,
    messages: parsed.messages,
  };
}

function validateThinkingHistory(parsed, model) {
  if (
    !model.thinking_key_set ||
    !model.thinking_consistency ||
    !parsed.thinking.enabled
  ) {
    return;
  }
  const secret = getModelSigningKey(model.id);
  if (!secret) return;
  const source = thinkingSource(parsed);
  for (let messageIndex = 0; messageIndex < parsed.messages.length; messageIndex += 1) {
    const content = parsed.messages[messageIndex].content;
    if (!Array.isArray(content)) continue;
    for (let blockIndex = 0; blockIndex < content.length; blockIndex += 1) {
      const block = content[blockIndex];
      if (
        !block ||
        (block.type !== "thinking" && block.type !== "redacted_thinking")
      ) {
        continue;
      }
      const prefix = thinkingPrefix(source, messageIndex);
      const verdict = verifyThinking({
        secret,
        model: model.id,
        prefix,
        thinking: thinkingTextOf(block),
        signature: block.signature,
      });
      if (verdict === "ok") continue;
      let message = `messages.${messageIndex}.content.${blockIndex}: Invalid \`signature\` in \`thinking\` block`;
      if (verdict === "stale") {
        message +=
          ". The block is bound to a different conversation. Remove the block, or set " +
          '`thinking.block_binding.prefix_mismatch_behavior` to "drop_block".';
      }
      throw invalid(message, "invalid_thinking_signature");
    }
  }
}

function createThinking(parsed, model) {
  if (!parsed.thinking.enabled || !model.thinking_key_set) return null;
  const secret = getModelSigningKey(model.id);
  if (!secret) return null;
  const lastUser = [...parsed.messages]
    .reverse()
    .find((message) => message.role === "user");
  const text = buildThinkingText(extractMessageText(lastUser?.content));
  const prefix = thinkingPrefix(thinkingSource(parsed), parsed.messages.length);
  return {
    text,
    signature: signThinking({
      secret,
      model: model.id,
      prefix,
      thinking: text,
    }),
  };
}

function usagePayload(inputTokens, outputTokens, cached = false) {
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: cached ? inputTokens : 0,
  };
}

function applyMockHeaders(
  res,
  { model, plan, targetTokens, cached, cacheAttempted, thinking },
) {
  res.setHeader("x-mock-protocol", "anthropic");
  res.setHeader("x-mock-model", model.id);
  res.setHeader("x-mock-thinking", thinking ? "signed" : model.thinking_key_set ? "off" : "disabled");
  res.setHeader("x-mock-availability-level", String(model.availability_level));
  res.setHeader("x-mock-availability-percent", String(plan.capacityPercent));
  res.setHeader("x-mock-plan-ttft-ms", String(plan.ttftMs));
  res.setHeader("x-mock-plan-tps", String(Math.round(plan.tps * 10) / 10));
  res.setHeader("x-mock-output-tokens", String(targetTokens));
  res.setHeader("x-mock-cache", cached ? "hit" : cacheAttempted ? "miss" : "off");
}

function recordSuccess({
  req,
  model,
  requestId,
  promptTokens,
  completionTokens,
  cached,
  ttftMs,
  durationMs,
  finishReason,
  stream,
}) {
  const outputMs = Math.max(1, durationMs - ttftMs);
  recordRequest({
    request_id: requestId,
    api_key_id: req.apiKey?.id,
    api_key_name: req.apiKey?.name,
    model_id: model.id,
    endpoint: "/v1/messages",
    stream,
    status: 200,
    finish_reason: finishReason === "max_tokens" ? "length" : "stop",
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    cached,
    ttft_ms: Math.round(ttftMs),
    duration_ms: Math.round(durationMs),
    tps: cached
      ? null
      : Math.round((completionTokens / (outputMs / 1000)) * 10) / 10,
  });
}

function recordFailure({
  req,
  model,
  requestId,
  promptTokens,
  status,
  error,
  cached = false,
  stream = false,
  durationMs = null,
}) {
  recordRequest({
    request_id: requestId,
    api_key_id: req.apiKey?.id,
    api_key_name: req.apiKey?.name,
    model_id: model.id,
    endpoint: "/v1/messages",
    stream,
    status,
    finish_reason: null,
    prompt_tokens: promptTokens,
    completion_tokens: 0,
    cached,
    ttft_ms: null,
    duration_ms: durationMs == null ? null : Math.round(durationMs),
    tps: null,
    error,
  });
}

function messagePayload({
  id,
  model,
  text,
  thinking = null,
  stopReason,
  promptTokens,
  completionTokens,
  cached,
  plan,
  targetTokens,
  plannedTokens,
  ttftMs = null,
}) {
  const content = [];
  if (thinking) {
    content.push({
      type: "thinking",
      thinking: thinking.text,
      signature: thinking.signature,
    });
  }
  content.push({ type: "text", text });
  return {
    id,
    type: "message",
    role: "assistant",
    model: model.id,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: usagePayload(promptTokens, completionTokens, cached),
    mock: {
      cache_hit: cached,
      ttft_ms: ttftMs == null ? plan.ttftMs : ttftMs,
      tps: Math.round(plan.tps * 10) / 10,
      availability_level: model.availability_level,
      availability_percent: plan.capacityPercent,
      failure_delay_ms: model.failure_delay_ms,
      output_tokens_planned: plannedTokens,
      output_tokens_actual: completionTokens,
      output_tokens_target: targetTokens,
      thinking_signed: Boolean(thinking),
    },
  };
}

function startSse(res) {
  res.status(200);
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
}

function writeEvent(res, event, payload) {
  if (res.writableEnded) return true;
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return res.write(`event: ${event}\ndata: ${body}\n\n`);
}

function sendStreamError(res, message) {
  if (res.writableEnded) return;
  writeEvent(res, "error", {
    type: "error",
    error: { type: "api_error", message },
  });
  res.end();
}

function streamMessage(req, res, ctx) {
  const {
    model,
    requestId,
    promptTokens,
    targetTokens,
    plannedTokens,
    finishReason,
    cacheKey,
    canCache,
    rng,
    plan,
    cacheAttempted,
    thinking,
  } = ctx;

  const messageId = newMessageId();
  const startedAt = performance.now();
  const words = new WordStream({ targetTokens, rng });
  const textIndex = thinking ? 1 : 0;

  let produced = 0;
  let firstTokenAt = null;
  let paused = false;
  let done = false;
  let cacheChunks = canCache ? [] : null;
  let cacheChars = 0;
  let cacheOverflow = false;

  applyMockHeaders(res, {
    model,
    plan,
    targetTokens,
    cached: false,
    cacheAttempted,
    thinking,
  });
  startSse(res);

  writeEvent(res, "message_start", {
    type: "message_start",
    message: {
      id: messageId,
      type: "message",
      role: "assistant",
      model: model.id,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: usagePayload(promptTokens, 1, false),
    },
  });
  if (thinking) {
    writeEvent(res, "content_block_start", {
      type: "content_block_start",
      index: 0,
      content_block: { type: "thinking", thinking: "", signature: "" },
    });
    writeEvent(res, "content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "thinking_delta", thinking: thinking.text },
    });
    writeEvent(res, "content_block_delta", {
      type: "content_block_delta",
      index: 0,
      delta: { type: "signature_delta", signature: thinking.signature },
    });
    writeEvent(res, "content_block_stop", {
      type: "content_block_stop",
      index: 0,
    });
  }
  writeEvent(res, "content_block_start", {
    type: "content_block_start",
    index: textIndex,
    content_block: { type: "text", text: "" },
  });

  const finish = () => {
    if (done) return;
    done = true;
    streamScheduler.remove(stream);

    if (cacheChunks && !cacheOverflow) {
      putCached(model.id, cacheKey, {
        text: cacheChunks.join(""),
        tokens: produced,
        finish_reason: finishReason,
      });
    }

    writeEvent(res, "content_block_stop", {
      type: "content_block_stop",
      index: textIndex,
    });
    writeEvent(res, "message_delta", {
      type: "message_delta",
      delta: { stop_reason: finishReason, stop_sequence: null },
      usage: usagePayload(promptTokens, produced, false),
    });
    writeEvent(res, "message_stop", { type: "message_stop" });
    res.end();

    recordSuccess({
      req,
      model,
      requestId,
      promptTokens,
      completionTokens: produced,
      cached: false,
      ttftMs: firstTokenAt
        ? firstTokenAt - startedAt
        : performance.now() - startedAt,
      durationMs: performance.now() - startedAt,
      finishReason,
      stream: true,
    });
  };

  const stream = {
    tick(now) {
      if (done || paused) return;
      const elapsed = now - startedAt;
      if (elapsed < plan.ttftMs) return;

      let due = Math.floor(((elapsed - plan.ttftMs) / 1000) * plan.tps);
      if (firstTokenAt === null) due = Math.max(1, due);
      if (due <= produced) return;

      const chunk = words.produce(due - produced);
      if (!chunk.text) {
        finish();
        return;
      }

      if (firstTokenAt === null) {
        firstTokenAt = performance.now();
      }

      const delta = produced > 0 ? ` ${chunk.text}` : chunk.text;
      const ok = writeEvent(res, "content_block_delta", {
        type: "content_block_delta",
        index: textIndex,
        delta: { type: "text_delta", text: delta },
      });
      if (!ok) {
        paused = true;
        res.once("drain", () => {
          paused = false;
        });
      }

      produced = chunk.produced;
      if (cacheChunks) {
        cacheChars += delta.length;
        if (cacheChars <= config.cacheMaxChars) cacheChunks.push(delta);
        else {
          cacheOverflow = true;
          cacheChunks = null;
        }
      }

      if (produced >= targetTokens) finish();
    },

    fail(error) {
      if (done) return;
      done = true;
      streamScheduler.remove(stream);
      logger.error("Anthropic 流式生成失败", error?.message || error);
      sendStreamError(res, "流式生成失败");
      recordFailure({
        req,
        model,
        requestId,
        promptTokens,
        status: 500,
        error: "stream_error",
        stream: true,
      });
    },
  };

  res.on("close", () => {
    if (done) return;
    done = true;
    streamScheduler.remove(stream);
    recordRequest({
      request_id: requestId,
      api_key_id: req.apiKey?.id,
      api_key_name: req.apiKey?.name,
      model_id: model.id,
      endpoint: "/v1/messages",
      stream: true,
      status: 499,
      finish_reason: "cancelled",
      prompt_tokens: promptTokens,
      completion_tokens: produced,
      cached: false,
      ttft_ms: firstTokenAt ? firstTokenAt - startedAt : null,
      duration_ms: Math.round(performance.now() - startedAt),
      tps: null,
      error: "client_closed",
    });
  });

  streamScheduler.add(stream);
}

function streamCachedMessage(req, res, ctx) {
  const {
    model,
    requestId,
    promptTokens,
    entry,
    plan,
    cacheAttempted,
    targetTokens,
    thinking,
  } = ctx;

  const messageId = newMessageId();
  const startedAt = performance.now();
  const ttftMs = uniformInt(3, 12, Math.random);
  const text = entry.text;
  const completionTokens = entry.tokens;
  const stopReason = entry.finish_reason || "end_turn";
  const textIndex = thinking ? 1 : 0;

  applyMockHeaders(res, {
    model,
    plan,
    targetTokens,
    cached: true,
    cacheAttempted,
    thinking,
  });
  startSse(res);

  let closed = false;
  let done = false;
  res.on("close", () => {
    closed = true;
    if (!done && !res.writableEnded) {
      recordFailure({
        req,
        model,
        requestId,
        promptTokens,
        status: 499,
        error: "client_closed",
        cached: true,
        stream: true,
        durationMs: performance.now() - startedAt,
      });
    }
  });

  (async () => {
    try {
      writeEvent(res, "message_start", {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          model: model.id,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: usagePayload(promptTokens, 1, true),
        },
      });
      if (thinking) {
        writeEvent(res, "content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        });
        writeEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: thinking.text },
        });
        writeEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: thinking.signature },
        });
        writeEvent(res, "content_block_stop", {
          type: "content_block_stop",
          index: 0,
        });
      }
      writeEvent(res, "content_block_start", {
        type: "content_block_start",
        index: textIndex,
        content_block: { type: "text", text: "" },
      });

      await delay(ttftMs);
      if (closed || res.writableEnded) return;

      const parts = 4;
      const size = Math.max(1, Math.ceil(text.length / parts));
      for (let offset = 0; offset < text.length; offset += size) {
        if (closed || res.writableEnded) return;
        writeEvent(res, "content_block_delta", {
          type: "content_block_delta",
          index: textIndex,
          delta: { type: "text_delta", text: text.slice(offset, offset + size) },
        });
        await delay(2);
      }

      writeEvent(res, "content_block_stop", {
        type: "content_block_stop",
        index: textIndex,
      });
      writeEvent(res, "message_delta", {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: usagePayload(promptTokens, completionTokens, true),
      });
      writeEvent(res, "message_stop", { type: "message_stop" });
      done = true;
      res.end();

      recordSuccess({
        req,
        model,
        requestId,
        promptTokens,
        completionTokens,
        cached: true,
        ttftMs,
        durationMs: performance.now() - startedAt,
        finishReason: stopReason,
        stream: true,
      });
    } catch (error) {
      done = true;
      logger.error("Anthropic 缓存流式响应失败", error?.message || error);
      sendStreamError(res, "缓存响应失败");
      recordFailure({
        req,
        model,
        requestId,
        promptTokens,
        status: 500,
        error: "cache_stream_failed",
        cached: true,
        stream: true,
      });
    }
  })();
}

function respondCachedMessage(req, res, ctx) {
  const {
    model,
    requestId,
    promptTokens,
    entry,
    plan,
    cacheAttempted,
    targetTokens,
    plannedTokens,
    thinking,
  } = ctx;

  const startedAt = performance.now();
  const ttftMs = uniformInt(3, 12, Math.random);
  const stopReason = entry.finish_reason || "end_turn";

  applyMockHeaders(res, {
    model,
    plan,
    targetTokens,
    cached: true,
    cacheAttempted,
    thinking,
  });

  let aborted = false;
  const onClose = () => {
    aborted = true;
  };
  res.once("close", onClose);

  delay(ttftMs)
    .then(() => {
      res.removeListener("close", onClose);
      if (aborted || res.writableEnded) {
        recordFailure({
          req,
          model,
          requestId,
          promptTokens,
          status: 499,
          error: "client_closed",
          cached: true,
        });
        return;
      }

      res.status(200).json(
        messagePayload({
          id: newMessageId(),
          model,
          text: entry.text,
          thinking,
          stopReason,
          promptTokens,
          completionTokens: entry.tokens,
          cached: true,
          plan,
          targetTokens,
          plannedTokens,
          ttftMs,
        }),
      );

      recordSuccess({
        req,
        model,
        requestId,
        promptTokens,
        completionTokens: entry.tokens,
        cached: true,
        ttftMs,
        durationMs: performance.now() - startedAt,
        finishReason: stopReason,
        stream: false,
      });
    })
    .catch((error) => {
      res.removeListener("close", onClose);
      logger.error("Anthropic 缓存响应失败", error?.message || error);
      recordFailure({
        req,
        model,
        requestId,
        promptTokens,
        status: 500,
        error: "cache_response_failed",
        cached: true,
      });
    });
}

function respondMessageJson(req, res, ctx) {
  const {
    model,
    requestId,
    promptTokens,
    targetTokens,
    plannedTokens,
    finishReason,
    cacheKey,
    canCache,
    rng,
    plan,
    cacheAttempted,
    thinking,
  } = ctx;

  const startedAt = performance.now();
  applyMockHeaders(res, {
    model,
    plan,
    targetTokens,
    cached: false,
    cacheAttempted,
    thinking,
  });

  const built = buildText(targetTokens, rng);
  const completionTokens = built.tokens;
  const totalDelay = plan.ttftMs + (completionTokens / plan.tps) * 1000;

  if (canCache) {
    putCached(model.id, cacheKey, {
      text: built.text,
      tokens: completionTokens,
      finish_reason: finishReason,
    });
  }

  let aborted = false;
  const onClose = () => {
    aborted = true;
  };
  res.once("close", onClose);

  delay(totalDelay)
    .then(() => {
      res.removeListener("close", onClose);
      if (aborted || res.writableEnded) {
        recordFailure({
          req,
          model,
          requestId,
          promptTokens,
          status: 499,
          error: "client_closed",
        });
        return;
      }

      res.status(200).json(
        messagePayload({
          id: newMessageId(),
          model,
          text: built.text,
          thinking,
          stopReason: finishReason,
          promptTokens,
          completionTokens,
          cached: false,
          plan,
          targetTokens,
          plannedTokens,
        }),
      );

      recordSuccess({
        req,
        model,
        requestId,
        promptTokens,
        completionTokens,
        cached: false,
        ttftMs: plan.ttftMs,
        durationMs: performance.now() - startedAt,
        finishReason,
        stream: false,
      });
    })
    .catch((error) => {
      res.removeListener("close", onClose);
      logger.error("Anthropic 非流式生成失败", error?.message || error);
      recordFailure({
        req,
        model,
        requestId,
        promptTokens,
        status: 500,
        error: "generation_failed",
      });
    });
}

async function handleMessages(req, res) {
  const requestId = req.requestId;
  const startedAt = performance.now();
  res.setHeader("x-request-id", requestId);

  const parsed = parseMessageRequest(req.body);
  const model = getModel(parsed.model);
  if (!model) {
    throw modelError(
      404,
      "not_found_error",
      `模型 '${parsed.model}' 不存在`,
      "model_not_found",
    );
  }
  if (!model.enabled) {
    throw modelError(
      503,
      "overloaded_error",
      `模型 '${parsed.model}' 已停用`,
      "model_disabled",
    );
  }

  const promptTokens =
    Math.max(1, countMessageTokens(parsed.messages) + countTextTokens(parsed.systemText));
  if (promptTokens >= model.context_window) {
    throw invalid(
      `提示词约 ${promptTokens} tokens，超过模型上下文 ${model.context_window} tokens`,
      "context_length_exceeded",
    );
  }

  // Validate replayed thinking blocks before doing any rate-limit work. The
  // controller only enforces this when the caller explicitly enables thinking
  // and the model configuration asks for consistency checking.
  validateThinkingHistory(parsed, model);
  const thinking = createThinking(parsed, model);

  const rng = Math.random;
  const plan = samplePlan(model, Math.random);

  let targetTokens = Math.min(plan.plannedTokens, config.maxOutputTokens);
  let finishReason = "end_turn";
  if (targetTokens > parsed.maxTokens) {
    targetTokens = parsed.maxTokens;
    finishReason = "max_tokens";
  }
  const contextLeft = model.context_window - promptTokens;
  if (targetTokens > contextLeft) {
    targetTokens = contextLeft;
    finishReason = "max_tokens";
  }
  targetTokens = Math.max(1, Math.floor(targetTokens));

  const cacheAttempted = model.cache_hit_rate_max > 0;
  const cacheKey = buildCacheKey(model.id, parsed);
  const cacheEnabled = model.cache_hit_rate_max > 0 && config.cacheMaxChars > 0;
  const cachedEntry =
    plan.wantsCache && cacheEnabled ? getCached(model.id, cacheKey) : null;

  const limit = await rateLimiter.consume({
    apiKeyId: req.apiKey.id,
    model,
    tokens: promptTokens + targetTokens,
  });
  for (const [name, value] of Object.entries(rateLimitHeaders(limit))) {
    res.setHeader(name, value);
  }

  if (!limit.allowed) {
    const retryAfter = Math.max(
      1,
      Math.ceil(
        ((limit.reset_at || Date.now() + 60_000) - Date.now()) / 1000,
      ),
    );
    res.setHeader("retry-after", String(retryAfter));
    recordFailure({
      req,
      model,
      requestId,
      promptTokens,
      status: 429,
      error: `rate_limit_${limit.reason}`,
      stream: parsed.stream,
    });
    res.status(429).json(
      anthropicErrorBody({
        type: "rate_limit_error",
        message:
          limit.reason === "qpm"
            ? `QPM 限流：每个 Key 每分钟最多 ${limit.limit} 次请求，请 ${retryAfter}s 后重试`
            : `TPM 限流：该模型每分钟 token 上限 ${limit.token_limit ?? limit.limit}，本次预留 ${promptTokens + targetTokens} tokens`,
      }),
    );
    return;
  }

  if (!plan.available) {
    const failureDelayMs = Math.min(
      600_000,
      Math.max(0, Number(model.failure_delay_ms) || 0),
    );
    res.setHeader("x-mock-failure-delay-ms", String(failureDelayMs));
    res.setHeader("retry-after", "2");
    if (failureDelayMs > 0) await delay(failureDelayMs);
    if (res.writableEnded || res.destroyed) {
      recordFailure({
        req,
        model,
        requestId,
        promptTokens,
        status: 499,
        error: "client_closed",
        stream: parsed.stream,
      });
      return;
    }
    recordFailure({
      req,
      model,
      requestId,
      promptTokens,
      status: 503,
      error: "model_unavailable",
      stream: parsed.stream,
      durationMs: performance.now() - startedAt,
    });
    res.status(503).json(
      anthropicErrorBody({
        type: "overloaded_error",
        message: `模拟故障：模型 ${model.id} 当前不可用（配置可用性 ${plan.capacityPercent}%，本次抽样 ${plan.availabilityRoll.toFixed(2)}），请稍后重试`,
      }),
    );
    return;
  }

  const common = {
    model,
    requestId,
    promptTokens,
    targetTokens,
    plannedTokens: plan.plannedTokens,
    finishReason,
    cacheKey,
    canCache: cacheEnabled,
    rng,
    plan,
    cacheAttempted,
    thinking,
  };

  if (cachedEntry) {
    if (parsed.stream) {
      streamCachedMessage(req, res, { ...common, entry: cachedEntry });
    } else {
      respondCachedMessage(req, res, { ...common, entry: cachedEntry });
    }
    return;
  }

  if (parsed.stream) {
    streamMessage(req, res, common);
  } else {
    respondMessageJson(req, res, common);
  }
}

anthropicRouter.post(
  "/messages",
  requireApiKey("inference"),
  (req, res) => {
    Promise.resolve(handleMessages(req, res)).catch((error) => {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      const status = Number(error?.status) || 500;
      const type = error?.anthropicType || anthropicErrorType(status);
      if (status >= 500) {
        logger.error("messages 请求失败", error?.message || error);
      }
      res.status(status).json(
        anthropicErrorBody({
          type,
          message: error?.message || "内部错误",
        }),
      );
    });
  },
);
