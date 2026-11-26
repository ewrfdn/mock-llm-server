import { useEffect, useState } from "react";
import { api } from "../api.js";
import { Badge, CopyButton, EmptyState, Icon, Modal, PageHeader, Spinner, useToast } from "../components/ui.jsx";
import { formatDateTime, formatNumber } from "../lib/format.js";

const TABS = [
  ["assets", "业务素材"],
  ["review", "托管与审核"],
  ["video", "视频样片"],
  ["keys", "AK/SK"],
];
const RESOLUTIONS = ["480p", "720p", "1080p", "4k"];
const ASSET_STATUS = {
  Processing: { label: "审核中", tone: "warn" },
  Active: { label: "通过", tone: "ok" },
  Failed: { label: "失败", tone: "danger" },
};
const VERDICTS = { approved: "通过", rejected: "拒绝" };

function useArkData(path) {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setLoading(true);
    api("/ark" + path, { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch((failure) => {
        if (!controller.signal.aborted) setError(failure.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [path, revision]);

  return { data, setData, error, loading, refresh: () => setRevision((current) => current + 1) };
}

function useSave() {
  const { push } = useToast();
  const [saving, setSaving] = useState(false);

  async function save(operation, message) {
    setSaving(true);
    try {
      await operation();
      push(message, "success");
    } catch (error) {
      push(error.message, "error");
    } finally {
      setSaving(false);
    }
  }

  return [saving, save];
}

function Results({ request, empty, children }) {
  if (request.loading) {
    return <div className="loading-block"><Spinner /> 加载中…</div>;
  }
  if (request.error) {
    return (
      <div className="alert alert-error" role="alert">
        <Icon name="alert" size={16} />
        <span>{request.error}</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={request.refresh}>重试</button>
      </div>
    );
  }
  if (empty && !request.data?.items?.length) {
    return <EmptyState icon="layers" title={empty} />;
  }
  return children;
}

function Refresh({ request }) {
  return (
    <button type="button" className="btn btn-ghost btn-sm" disabled={request.loading} onClick={request.refresh}>
      <Icon name="refresh" size={15} /> 刷新
    </button>
  );
}

function FileLink({ url, label = "打开" }) {
  return url ? (
    <a className="btn btn-ghost btn-sm" href={url} target="_blank" rel="noreferrer">
      <Icon name="external" size={14} /> {label}
    </a>
  ) : null;
}

function PreviewableFileName({ name, file, onPreview }) {
  return (
    <div className="ark-media-name">
      <span>{name}</span>
      {file?.url && file.mime_type?.startsWith("image/") ? (
        <button className="icon-btn ark-media-preview-btn" type="button" title="预览图片"
          aria-label={`预览图片 ${name}`} onClick={() => onPreview(file)}>
          <Icon name="image" size={15} />
        </button>
      ) : null}
    </div>
  );
}

function ImagePreview({ file, onClose }) {
  const [failed, setFailed] = useState(false);

  return (
    <Modal open title={file.original_name} onClose={onClose} width={900}>
      {failed ? (
        <div className="alert alert-error" role="alert">无法加载图片。请刷新托管文件列表后重试。</div>
      ) : (
        <img className="ark-preview-image" src={file.url} alt={file.original_name}
          referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      )}
    </Modal>
  );
}

function FileSelect({ files, emptyLabel, ...props }) {
  return (
    <select className="input" {...props}>
      <option value="">{emptyLabel}</option>
      {files.map((file) => (
        <option key={file.id} value={file.id}>{file.original_name} · {file.id}</option>
      ))}
    </select>
  );
}

function UploadForm({ onUploaded, videoOnly = false }) {
  const [file, setFile] = useState(null);
  const [saving, save] = useSave();

  function submit(event) {
    event.preventDefault();
    if (!file) return;
    const form = event.currentTarget;
    const body = new FormData();
    body.append("file", file);
    void save(async () => {
      const uploaded = await api("/ark/media-files", { method: "POST", body });
      onUploaded(uploaded);
      form.reset();
      setFile(null);
    }, "文件已托管");
  }

  return (
    <form className="ark-form" onSubmit={submit}>
      <label className="field ark-form-wide">
        <span className="label">{videoOnly ? "选择视频文件" : "选择图片、视频或音频文件"}</span>
        <input
          className="input ark-file-input"
          type="file"
          accept={videoOnly ? "video/*,.mp4,.mov" : "image/*,video/*,audio/*"}
          disabled={saving}
          onChange={(event) => setFile(event.target.files[0] || null)}
        />
      </label>
      <button className="btn btn-primary" type="submit" disabled={!file || saving}>
        {saving ? <Spinner /> : <Icon name="plus" size={15} />} {saving ? "上传中" : "上传"}
      </button>
    </form>
  );
}

function HostedMedia({ media, onUploaded, onPreview }) {
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>托管文件</h2>
          <p>上传审核或视频样片用的文件。签名链接有效期为 12 小时。</p>
        </div>
        <Refresh request={media} />
      </div>
      <UploadForm onUploaded={onUploaded} />
      <div className="ark-results">
        <Results request={media} empty="还没有托管文件">
          <div className="table-wrap">
            <table>
              <thead><tr><th>文件</th><th>SHA-256</th><th>大小</th><th>签名链接</th></tr></thead>
              <tbody>
                {media.data?.items.map((file) => (
                  <tr key={file.id}>
                    <td>
                      <PreviewableFileName name={file.original_name} file={file} onPreview={onPreview} />
                      <code className="muted">{file.id}</code>
                    </td>
                    <td className="ark-break"><code>{file.sha256}</code></td>
                    <td className="nowrap">{formatNumber(file.size_bytes)} B</td>
                    <td>
                      {file.url ? (
                        <div className="row">
                          <FileLink url={file.url} />
                          <CopyButton text={file.url} label="复制链接" />
                        </div>
                      ) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Results>
      </div>
    </section>
  );
}

function ReviewDelay() {
  const settings = useArkData("/settings");
  const [saving, save] = useSave();
  const { push } = useToast();

  function submit(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const min = Math.round(Number(fields.get("min")) * 1000);
    const max = Math.round(Number(fields.get("max")) * 1000);
    if (min > max) {
      push("最短审核时长不能超过最长审核时长", "error");
      return;
    }
    void save(async () => {
      const result = await api("/ark/settings", {
        method: "PATCH",
        body: { review_delay_min_ms: min, review_delay_max_ms: max },
      });
      settings.setData(result);
    }, "审核时长已保存");
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>审核时长</h2>
          <p>每个新素材在这个范围内取一个模拟时长。</p>
        </div>
      </div>
      <Results request={settings}>
        {settings.data ? (
          <form className="ark-form" onSubmit={submit} key={JSON.stringify(settings.data)}>
            <label className="field">
              <span className="label">最短时长（秒）</span>
              <input className="input" name="min" type="number" required min="0" step="0.001"
                defaultValue={settings.data.review_delay_min_ms / 1000} />
            </label>
            <label className="field">
              <span className="label">最长时长（秒）</span>
              <input className="input" name="max" type="number" required min="0" step="0.001"
                defaultValue={settings.data.review_delay_max_ms / 1000} />
            </label>
            <button className="btn btn-primary" type="submit" disabled={saving}>保存时长</button>
          </form>
        ) : null}
      </Results>
    </section>
  );
}

function Review({ media, addFile }) {
  const fixtures = useArkData("/review-fixtures");
  const [fileId, setFileId] = useState("");
  const [verdict, setVerdict] = useState("rejected");
  const [preview, setPreview] = useState(null);
  const [saving, save] = useSave();
  const files = media.data?.items || [];
  const filesById = new Map(files.map((file) => [file.id, file]));

  function createFixture(event) {
    event.preventDefault();
    void save(async () => {
      await api("/ark/review-fixtures", { method: "POST", body: { file_id: fileId, verdict } });
      setFileId("");
      fixtures.refresh();
    }, "审核样本已添加");
  }

  function updateFixture(id, patch) {
    void save(async () => {
      await api("/ark/review-fixtures/" + encodeURIComponent(id), { method: "PATCH", body: patch });
      fixtures.refresh();
    }, "审核样本已更新");
  }

  return (
    <div className="ark-stack">
      <HostedMedia media={media} onPreview={setPreview} onUploaded={(file) => { addFile(file); setFileId(file.id); }} />
      <section className="card">
        <div className="card-head">
          <div>
            <h2>审核样本</h2>
            <p>按文件 SHA-256 匹配。命中启用的拒绝样本时拒绝，其余素材通过。</p>
          </div>
          <Refresh request={fixtures} />
        </div>
        <form className="ark-form" onSubmit={createFixture}>
          <label className="field ark-form-wide">
            <span className="label">托管文件</span>
            <FileSelect files={files} emptyLabel="选择托管文件" value={fileId}
              onChange={(event) => setFileId(event.target.value)} required />
          </label>
          <label className="field">
            <span className="label">审核结果</span>
            <select className="input" value={verdict} onChange={(event) => setVerdict(event.target.value)}>
              {Object.entries(VERDICTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <button className="btn btn-primary" type="submit" disabled={saving || !fileId}>添加样本</button>
        </form>
        <div className="ark-results">
          <Results request={fixtures} empty="还没有配置审核样本">
            <div className="table-wrap">
              <table>
                <thead><tr><th>样本文件</th><th>结果</th><th>状态</th><th className="right">操作</th></tr></thead>
                <tbody>
                  {fixtures.data?.items.map((fixture) => (
                    <tr key={fixture.id}>
                      <td>
                        <PreviewableFileName
                          name={fixture.original_name || filesById.get(fixture.file_id)?.original_name || fixture.file_id}
                          file={filesById.get(fixture.file_id)} onPreview={setPreview} />
                        <code className="muted">{fixture.id}</code>
                      </td>
                      <td>
                        <select className="input ark-short-input" aria-label="样本审核结果" disabled={saving}
                          value={fixture.verdict}
                          onChange={(event) => updateFixture(fixture.id, { verdict: event.target.value })}>
                          {Object.entries(VERDICTS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                        </select>
                      </td>
                      <td><Badge tone={fixture.enabled ? "ok" : "default"}>{fixture.enabled ? "启用" : "停用"}</Badge></td>
                      <td className="right">
                        <button className="btn btn-ghost btn-sm" type="button" disabled={saving}
                          onClick={() => updateFixture(fixture.id, { enabled: !fixture.enabled })}>
                          {fixture.enabled ? "停用" : "启用"}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Results>
        </div>
      </section>
      <ReviewDelay />
      {preview ? <ImagePreview key={preview.url} file={preview} onClose={() => setPreview(null)} /> : null}
    </div>
  );
}

function AssetGroupTable({ groups, onSelect }) {
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr><th>素材组</th><th>项目</th><th>类型</th><th>素材数</th><th>更新时间</th><th className="right">操作</th></tr>
        </thead>
        <tbody>
          {groups.map((group) => (
            <tr key={group.id}>
              <td className="ark-break">
                <div>{group.name}</div>
                <code className="muted">{group.id}</code>
              </td>
              <td>{group.project_name}</td>
              <td><Badge>{group.group_type}</Badge></td>
              <td>{formatNumber(group.asset_count)}</td>
              <td className="nowrap">{formatDateTime(group.updated_at)}</td>
              <td className="right">
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => onSelect(group.id)}>查看素材</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function AssetGroupDetails({ group, onBack }) {
  return (
    <div className="ark-group-details">
      <div className="card-head">
        <div>
          <div className="row">
            <h3>{group.name}</h3>
            <Badge tone="accent">{formatNumber(group.asset_count)} 个素材</Badge>
          </div>
          {group.description ? <p>{group.description}</p> : null}
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onBack}>返回素材组</button>
      </div>
      <dl className="ark-group-meta">
        <div><dt>组 ID</dt><dd><code>{group.id}</code></dd></div>
        <div><dt>项目</dt><dd>{group.project_name}</dd></div>
        <div><dt>类型</dt><dd>{group.group_type}</dd></div>
        <div><dt>创建时间</dt><dd>{formatDateTime(group.created_at)}</dd></div>
        <div><dt>更新时间</dt><dd>{formatDateTime(group.updated_at)}</dd></div>
      </dl>
    </div>
  );
}

function AssetTable({ assets, groupById, onPreview, onDelete }) {
  return (
    <div className="table-wrap">
      <table>
        <thead><tr><th>素材</th><th>素材组</th><th>状态</th><th>创建时间</th><th className="right">操作</th></tr></thead>
        <tbody>
          {assets.map((asset) => {
            const state = ASSET_STATUS[asset.status];
            const label = asset.name || asset.asset_type;
            const group = groupById.get(asset.group_id);
            const image = asset.asset_type === "Image" && {
              original_name: label,
              mime_type: "image/*",
              url: asset.url,
            };
            return (
              <tr key={asset.id}>
                <td>
                  <PreviewableFileName name={label} file={image} onPreview={onPreview} />
                  <code className="muted">{asset.id}</code>
                </td>
                <td>
                  {group ? <div>{group.name}</div> : null}
                  <code className="muted">{asset.group_id}</code>
                  <div className="muted">{asset.project_name}</div>
                </td>
                <td>
                  <Badge tone={state?.tone}>{state?.label || asset.status}</Badge>
                  {asset.review_delay_ms != null ? <div className="muted tiny">{asset.review_delay_ms / 1000} 秒</div> : null}
                  {asset.error_message ? <div className="text-danger tiny ark-break">{asset.error_message}</div> : null}
                </td>
                <td className="nowrap">{formatDateTime(asset.created_at)}</td>
                <td>
                  <div className="row-actions">
                    <FileLink url={asset.url} />
                    <button className="btn btn-danger btn-sm" type="button" onClick={() => onDelete(asset)}>
                      <Icon name="trash" size={14} /> 删除
                    </button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function BusinessAssets({ onDeleted }) {
  const [view, setView] = useState("asset");
  const [status, setStatus] = useState("");
  const [groupId, setGroupId] = useState("");
  const [deleting, setDeleting] = useState(null);
  const [preview, setPreview] = useState(null);
  const [saving, save] = useSave();
  const groups = useArkData("/asset-groups");
  const query = new URLSearchParams();
  if (status) query.set("status", status);
  if (groupId) query.set("group_id", groupId);
  const filters = query.toString();
  const assets = useArkData(filters ? "/assets?" + filters : "/assets");
  const groupItems = groups.data?.items || [];
  const groupById = new Map(groupItems.map((group) => [group.id, group]));
  const selectedGroup = groupById.get(groupId);
  const showGroupList = view === "group" && !groupId;

  function refresh() {
    groups.refresh();
    assets.refresh();
  }

  function deleteAsset() {
    void save(async () => {
      await api("/ark/assets/" + encodeURIComponent(deleting.id), { method: "DELETE" });
      setDeleting(null);
      refresh();
      onDeleted();
    }, "素材已删除");
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>业务素材</h2>
          <p>查看通过方舟兼容 API 提交的素材及审核状态。</p>
        </div>
        <Refresh request={{ loading: groups.loading || assets.loading, refresh }} />
      </div>
      <div className="tabs" role="group" aria-label="业务素材视图">
        <button className={view === "asset" ? "tab active" : "tab"} type="button" aria-pressed={view === "asset"}
          onClick={() => setView("asset")}>素材</button>
        <button className={view === "group" ? "tab active" : "tab"} type="button" aria-pressed={view === "group"}
          onClick={() => setView("group")}>素材组</button>
      </div>
      <div className="ark-form ark-results">
        <label className="field ark-form-wide">
          <span className="label">素材组</span>
          <select className="input" value={groupId} disabled={groups.loading} onChange={(event) => setGroupId(event.target.value)}>
            <option value="">全部素材组</option>
            {groupItems.map((group) => (
              <option key={group.id} value={group.id}>{group.name} · {group.project_name} · {group.id}</option>
            ))}
          </select>
        </label>
        {!showGroupList ? (
          <label className="field">
            <span className="label">审核状态</span>
            <select className="input" value={status} onChange={(event) => setStatus(event.target.value)}>
              <option value="">全部状态</option>
              {Object.entries(ASSET_STATUS).map(([value, state]) => <option key={value} value={value}>{state.label}</option>)}
            </select>
          </label>
        ) : null}
      </div>
      <div className="ark-results">
        {showGroupList ? (
          <Results request={groups} empty="还没有素材组">
            <AssetGroupTable groups={groupItems} onSelect={setGroupId} />
          </Results>
        ) : (
          <div className="ark-stack">
            {groups.error ? <Results request={groups} /> : null}
            {view === "group" && selectedGroup ? (
              <AssetGroupDetails group={selectedGroup} onBack={() => setGroupId("")} />
            ) : null}
            <Results request={assets} empty="当前没有符合条件的素材">
              <AssetTable assets={assets.data?.items || []} groupById={groupById} onPreview={setPreview} onDelete={setDeleting} />
            </Results>
          </div>
        )}
      </div>
      {preview ? <ImagePreview key={preview.url} file={preview} onClose={() => setPreview(null)} /> : null}
      <Modal open={Boolean(deleting)} title="删除素材" onClose={() => { if (!saving) setDeleting(null); }}
        footer={(
          <>
            <button className="btn btn-ghost" type="button" disabled={saving} onClick={() => setDeleting(null)}>取消</button>
            <button className="btn btn-danger" type="button" disabled={saving} onClick={deleteAsset}>
              {saving ? "删除中…" : "确认删除"}
            </button>
          </>
        )}>
        <p>删除后，方舟接口将无法再查询素材 <code>{deleting?.id}</code>。</p>
      </Modal>
    </section>
  );
}

function OutputRow({ resolution, currentFileId, files, onSaved }) {
  const [fileId, setFileId] = useState(currentFileId);
  const [saving, save] = useSave();

  function submit(event) {
    event.preventDefault();
    void save(async () => {
      await api("/ark/video-outputs/" + resolution, { method: "PUT", body: { file_id: fileId || null } });
      onSaved(resolution, fileId);
    }, fileId ? resolution + " 样片已保存" : resolution + " 样片已清除");
  }

  return (
    <form className="ark-output" onSubmit={submit}>
      <label className="field">
        <span className="label">{resolution}</span>
        <FileSelect files={files} emptyLabel="未配置样片" value={fileId}
          onChange={(event) => setFileId(event.target.value)} />
      </label>
      <FileLink label="预览" url={files.find((file) => file.id === currentFileId)?.url} />
      <button className="btn btn-primary btn-sm" type="submit" disabled={saving || fileId === currentFileId}>保存</button>
    </form>
  );
}

function VideoOutputs({ media, addFile }) {
  const outputs = useArkData("/video-outputs");
  const files = media.data?.items.filter((file) => file.mime_type.startsWith("video/")) || [];
  const request = {
    loading: outputs.loading || media.loading,
    error: outputs.error || media.error,
    refresh() {
      outputs.refresh();
      media.refresh();
    },
  };

  function saveOutput(resolution, fileId) {
    outputs.setData((current) => ({
      items: [...current.items.filter((output) => output.resolution !== resolution), { resolution, file_id: fileId }],
    }));
  }

  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>生成视频样片</h2>
          <p>上传视频后为每个分辨率选择样片。视频任务产物链接有效期为 24 小时。</p>
        </div>
        <Refresh request={request} />
      </div>
      <UploadForm videoOnly onUploaded={addFile} />
      <div className="ark-results">
        <Results request={request}>
          <div className="ark-stack">
            {RESOLUTIONS.map((resolution) => {
              const fileId = outputs.data?.items.find((output) => output.resolution === resolution)?.file_id || "";
              return (
                <OutputRow key={resolution + ":" + fileId} resolution={resolution}
                  currentFileId={fileId} files={files} onSaved={saveOutput} />
              );
            })}
          </div>
        </Results>
      </div>
    </section>
  );
}

function AccessKeyRow({ entry }) {
  const [secret, setSecret] = useState(null);
  const [loading, setLoading] = useState(false);
  const { push } = useToast();

  async function toggleSecret() {
    if (secret) {
      setSecret(null);
      return;
    }
    setLoading(true);
    try {
      const key = await api("/ark/access-keys/" + encodeURIComponent(entry.access_key_id));
      setSecret(key.secret_access_key);
    } catch (error) {
      push(error.message, "error");
    } finally {
      setLoading(false);
    }
  }

  return (
    <>
      <tr>
        <td>{entry.name}</td>
        <td>
          <div className="row">
            <code className="ark-break">{entry.access_key_id}</code>
            <CopyButton text={entry.access_key_id} label="复制 AK" />
          </div>
        </td>
        <td className="nowrap">{formatDateTime(entry.created_at)}</td>
        <td className="right">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={loading}
            aria-expanded={Boolean(secret)}
            onClick={toggleSecret}
          >
            {loading ? "读取中…" : secret ? "隐藏 SK" : "查看 SK"}
          </button>
        </td>
      </tr>
      {secret ? (
        <tr>
          <td colSpan={4}>
            <div className="endpoint-box">
              <div><span>Secret Access Key</span><code>{secret}</code></div>
              <CopyButton text={secret} label="复制 SK" />
            </div>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function AccessKeyHistory({ history }) {
  return (
    <section className="card">
      <div className="card-head">
        <h2>已签发凭证</h2>
        <Refresh request={history} />
      </div>
      <Results request={history} empty="还没有签发 AK/SK">
        <div className="table-wrap">
          <table>
            <thead>
              <tr><th>名称</th><th>Access Key ID</th><th>签发时间</th><th className="right">操作</th></tr>
            </thead>
            <tbody>
              {history.data?.items.map((entry) => <AccessKeyRow key={entry.access_key_id} entry={entry} />)}
            </tbody>
          </table>
        </div>
      </Results>
    </section>
  );
}

function Credentials() {
  const [credential, setCredential] = useState(null);
  const [saving, save] = useSave();
  const history = useArkData("/access-keys");

  function submit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name")).trim();
    if (!name) return;
    void save(async () => {
      setCredential(await api("/ark/access-keys", { method: "POST", body: { name } }));
      history.refresh();
      form.reset();
    }, "AK/SK 已签发");
  }

  return (
    <div className="ark-stack">
      <section className="card">
        <div className="card-head">
          <div>
            <h2>签发 Mock AK/SK</h2>
            <p>用于对素材组和素材请求进行火山引擎签名。</p>
          </div>
        </div>
        <form className="ark-form" onSubmit={submit}>
          <label className="field ark-form-wide">
            <span className="label">凭证名称</span>
            <input className="input" name="name" required placeholder="例如：集成测试" />
          </label>
          <button className="btn btn-primary" type="submit" disabled={saving}>
            <Icon name="key" size={15} /> {saving ? "签发中…" : "签发 AK/SK"}
          </button>
        </form>
        {credential ? (
          <div className="ark-results ark-stack">
            <div className="endpoint-box">
              <div><span>Access Key ID</span><code>{credential.access_key_id}</code></div>
              <CopyButton text={credential.access_key_id} label="复制 AK" />
            </div>
            <div className="endpoint-box">
              <div><span>Secret Access Key</span><code>{credential.secret_access_key}</code></div>
              <CopyButton text={credential.secret_access_key} label="复制 SK" />
            </div>
            <div>
              <button className="btn btn-ghost btn-sm" type="button" onClick={() => setCredential(null)}>关闭显示</button>
            </div>
          </div>
        ) : null}
      </section>
      <AccessKeyHistory history={history} />
    </div>
  );
}

export default function Ark() {
  const [tab, setTab] = useState("assets");
  const media = useArkData("/media-files");
  function addFile(file) {
    media.setData((current) => ({ items: [file, ...(current?.items || []).filter((item) => item.id !== file.id)] }));
  }

  return (
    <>
      <PageHeader title="方舟 Mock" description="管理素材审核、托管文件和视频生成样片。" />
      <div className="tabs ark-tabs" role="group" aria-label="方舟管理">
        {TABS.map(([value, label]) => (
          <button key={value} type="button" className={tab === value ? "tab active" : "tab"}
            aria-pressed={tab === value} onClick={() => setTab(value)}>
            {label}
          </button>
        ))}
      </div>
      {tab === "assets" ? <BusinessAssets onDeleted={media.refresh} /> : null}
      {tab === "review" ? <Review media={media} addFile={addFile} /> : null}
      {tab === "video" ? <VideoOutputs media={media} addFile={addFile} /> : null}
      {tab === "keys" ? <Credentials /> : null}
    </>
  );
}
