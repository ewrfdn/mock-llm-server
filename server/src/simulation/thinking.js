import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const EMPTY = "";

function canonical(value) {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonical(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function mac(secret, model, prefix, thinking) {
  return createHmac("sha256", secret)
    .update(`${model}\u0000${prefix}\u0000${thinking ?? EMPTY}`)
    .digest("base64url");
}

/**
 * Bind a thinking block to the model's conversation prefix. The prefix is
 * system + tools + every message before the assistant block being signed.
 */
export function thinkingPrefix({ system, tools, messages }, upto) {
  return sha(
    canonical({
      system: system ?? null,
      tools: tools ?? null,
      messages: (messages || []).slice(0, Math.max(0, upto)),
    }),
  );
}

export function signThinking({ secret, model, prefix, thinking }) {
  const signature = mac(secret, model, prefix, thinking ?? EMPTY);
  return Buffer.from(
    JSON.stringify({ p: prefix, m: signature }),
    "utf8",
  ).toString("base64url");
}

/** Returns "ok", "bad" (signature doesn't verify) or "stale" (valid but prefix changed). */
export function verifyThinking({ secret, model, prefix, thinking, signature }) {
  if (!secret || typeof signature !== "string" || !signature) return "bad";
  let payload;
  try {
    payload = JSON.parse(Buffer.from(signature, "base64url").toString("utf8"));
  } catch {
    return "bad";
  }
  if (
    !payload ||
    typeof payload.p !== "string" ||
    typeof payload.m !== "string"
  ) {
    return "bad";
  }
  const expected = mac(secret, model, payload.p, thinking ?? EMPTY);
  const actualBuffer = Buffer.from(payload.m);
  const expectedBuffer = Buffer.from(expected);
  if (
    actualBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    return "bad";
  }
  return payload.p === prefix ? "ok" : "stale";
}

export function thinkingTextOf(block) {
  if (!block || typeof block !== "object") return "";
  if (typeof block.thinking === "string") return block.thinking;
  if (typeof block.data === "string") return block.data;
  return "";
}

export function buildThinkingText(promptText) {
  const normalized = String(promptText || "").replace(/\s+/g, " ").trim();
  const focus = normalized ? normalized.slice(0, 80) : "用户请求";
  const digest = sha(normalized).slice(0, 8);
  return `分析请求 ${digest}：${focus}。先拆解约束，再组织最终回答。`;
}
