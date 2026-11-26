import { useCallback, useEffect, useState } from "react";
import { api } from "../api.js";
import { Badge, EmptyState, Icon, Modal, PageHeader, Spinner, useToast } from "../components/ui.jsx";
import { formatDateTime, formatMs, formatNumber, formatTps } from "../lib/format.js";

const HOUR = 60 * 60 * 1000;

const PRESETS = [
  { id: "15m", label: "最近 15 分钟", ms: 15 * 60 * 1000 },
  { id: "1h", label: "最近 1 小时", ms: HOUR },
  { id: "6h", label: "最近 6 小时", ms: 6 * HOUR },
  { id: "24h", label: "最近 24 小时", ms: 24 * HOUR },
  { id: "7d", label: "最近 7 天", ms: 7 * 24 * HOUR },
];

const STATUS_OPTIONS = [
  { value: "", label: "全部状态" },
  { value: "success", label: "成功（< 400）" },
  { value: "error", label: "失败（>= 400）" },
  { value: "2xx", label: "2xx 成功" },
  { value: "4xx", label: "4xx 客户端错误" },
  { value: "5xx", label: "5xx 服务端错误" },
  { value: "200", label: "200 OK" },
  { value: "400", label: "400 Bad Request" },
  { value: "401", label: "401 Unauthorized" },
  { value: "404", label: "404 Not Found" },
  { value: "429", label: "429 Rate Limited" },
  { value: "499", label: "499 Client Closed" },
  { value: "500", label: "500 Internal Error" },
  { value: "503", label: "503 Unavailable" },
];

function pad(value) {
  return String(value).padStart(2, "0");
}

function toLocalInput(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function toEpoch(value, endOfMinute = false) {
  if (!value) return null;
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  return endOfMinute ? time + 59_999 : time;
}

function initialFilters() {
  const to = Date.now();
  return {
    from: toLocalInput(to - 24 * HOUR),
    to: toLocalInput(to),
    status: "",
    model: "",
    limit: "100",
  };
}

function statusTone(status) {
  if (status < 300) return "ok";
  if (status < 500) return "warn";
  return "danger";
}

function rangeSummary(filters) {
  if (!filters.from && !filters.to) return "全部时间";
  const left = filters.from ? filters.from.replace("T", " ") : "不限";
  const right = filters.to ? filters.to.replace("T", " ") : "不限";
  return `${left} 至 ${right}`;
}

function buildPageItems(current, total) {
  if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1);
  const visible = new Set([1, total, current, current - 1, current + 1]);
  if (current <= 3) [2, 3, 4].forEach((page) => visible.add(page));
  if (current >= total - 2) [total - 3, total - 2, total - 1].forEach((page) => visible.add(page));
  const pages = [...visible].filter((page) => page >= 1 && page <= total).sort((a, b) => a - b);
  const items = [];
  pages.forEach((pageNumber, index) => {
    if (index > 0 && pageNumber - pages[index - 1] > 1) items.push(`gap-${pageNumber}`);
    items.push(pageNumber);
  });
  return items;
}

export default function Requests() {
  const { push } = useToast();
  const [form, setForm] = useState(initialFilters);
  const [applied, setApplied] = useState(initialFilters);
  const [items, setItems] = useState([]);
  const [models, setModels] = useState([]);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [clearOpen, setClearOpen] = useState(false);
  const [clearing, setClearing] = useState(false);

  const load = useCallback(
    async (filters, targetPage = 1) => {
      setLoading(true);
      setError("");
      try {
        const params = new URLSearchParams();
        params.set("limit", filters.limit || "100");
        params.set("page", String(targetPage));
        const from = toEpoch(filters.from);
        const to = toEpoch(filters.to, true);
        if (from) params.set("from", String(from));
        if (to) params.set("to", String(to));
        if (filters.status) params.set("status", filters.status);
        if (filters.model.trim()) params.set("model", filters.model.trim());
        const data = await api(`/requests?${params.toString()}`);
        const nextTotalPages = Math.max(1, Number(data.total_pages) || 1);
        if (targetPage > nextTotalPages) {
          setPage(nextTotalPages);
          return;
        }
        setItems(data.items || []);
        setTotal(Number(data.total) || 0);
        setTotalPages(nextTotalPages);
        setPage(Number(data.page) || targetPage);
      } catch (requestError) {
        setError(requestError.message);
        push(requestError.message, "error");
      } finally {
        setLoading(false);
      }
    },
    [push],
  );

  useEffect(() => {
    load(applied, page);
  }, [applied, page, load]);

  useEffect(() => {
    api("/models")
      .then((data) => setModels(data.items || []))
      .catch(() => {});
  }, []);

  const apply = (next = form) => {
    const from = toEpoch(next.from);
    const to = toEpoch(next.to);
    if (from && to && from > to) {
      push("开始时间不能晚于结束时间", "error");
      return;
    }
    setApplied({ ...next });
    setPage(1);
  };

  const applyPreset = (preset) => {
    const to = Date.now();
    const next = {
      ...form,
      from: toLocalInput(to - preset.ms),
      to: toLocalInput(to),
    };
    setForm(next);
    setApplied(next);
    setPage(1);
  };

  const clearRange = () => {
    const next = { ...form, from: "", to: "" };
    setForm(next);
    setApplied(next);
    setPage(1);
  };

  const reset = () => {
    const next = { from: "", to: "", status: "", model: "", limit: "100" };
    setForm(next);
    setApplied(next);
    setPage(1);
  };

  const confirmClear = async () => {
    setClearing(true);
    const wasFirstPage = page === 1;
    try {
      const result = await api("/requests", { method: "DELETE" });
      setClearOpen(false);
      setItems([]);
      setTotal(0);
      setTotalPages(1);
      setPage(1);
      push(`已清除 ${formatNumber(result.removed || 0)} 条调用记录`, "success");
      if (wasFirstPage) await load(applied, 1);
    } catch (clearError) {
      push(clearError.message, "error");
    } finally {
      setClearing(false);
    }
  };

  const pageItems = buildPageItems(page, totalPages);

  return (
    <>
      <PageHeader
        title="调用记录"
        description="按时间范围、HTTP 状态和模型调用名筛选推理请求；数据来自 SQLite requests 表。"
        actions={
          <div className="row">
            <button type="button" className="btn btn-danger" onClick={() => setClearOpen(true)} disabled={clearing}>
              {clearing ? <Spinner size={15} /> : <Icon name="trash" size={15} />}
              清除全部
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => load(applied, page)} disabled={loading}>
              {loading ? <Spinner size={15} /> : <Icon name="refresh" size={15} />}
              刷新
            </button>
          </div>
        }
      />

      <section className="card filter-card">
        <div className="filter-grid">
          <label className="field">
            <span className="label">开始时间</span>
            <input
              className="input"
              type="datetime-local"
              value={form.from}
              onChange={(event) => setForm((current) => ({ ...current, from: event.target.value }))}
            />
          </label>
          <label className="field">
            <span className="label">结束时间</span>
            <input
              className="input"
              type="datetime-local"
              value={form.to}
              onChange={(event) => setForm((current) => ({ ...current, to: event.target.value }))}
            />
          </label>
          <label className="field">
            <span className="label">状态</span>
            <select
              className="input"
              value={form.status}
              onChange={(event) => setForm((current) => ({ ...current, status: event.target.value }))}
            >
              {STATUS_OPTIONS.map((option) => (
                <option key={option.value || "all"} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="label">模型调用名</span>
            <input
              className="input"
              list="request-model-options"
              value={form.model}
              placeholder="例如 test-fast"
              onChange={(event) => setForm((current) => ({ ...current, model: event.target.value }))}
            />
            <datalist id="request-model-options">
              {models.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.display_name}
                </option>
              ))}
            </datalist>
          </label>
          <label className="field">
            <span className="label">每页条数</span>
            <select
              className="input"
              value={form.limit}
              onChange={(event) => setForm((current) => ({ ...current, limit: event.target.value }))}
            >
              <option value="50">50 条</option>
              <option value="100">100 条</option>
              <option value="200">200 条</option>
              <option value="500">500 条</option>
            </select>
          </label>
        </div>

        <div className="filter-presets" aria-label="快捷时间范围">
          {PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => applyPreset(preset)}
            >
              {preset.label}
            </button>
          ))}
          <button type="button" className="btn btn-ghost btn-sm" onClick={clearRange}>
            全部时间
          </button>
        </div>

        <div className="filter-actions">
          <span className="hint">
            当前范围：{rangeSummary({ from: applied.from, to: applied.to })}
          </span>
          <button type="button" className="btn btn-ghost" onClick={reset}>
            重置
          </button>
          <button type="button" className="btn btn-primary" onClick={() => apply()} disabled={loading}>
            {loading ? <Spinner size={15} /> : <Icon name="search" size={15} />}
            查询
          </button>
        </div>
      </section>

      {error ? (
        <div className="alert alert-error">
          <Icon name="alert" size={16} />
          <span>{error}</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => load(applied, page)}>
            重试
          </button>
        </div>
      ) : null}

      <section className="card">
        <div className="card-head">
          <div>
            <h2>请求明细</h2>
            <p>按时间倒序，每页最多 500 条；可用上方条件缩小范围。</p>
          </div>
          <Badge tone="default">{formatNumber(total)} 条</Badge>
        </div>

        {loading ? (
          <div className="loading-block">
            <Spinner />
            正在读取请求记录…
          </div>
        ) : items.length ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>时间</th>
                  <th>模型调用名</th>
                  <th>状态</th>
                  <th>端点</th>
                  <th>Key</th>
                  <th className="num">输入</th>
                  <th className="num">输出</th>
                  <th className="num">总计</th>
                  <th>缓存</th>
                  <th className="num">TTFT</th>
                  <th className="num">耗时</th>
                  <th className="num">TPS</th>
                  <th>错误</th>
                </tr>
              </thead>
              <tbody>
                {items.map((request) => (
                  <tr key={request.id}>
                    <td className="muted nowrap" title={formatDateTime(request.created_at)}>
                      {formatDateTime(request.created_at)}
                    </td>
                    <td className="mono">{request.model_id}</td>
                    <td>
                      <Badge tone={statusTone(request.status)}>{request.status}</Badge>
                    </td>
                    <td className="mono nowrap">
                      {request.endpoint}
                      {request.stream ? <span className="muted"> · SSE</span> : null}
                    </td>
                    <td className="muted">{request.api_key_name || "—"}</td>
                    <td className="num">{formatNumber(request.prompt_tokens)}</td>
                    <td className="num">{formatNumber(request.completion_tokens)}</td>
                    <td className="num">{formatNumber(request.total_tokens)}</td>
                    <td>{request.cached ? <Badge tone="accent">HIT</Badge> : <span className="muted">MISS</span>}</td>
                    <td className="num">{formatMs(request.ttft_ms)}</td>
                    <td className="num">{formatMs(request.duration_ms)}</td>
                    <td className="num">{formatTps(request.tps)}</td>
                    <td className="mono muted" title={request.error || ""}>
                      {request.error || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            icon="terminal"
            title="没有匹配的调用记录"
            description="放宽时间范围或清空状态/模型条件后再查询。"
          />
        )}

        {!loading ? (
          <div className="pagination">
            <span className="pagination-summary">
              共 {formatNumber(total)} 条 · 第 {page} / {totalPages} 页
            </span>
            <div className="pagination-controls">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setPage(page - 1)}
                disabled={page <= 1}
              >
                上一页
              </button>
              {pageItems.map((item) =>
                typeof item === "number" ? (
                  <button
                    key={item}
                    type="button"
                    className={`btn btn-ghost btn-sm pagination-page ${item === page ? "active" : ""}`}
                    onClick={() => setPage(item)}
                    aria-current={item === page ? "page" : undefined}
                  >
                    {item}
                  </button>
                ) : (
                  <span key={item} className="pagination-ellipsis">
                    …
                  </span>
                ),
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setPage(page + 1)}
                disabled={page >= totalPages}
              >
                下一页
              </button>
            </div>
          </div>
        ) : null}
      </section>

      <Modal
        open={clearOpen}
        onClose={() => !clearing && setClearOpen(false)}
        title="清除全部调用记录"
        width={460}
        footer={
          <>
            <button type="button" className="btn btn-ghost" onClick={() => setClearOpen(false)} disabled={clearing}>
              取消
            </button>
            <button type="button" className="btn btn-danger" onClick={confirmClear} disabled={clearing}>
              {clearing ? <Spinner size={15} /> : <Icon name="trash" size={15} />}
              确认清除
            </button>
          </>
        }
      >
        <div className="alert alert-warn">
          <Icon name="alert" size={16} />
          <span>此操作会删除 SQLite requests 表内的全部调用记录，删除后无法恢复。</span>
        </div>
        <p className="modal-text">
          当前筛选条件不会限制删除范围；模型、API Key 和 Redis 配置不受影响。
          清除后概览和调用记录会归零，之后的新请求仍会正常记录。
        </p>
      </Modal>
    </>
  );
}
