import { config } from "../config.js";
import { prepare, transaction } from "../db/index.js";
import { newId } from "../lib/ids.js";

const pending = [];
const CLEAR_CUTOFF_KEY = "requests_cleared_at";
const INSERT_SQL = `
  INSERT INTO requests (
    id, request_id, api_key_id, api_key_name, model_id, endpoint, stream,
    status, finish_reason, prompt_tokens, completion_tokens, cached,
    ttft_ms, duration_ms, tps, error, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

function clearCutoff() {
  const row = prepare("SELECT value FROM app_meta WHERE key = ?").get(CLEAR_CUTOFF_KEY);
  return Number(row?.value) || 0;
}

function flush() {
  if (!pending.length) return;
  let rows = [];
  try {
    transaction(() => {
      // 在写锁内读取清空时间点：其他 worker 的清空操作提交后，
      // 这里会把清空前产生的待落盘记录丢掉，避免清空后又被写回来。
      const cutoff = clearCutoff();
      rows = pending.splice(0, pending.length);
      const fresh = rows.filter((row) => Number(row.created_at || 0) > cutoff);
      if (!fresh.length) return;

      const insert = prepare(INSERT_SQL);
      for (const row of fresh) {
        insert.run(
          row.id,
          row.request_id,
          row.api_key_id ?? null,
          row.api_key_name ?? null,
          row.model_id,
          row.endpoint,
          row.stream ? 1 : 0,
          row.status,
          row.finish_reason ?? null,
          Math.max(0, Math.round(row.prompt_tokens || 0)),
          Math.max(0, Math.round(row.completion_tokens || 0)),
          row.cached ? 1 : 0,
          row.ttft_ms == null ? null : Math.max(0, Math.round(row.ttft_ms)),
          row.duration_ms == null ? null : Math.max(0, Math.round(row.duration_ms)),
          row.tps == null ? null : Number(row.tps),
          row.error ?? null,
          row.created_at || Date.now(),
        );
      }
    });
  } catch {
    // 写入失败时放回队列，下一轮再试，避免统计丢数据。
    if (rows.length) pending.unshift(...rows);
  }
}

export function recordRequest(entry) {
  pending.push({
    id: newId("req"),
    created_at: Date.now(),
    ...entry,
  });
  if (pending.length >= 500) flush();
}

export function flushRequests() {
  flush();
}

/**
 * 清空所有调用记录（包括尚未落盘的缓冲）。
 * 写入 app_meta 的清空时间点用于让其他 worker 丢弃清空前产生的待落盘记录。
 * 返回删除的已落盘行数；正在处理中的请求完成后仍会正常记录。
 */
export function clearRequests() {
  pending.length = 0;
  return transaction(() => {
    prepare(
      "INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(CLEAR_CUTOFF_KEY, String(Date.now()));
    const result = prepare("DELETE FROM requests").run();
    return Number(result.changes || 0);
  });
}

function iso(value) {
  return value ? new Date(Number(value)).toISOString() : null;
}

function toRequest(row) {
  return {
    id: row.id,
    request_id: row.request_id,
    api_key_id: row.api_key_id,
    api_key_name: row.api_key_name,
    model_id: row.model_id,
    endpoint: row.endpoint,
    stream: Boolean(row.stream),
    status: Number(row.status),
    finish_reason: row.finish_reason,
    prompt_tokens: Number(row.prompt_tokens),
    completion_tokens: Number(row.completion_tokens),
    total_tokens: Number(row.prompt_tokens) + Number(row.completion_tokens),
    cached: Boolean(row.cached),
    ttft_ms: row.ttft_ms == null ? null : Number(row.ttft_ms),
    duration_ms: row.duration_ms == null ? null : Number(row.duration_ms),
    tps: row.tps == null ? null : Number(row.tps),
    error: row.error,
    created_at: iso(row.created_at),
  };
}

function statusFilterClause(status) {
  const value = String(status ?? "").trim().toLowerCase();
  if (!value || value === "all") return null;
  if (value === "success") return { sql: "status < 400", params: [] };
  if (value === "error" || value === "failed" || value === "failure") {
    return { sql: "status >= 400", params: [] };
  }
  const range = /^([2-5])xx$/.exec(value);
  if (range) {
    const start = Number(range[1]) * 100;
    return { sql: "status >= ? AND status < ?", params: [start, start + 100] };
  }
  if (/^\d{3}$/.test(value)) return { sql: "status = ?", params: [Number(value)] };
  return null;
}

function epoch(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
}

function buildRequestFilter({ modelId, apiKeyId, status, since, from, to } = {}) {
  const clauses = [];
  const params = [];
  if (modelId) {
    clauses.push("model_id = ?");
    params.push(String(modelId));
  }
  if (apiKeyId) {
    clauses.push("api_key_id = ?");
    params.push(String(apiKeyId));
  }
  const statusFilter = statusFilterClause(status);
  if (statusFilter) {
    clauses.push(statusFilter.sql);
    params.push(...statusFilter.params);
  }
  const fromAt = epoch(from) ?? epoch(since);
  if (fromAt) {
    clauses.push("created_at >= ?");
    params.push(fromAt);
  }
  const toAt = epoch(to);
  if (toAt) {
    clauses.push("created_at <= ?");
    params.push(toAt);
  }
  return {
    where: clauses.length ? `WHERE ${clauses.join(" AND ")}` : "",
    params,
  };
}

export function listRequests({
  limit = 50,
  offset = 0,
  modelId,
  apiKeyId,
  status,
  since,
  from,
  to,
} = {}) {
  const { where, params } = buildRequestFilter({
    modelId,
    apiKeyId,
    status,
    since,
    from,
    to,
  });
  const cappedLimit = Math.min(500, Math.max(1, Number(limit) || 50));
  const cappedOffset = Math.max(0, Math.floor(Number(offset) || 0));
  const rows = prepare(
    `SELECT * FROM requests ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
  ).all(...params, cappedLimit, cappedOffset);
  return rows.map(toRequest);
}

export function countRequests({ modelId, apiKeyId, status, since, from, to } = {}) {
  const { where, params } = buildRequestFilter({
    modelId,
    apiKeyId,
    status,
    since,
    from,
    to,
  });
  const row = prepare(`SELECT COUNT(*) AS count FROM requests ${where}`).get(...params);
  return Number(row.count || 0);
}

function average(value) {
  if (value === null || value === undefined) return 0;
  return Math.round(Number(value) * 10) / 10;
}

export function getStats({ windowMs = 24 * 60 * 60 * 1000, seriesMinutes = 60 } = {}) {
  const since = Date.now() - windowMs;
  const overviewRow = prepare(`
    SELECT
      COUNT(*) AS requests,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
      COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors,
      COALESCE(SUM(cached), 0) AS cache_hits,
      AVG(CASE WHEN status < 400 AND cached = 0 THEN ttft_ms END) AS avg_ttft_ms,
      AVG(CASE WHEN status < 400 AND cached = 0 THEN tps END) AS avg_tps,
      AVG(CASE WHEN status < 400 THEN duration_ms END) AS avg_duration_ms
    FROM requests WHERE created_at >= ?
  `).get(since);

  const overview = {
    requests: Number(overviewRow.requests || 0),
    prompt_tokens: Number(overviewRow.prompt_tokens || 0),
    completion_tokens: Number(overviewRow.completion_tokens || 0),
    tokens: Number(overviewRow.prompt_tokens || 0) + Number(overviewRow.completion_tokens || 0),
    errors: Number(overviewRow.errors || 0),
    cache_hits: Number(overviewRow.cache_hits || 0),
    avg_ttft_ms: average(overviewRow.avg_ttft_ms),
    avg_tps: average(overviewRow.avg_tps),
    avg_duration_ms: average(overviewRow.avg_duration_ms),
    error_rate: 0,
    cache_hit_rate: 0,
  };
  if (overview.requests > 0) {
    overview.error_rate = Math.round((overview.errors / overview.requests) * 1000) / 10;
    overview.cache_hit_rate = Math.round((overview.cache_hits / overview.requests) * 1000) / 10;
  }

  const bucketMs = 60 * 1000;
  const seriesSince = Date.now() - seriesMinutes * bucketMs;
  const seriesRows = prepare(`
    SELECT
      CAST(created_at / ? AS INTEGER) * ? AS bucket,
      COUNT(*) AS requests,
      COALESCE(SUM(completion_tokens), 0) AS tokens,
      COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors,
      COALESCE(SUM(cached), 0) AS cache_hits
    FROM requests
    WHERE created_at >= ?
    GROUP BY bucket
    ORDER BY bucket ASC
  `).all(bucketMs, bucketMs, seriesSince);

  const seriesIndex = new Map(seriesRows.map((row) => [Number(row.bucket), row]));
  const currentBucket = Math.floor(Date.now() / bucketMs) * bucketMs;
  const series = [];
  for (let i = seriesMinutes - 1; i >= 0; i -= 1) {
    const bucket = currentBucket - i * bucketMs;
    const row = seriesIndex.get(bucket);
    series.push({
      t: new Date(bucket).toISOString(),
      requests: row ? Number(row.requests) : 0,
      tokens: row ? Number(row.tokens) : 0,
      errors: row ? Number(row.errors) : 0,
      cache_hits: row ? Number(row.cache_hits) : 0,
    });
  }

  const models = prepare(`
    SELECT
      model_id,
      COUNT(*) AS requests,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
      COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors,
      COALESCE(SUM(cached), 0) AS cache_hits,
      AVG(CASE WHEN status < 400 AND cached = 0 THEN ttft_ms END) AS avg_ttft_ms,
      AVG(CASE WHEN status < 400 AND cached = 0 THEN tps END) AS avg_tps
    FROM requests
    WHERE created_at >= ?
    GROUP BY model_id
    ORDER BY requests DESC
    LIMIT 20
  `).all(since).map((row) => ({
    model_id: row.model_id,
    requests: Number(row.requests),
    prompt_tokens: Number(row.prompt_tokens),
    completion_tokens: Number(row.completion_tokens),
    tokens: Number(row.prompt_tokens) + Number(row.completion_tokens),
    errors: Number(row.errors),
    cache_hits: Number(row.cache_hits),
    avg_ttft_ms: average(row.avg_ttft_ms),
    avg_tps: average(row.avg_tps),
  }));

  const keys = prepare(`
    SELECT
      api_key_id,
      COALESCE(api_key_name, 'unknown') AS name,
      COUNT(*) AS requests,
      COALESCE(SUM(completion_tokens), 0) AS tokens
    FROM requests
    WHERE created_at >= ? AND api_key_id IS NOT NULL
    GROUP BY api_key_id
    ORDER BY requests DESC
    LIMIT 10
  `).all(since).map((row) => ({
    api_key_id: row.api_key_id,
    name: row.name,
    requests: Number(row.requests),
    tokens: Number(row.tokens),
  }));

  return {
    window_ms: windowMs,
    overview,
    series,
    models,
    keys,
    recent: listRequests({ limit: 12 }),
  };
}

export function countRequestsSince(since) {
  const row = prepare("SELECT COUNT(*) AS count FROM requests WHERE created_at >= ?").get(Number(since) || 0);
  return Number(row.count || 0);
}

export function pruneRequests() {
  const total = Number(prepare("SELECT COUNT(*) AS count FROM requests").get().count);
  if (total <= config.requestsRetention) return 0;
  const removed = prepare(`
    DELETE FROM requests
    WHERE rowid NOT IN (
      SELECT rowid FROM requests ORDER BY created_at DESC LIMIT ?
    )
  `).run(config.requestsRetention);
  return Number(removed.changes || 0);
}

const flushTimer = setInterval(flush, 1000);
flushTimer.unref?.();
