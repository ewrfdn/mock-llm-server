import { randomBytes, randomInt } from "node:crypto";
import { prepare, transaction } from "../db/index.js";
import { badRequest, notFound } from "../lib/errors.js";
import { newId } from "../lib/ids.js";

export const RESOLUTIONS = ["480p", "720p", "1080p", "4k"];
export const ASSET_LINK_TTL_MS = 12 * 60 * 60 * 1000;
export const VIDEO_LINK_TTL_MS = 24 * 60 * 60 * 1000;

const statusQuery = `
  SELECT a.*, g.project_name, g.group_type,
    CASE
      WHEN a.ingest_status = 'failed' THEN 'Failed'
      WHEN a.ingest_status <> 'ready' OR a.review_ready_at > ? THEN 'Processing'
      WHEN a.review_outcome = 'rejected' THEN 'Failed'
      ELSE 'Active'
    END AS status
  FROM ark_assets a JOIN ark_asset_groups g ON g.id = a.group_id
  WHERE a.deleted_at IS NULL
`;
const claimableAsset = `
  SELECT id FROM ark_assets WHERE deleted_at IS NULL
    AND (ingest_status = 'pending' OR (ingest_status = 'downloading' AND lease_until <= ?))
  ORDER BY created_at, id LIMIT 1
`;

function arkId(prefix, now) {
  const timestamp = new Date(now).toISOString().slice(0, 19).replace(/\D/g, "");
  const suffix = randomInt(36 ** 5).toString(36).padStart(5, "0");
  return `${prefix}-${timestamp}-${suffix}`;
}

export function issueAccessKey(name) {
  const key = {
    access_key_id: `AKLT${randomBytes(20).toString("hex").toUpperCase()}`,
    secret_access_key: randomBytes(40).toString("base64"),
    name,
    created_at: Date.now(),
  };
  prepare(`
    INSERT INTO ark_access_keys (access_key_id, secret_access_key, name, created_at)
    VALUES (?, ?, ?, ?)
  `).run(key.access_key_id, key.secret_access_key, key.name, key.created_at);
  return key;
}

export function listAccessKeys() {
  return prepare(`
    SELECT access_key_id, name, created_at FROM ark_access_keys ORDER BY created_at DESC, access_key_id DESC
  `).all();
}

export function getAccessKey(accessKeyId) {
  return prepare(`
    SELECT access_key_id, secret_access_key, name, created_at FROM ark_access_keys WHERE access_key_id = ?
  `).get(accessKeyId);
}

export function getAccessSecret(accessKeyId) {
  return prepare("SELECT secret_access_key FROM ark_access_keys WHERE access_key_id = ?")
    .get(accessKeyId)?.secret_access_key;
}

export function getSettings() {
  return prepare("SELECT review_delay_min_ms, review_delay_max_ms FROM ark_settings WHERE id = 1").get();
}

export function updateSettings(minimum, maximum) {
  return prepare(`
    UPDATE ark_settings SET review_delay_min_ms = ?, review_delay_max_ms = ? WHERE id = 1
    RETURNING review_delay_min_ms, review_delay_max_ms
  `).get(minimum, maximum);
}

export function createGroup({ name, description = "", projectName = "default" }) {
  const now = Date.now();
  return prepare(`
    INSERT INTO ark_asset_groups (id, project_name, group_type, name, description, created_at, updated_at)
    VALUES (?, ?, 'AIGC', ?, ?, ?, ?) RETURNING *
  `).get(arkId("group", now), projectName, name, description, now, now);
}

export function listGroups({ projectName = "default" } = {}) {
  return prepare("SELECT * FROM ark_asset_groups WHERE project_name = ?").all(projectName);
}

export function listGroupsForAdmin() {
  return prepare(`
    SELECT g.*, COUNT(a.id) AS asset_count
    FROM ark_asset_groups g
    LEFT JOIN ark_assets a ON a.group_id = g.id AND a.deleted_at IS NULL
    GROUP BY g.id
    ORDER BY g.created_at DESC, g.id DESC
  `).all();
}

export function createAsset({ groupId, projectName = "default", name = "", assetType, sourceUrl }) {
  return transaction(() => {
    const group = prepare("SELECT id FROM ark_asset_groups WHERE id = ? AND project_name = ?")
      .get(groupId, projectName);
    if (!group) throw notFound("The asset group does not exist in the specified project.", "InvalidAssetGroup.NotFound");

    const { review_delay_min_ms: minimum, review_delay_max_ms: maximum } = getSettings();
    const delay = randomInt(minimum, maximum + 1);
    const now = Date.now();
    return prepare(`
      INSERT INTO ark_assets (id, group_id, name, asset_type, source_url, ingest_status,
        review_delay_ms, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?) RETURNING *
    `).get(arkId("asset", now), groupId, name, assetType, sourceUrl, delay, now, now);
  });
}

export function getAsset(id, projectName) {
  return prepare(`${statusQuery} AND a.id = ? AND (? IS NULL OR g.project_name = ?)`)
    .get(Date.now(), id, projectName ?? null, projectName ?? null);
}

export function listAssets({ projectName, groupId, status } = {}) {
  return prepare(`
    SELECT * FROM (
      ${statusQuery} AND (? IS NULL OR g.project_name = ?) AND (? IS NULL OR a.group_id = ?)
    ) WHERE (? IS NULL OR status = ?) ORDER BY created_at DESC, id DESC
  `).all(Date.now(), projectName ?? null, projectName ?? null, groupId ?? null, groupId ?? null,
    status ?? null, status ?? null);
}

export function deleteAsset(id) {
  return transaction(() => {
    const asset = getAsset(id);
    if (!asset) throw notFound("素材不存在", "asset_not_found");
    const now = Date.now();
    prepare(`
      UPDATE ark_assets SET deleted_at = ?, updated_at = ?, file_id = NULL, worker_token = NULL, lease_until = NULL
      WHERE id = ?
    `).run(now, now, id);
    return asset.file_id ? dropUnusedDownloadedMedia(asset.file_id) : undefined;
  });
}

export function claimAssetIngest(workerToken, leaseMs) {
  const now = Date.now();
  if (!prepare(claimableAsset).get(now)) return undefined;
  return prepare(`
    UPDATE ark_assets SET ingest_status = 'downloading', worker_token = ?, lease_until = ?
    WHERE id = (${claimableAsset}) RETURNING *
  `).get(workerToken, now + leaseMs, now);
}

export function completeAssetIngest(id, workerToken, fileId, sha256) {
  return transaction(() => {
    const fixture = prepare(`
      SELECT r.id, r.verdict FROM mock_review_fixtures r JOIN mock_media_files f ON f.id = r.file_id
      WHERE f.sha256 = ? AND r.enabled = 1
      ORDER BY (r.verdict = 'rejected') DESC, r.created_at, r.id LIMIT 1
    `).get(sha256);
    const rejected = fixture?.verdict === "rejected";
    const now = Date.now();
    const result = prepare(`
      UPDATE ark_assets SET ingest_status = 'ready', worker_token = NULL, lease_until = NULL,
        file_id = ?, review_outcome = ?, matched_fixture_id = ?, review_ready_at = ? + review_delay_ms,
        error_code = ?, error_message = ?, updated_at = ?
      WHERE id = ? AND worker_token = ? AND deleted_at IS NULL
    `).run(fileId, rejected ? "rejected" : "approved", fixture?.id ?? null, now,
      rejected ? "ContentRestricted" : null, rejected ? "The asset did not pass content moderation." : null,
      now, id, workerToken);
    return Boolean(result.changes);
  });
}

export function failAssetIngest(id, workerToken, code, message) {
  prepare(`
    UPDATE ark_assets SET ingest_status = 'failed', worker_token = NULL, lease_until = NULL,
      error_code = ?, error_message = ?, updated_at = ?
    WHERE id = ? AND worker_token = ? AND deleted_at IS NULL
  `).run(code, message, Date.now(), id, workerToken);
}

export function requeueAssetIngest(id, workerToken) {
  prepare(`
    UPDATE ark_assets SET ingest_status = 'pending', worker_token = NULL, lease_until = NULL
    WHERE id = ? AND worker_token = ? AND deleted_at IS NULL
  `).run(id, workerToken);
}

export function getMediaFile(id) {
  return prepare("SELECT * FROM mock_media_files WHERE id = ?").get(id);
}

export function listMediaFiles() {
  return prepare("SELECT * FROM mock_media_files ORDER BY created_at DESC, id DESC").all();
}

export function createMediaFile({ id, storageKey, originalName, mimeType, sizeBytes, sha256, origin = "upload" }) {
  return prepare(`
    INSERT INTO mock_media_files (id, storage_key, original_name, mime_type, size_bytes, sha256, origin, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
  `).get(id, storageKey, originalName, mimeType, sizeBytes, sha256, origin, Date.now());
}

export function dropUnusedDownloadedMedia(id) {
  return prepare(`
    DELETE FROM mock_media_files WHERE id = ? AND origin = 'download'
      AND NOT EXISTS (SELECT 1 FROM ark_assets WHERE file_id = mock_media_files.id)
      AND NOT EXISTS (SELECT 1 FROM mock_review_fixtures WHERE file_id = mock_media_files.id)
      AND NOT EXISTS (SELECT 1 FROM ark_video_outputs WHERE file_id = mock_media_files.id)
      AND NOT EXISTS (SELECT 1 FROM ark_video_tasks WHERE result_file_id = mock_media_files.id)
    RETURNING *
  `).get(id);
}

export function listReviewFixtures() {
  return prepare(`
    SELECT r.*, f.original_name, f.sha256, f.mime_type
    FROM mock_review_fixtures r JOIN mock_media_files f ON f.id = r.file_id
    ORDER BY r.created_at DESC, r.id DESC
  `).all();
}

export function createReviewFixture(fileId, verdict) {
  return transaction(() => {
    if (!getMediaFile(fileId)) throw notFound("托管文件不存在", "media_file_not_found");
    const now = Date.now();
    return prepare(`
      INSERT INTO mock_review_fixtures (id, file_id, verdict, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?) RETURNING *
    `).get(newId("fixture"), fileId, verdict, now, now);
  });
}

export function updateReviewFixture(id, { verdict, enabled }) {
  const row = prepare(`
    UPDATE mock_review_fixtures SET verdict = COALESCE(?, verdict), enabled = COALESCE(?, enabled), updated_at = ?
    WHERE id = ? RETURNING *
  `).get(verdict ?? null, enabled === undefined ? null : Number(enabled), Date.now(), id);
  if (!row) throw notFound("审核样本不存在", "review_fixture_not_found");
  return row;
}

export function listVideoOutputs() {
  const rows = prepare(`
    SELECT v.*, f.original_name, f.mime_type FROM ark_video_outputs v JOIN mock_media_files f ON f.id = v.file_id
  `).all();
  return RESOLUTIONS.map((resolution) => rows.find((row) => row.resolution === resolution) ?? { resolution, file_id: null });
}

export function setVideoOutput(resolution, fileId) {
  return transaction(() => {
    if (fileId === null) {
      prepare("DELETE FROM ark_video_outputs WHERE resolution = ?").run(resolution);
      return { resolution, file_id: null };
    }
    const file = getMediaFile(fileId);
    if (!file) throw notFound("托管文件不存在", "media_file_not_found");
    if (!file.mime_type.startsWith("video/")) throw badRequest("请选择已托管的视频文件", "invalid_video_file");
    return prepare(`
      INSERT INTO ark_video_outputs (resolution, file_id, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(resolution) DO UPDATE SET file_id = excluded.file_id, updated_at = excluded.updated_at
      RETURNING *
    `).get(resolution, fileId, Date.now());
  });
}

export function createVideoTask({ apiKeyId, model, resolution, request, assetReferences = [] }) {
  return transaction(() => {
    for (const reference of assetReferences) {
      const asset = getAsset(reference.id);
      if (!asset || asset.status !== "Active" || asset.asset_type !== reference.assetType) {
        throw badRequest(`Asset ${reference.id} is unavailable for the requested input type.`, "InvalidParameter");
      }
    }

    const outputs = prepare("SELECT resolution, file_id FROM ark_video_outputs").all();
    const output = outputs.find((row) => row.resolution === resolution) ??
      (outputs.length ? outputs[randomInt(outputs.length)] : null);
    const now = Date.now();
    const task = prepare(`
      INSERT INTO ark_video_tasks (id, api_key_id, model, resolution, selected_resolution, status, request_json,
        result_file_id, error_code, error_message, created_at, updated_at, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *
    `).get(arkId("cgt", now), apiKeyId, model, resolution, output?.resolution ?? null, output ? "succeeded" : "failed",
      JSON.stringify(request), output?.file_id ?? null, output ? null : "InternalServiceError",
      output ? null : "No mock video sample is configured.", now, now, now);

    for (const { id } of assetReferences) {
      prepare("UPDATE ark_assets SET last_inference_at = ? WHERE id = ?").run(now, id);
    }
    return task;
  });
}

export function getVideoTask(id, apiKeyId) {
  return prepare("SELECT * FROM ark_video_tasks WHERE id = ? AND (? IS NULL OR api_key_id = ?)")
    .get(id, apiKeyId ?? null, apiKeyId ?? null);
}
