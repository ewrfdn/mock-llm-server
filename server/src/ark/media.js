import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { access, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import Busboy from "busboy";
import { Router } from "express";
import { config } from "../config.js";
import { prepare } from "../db/index.js";
import { AppError, badRequest, forbidden, notFound } from "../lib/errors.js";
import { newId } from "../lib/ids.js";
import { logger } from "../logger.js";
import { fetchRemoteMedia, mediaSourceUrl } from "./remote-media.js";
import {
  claimAssetIngest,
  completeAssetIngest,
  createMediaFile,
  dropUnusedDownloadedMedia,
  failAssetIngest,
  getAsset,
  getMediaFile,
  getVideoTask,
  requeueAssetIngest,
  VIDEO_LINK_TTL_MS,
} from "./store.js";

export const ARK_MEDIA_PATH = "/api/v1/ark/media";
const MEDIA_ROOT = path.join(config.dataDir, "media");
const MAX_FILE_BYTES = 200 * 1024 * 1024;
const MAX_UPLOAD_BYTES = MAX_FILE_BYTES + 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const INGEST_LEASE_MS = 60_000;
const MEDIA_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const MEDIA_KINDS = new Set(["files", "assets", "video-tasks"]);

const MEDIA_TYPES = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
  mov: "video/quicktime",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  m4a: "audio/mp4",
};
const SAFE_MEDIA_TYPES = new Set(Object.values(MEDIA_TYPES));
const DECODERS = new Map([
  ["br", createBrotliDecompress],
  ["deflate", createInflate],
  ["gzip", createGunzip],
  ["x-gzip", createGunzip],
]);

let mediaSigningKey;

function signingKey() {
  if (mediaSigningKey) return mediaSigningKey;
  const keyName = "ark_media_signing_key";
  const get = prepare("SELECT value FROM app_meta WHERE key = ?");
  let row = get.get(keyName);
  if (!row) {
    prepare("INSERT OR IGNORE INTO app_meta (key, value) VALUES (?, ?)").run(
      keyName, randomBytes(32).toString("hex"),
    );
    row = get.get(keyName);
  }
  mediaSigningKey = Buffer.from(row.value, "hex");
  return mediaSigningKey;
}

function signatureFor(kind, id, expiresAt) {
  return createHmac("sha256", signingKey())
    .update(`${kind}/${id}\n${expiresAt}`)
    .digest("hex");
}

function hasValidSignature(kind, id, expires, sig) {
  if (!MEDIA_KINDS.has(kind) || !MEDIA_ID.test(id) ||
    typeof expires !== "string" || !/^\d{1,16}$/.test(expires) ||
    typeof sig !== "string" || !/^[0-9a-f]{64}$/.test(sig)) return false;

  const expiresAt = Number(expires);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) return false;
  return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(signatureFor(kind, id, expiresAt), "hex"));
}

function publicOrigin(req) {
  if (process.env.PUBLIC_BASE_URL?.trim()) return config.publicBaseUrl;
  const host = req.get("host");
  if (!host) return config.publicBaseUrl;
  try {
    const protocol = req.protocol === "https" ? "https" : "http";
    return new URL(`${protocol}://${host}`).origin;
  } catch {
    return config.publicBaseUrl;
  }
}

export function signedMediaUrl(req, kind, id, expiresAt) {
  const query = new URLSearchParams({
    expires: String(expiresAt),
    sig: signatureFor(kind, id, expiresAt),
  });
  return `${publicOrigin(req)}${ARK_MEDIA_PATH}/${kind}/${id}?${query}`;
}

function mediaForResource(kind, id) {
  if (kind === "files") return getMediaFile(id);
  if (kind === "assets") {
    const asset = getAsset(id);
    return asset?.status === "Active" && asset.file_id ? getMediaFile(asset.file_id) : null;
  }
  const task = getVideoTask(id);
  return task?.status === "succeeded" &&
    Date.now() < task.completed_at + VIDEO_LINK_TTL_MS &&
    task.result_file_id ? getMediaFile(task.result_file_id) : null;
}

function mediaPath(storageKey) {
  if (!MEDIA_ID.test(storageKey)) throw new Error("无效的托管文件路径");
  return path.join(MEDIA_ROOT, storageKey);
}

export async function removeStoredMedia(file) {
  if (file) await rm(mediaPath(file.storage_key), { force: true });
}

function safeName(value) {
  const name = String(value || "")
    .split(/[\\/]/u).pop()
    .replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  return name.slice(0, 255).toWellFormed() || "media";
}

function knownMediaType(contentType, filename) {
  const value = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (SAFE_MEDIA_TYPES.has(value)) return value;
  const extension = path.extname(filename).slice(1).toLowerCase();
  return Object.hasOwn(MEDIA_TYPES, extension) ? MEDIA_TYPES[extension] : "application/octet-stream";
}

function tooLarge(maxSize) {
  return new AppError(413, "payload_too_large", `素材文件大小超过 ${Math.ceil(maxSize / 1024 / 1024)} MB`);
}

async function writeMedia(source, { originalName, mimeType, origin, maxSize, signal, decoder }) {
  const id = newId("media");
  const finalPath = mediaPath(id);
  const tempPath = path.join(MEDIA_ROOT, `.${id}.partial`);
  const sha256 = createHash("sha256");
  let sizeBytes = 0;
  source.once("error", () => {});

  try {
    await mkdir(MEDIA_ROOT, { recursive: true });
    const measure = new Transform({
      transform(chunk, _encoding, done) {
        sizeBytes += chunk.length;
        if (sizeBytes > maxSize) return done(tooLarge(maxSize));
        sha256.update(chunk);
        done(null, chunk);
      },
    });
    const streams = [source, ...(decoder ? [decoder()] : []), measure, createWriteStream(tempPath, { flags: "wx" })];
    await pipeline(streams, { signal });
    if (!sizeBytes) throw badRequest("素材文件为空");
    await rename(tempPath, finalPath);
    return { id, storageKey: id, originalName, mimeType, sizeBytes, sha256: sha256.digest("hex"), origin };
  } catch (error) {
    source.destroy();
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function commitMedia(record) {
  try {
    return createMediaFile(record);
  } catch (error) {
    await removeStoredMedia({ storage_key: record.storageKey }).catch(() => {});
    throw error;
  }
}

export async function receiveMediaUpload(req) {
  if (Number(req.get("content-length")) > MAX_UPLOAD_BYTES) throw tooLarge(MAX_FILE_BYTES);
  let parser;
  try {
    parser = Busboy({
      headers: req.headers,
      defParamCharset: "utf8",
      limits: { files: 1, fields: 0, parts: 2, fileSize: MAX_FILE_BYTES + 1 },
    });
  } catch {
    throw badRequest("请用 multipart/form-data 上传 file");
  }

  const abort = new AbortController();
  let write;
  let parseError;
  const parsed = new Promise((resolve, reject) => {
    const onAborted = () => parser.destroy(badRequest("文件上传已中断"));
    req.once("aborted", onAborted);
    req.once("error", onAborted);
    parser.once("error", reject);
    parser.once("close", () => {
      req.off("aborted", onAborted);
      req.off("error", onAborted);
      resolve();
    });
    for (const event of ["filesLimit", "fieldsLimit", "partsLimit"]) {
      parser.on(event, () => { parseError = badRequest("每次上传只接受一个 file 文件"); });
    }
    parser.on("file", (field, source, info) => {
      if (field !== "file") {
        source.on("error", () => {});
        source.resume();
        parseError = badRequest("文件字段必须为 file");
        return;
      }
      const originalName = safeName(info.filename);
      write = writeMedia(source, {
        originalName,
        mimeType: knownMediaType(info.mimeType, originalName),
        origin: "upload",
        maxSize: MAX_FILE_BYTES,
        signal: abort.signal,
      }).then((result) => ({ result }), (error) => {
        parser.destroy(error);
        return { error };
      });
    });
    req.pipe(parser);
  }).catch((error) => {
    abort.abort();
    req.unpipe(parser);
    if (!req.destroyed) req.resume();
    parseError = error instanceof AppError ? error : badRequest("multipart 文件上传格式无效");
  });

  await parsed;
  const completed = write ? await write : {};
  if (parseError) {
    if (completed.result) await removeStoredMedia({ storage_key: completed.result.storageKey });
    throw parseError;
  }
  if (completed.error) throw completed.error;
  if (!completed.result) throw badRequest("缺少 file");
  return commitMedia(completed.result);
}

export const arkMediaRouter = Router();
arkMediaRouter.get("/:kind/:id", (req, res, next) => {
  const { kind, id } = req.params;
  res.set("Cache-Control", "private, no-store");
  res.set("X-Content-Type-Options", "nosniff");
  if (!hasValidSignature(kind, id, req.query.expires, req.query.sig)) {
    next(forbidden("素材链接无效或已过期", "invalid_media_signature"));
    return;
  }
  const file = mediaForResource(kind, id);
  if (!file) {
    next(notFound("托管文件不存在"));
    return;
  }
  const type = knownMediaType(file.mime_type, file.original_name);
  if (type === "application/octet-stream") res.attachment(file.original_name);
  res.set("Content-Type", type);
  res.sendFile(mediaPath(file.storage_key), { cacheControl: false, lastModified: false }, (error) => {
    if (error) next(error);
  });
});

function hostedFile(url) {
  if (!url.pathname.startsWith(`${ARK_MEDIA_PATH}/`)) return null;
  const [kind, id, extra] = url.pathname.slice(ARK_MEDIA_PATH.length + 1).split("/");
  if (extra !== undefined || !hasValidSignature(kind, id, url.searchParams.get("expires"), url.searchParams.get("sig"))) {
    return null;
  }
  const file = mediaForResource(kind, id);
  if (!file) throw new Error("托管文件不存在");
  return file;
}

function maxAssetSize(assetType) {
  if (assetType === "Image") return 30 * 1024 * 1024;
  if (assetType === "Audio") return 15 * 1024 * 1024;
  return MAX_FILE_BYTES;
}

async function downloadFile(url, maxSize, signal) {
  const { response, url: finalUrl } = await fetchRemoteMedia(url, signal);
  if (Number(response.headers["content-length"]) > maxSize) {
    response.destroy();
    throw tooLarge(maxSize);
  }
  const encoding = String(response.headers["content-encoding"] || "identity").trim().toLowerCase();
  const decoder = DECODERS.get(encoding);
  if (encoding !== "identity" && !decoder) {
    response.destroy();
    throw new Error("素材地址使用了无法读取的 Content-Encoding");
  }
  const filename = finalUrl.pathname.split("/").pop();
  let originalName = safeName(filename);
  try {
    originalName = safeName(decodeURIComponent(filename));
  } catch {
    // 某些地址保留非标准转义字符，直接保存原始文件名。
  }
  return commitMedia(await writeMedia(response, {
    originalName,
    mimeType: knownMediaType(response.headers["content-type"], originalName),
    origin: "download",
    maxSize,
    signal,
    decoder,
  }));
}

const workerToken = newId("ark_ingest");
let workerTimer;
let workerShutdown;
let workerRun;

async function handleAssetIngest(asset, shutdown) {
  let downloaded;
  try {
    const url = mediaSourceUrl(asset.source_url);
    const signal = AbortSignal.any([shutdown, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
    const maxSize = maxAssetSize(asset.asset_type);
    let file = hostedFile(url);
    if (file) {
      if (file.size_bytes > maxSize) throw tooLarge(maxSize);
      await access(mediaPath(file.storage_key));
    } else {
      downloaded = file = await downloadFile(url, maxSize, signal);
    }
    if (completeAssetIngest(asset.id, workerToken, file.id, file.sha256)) return;
  } catch (error) {
    if (shutdown.aborted) requeueAssetIngest(asset.id, workerToken);
    else {
      const tooBig = error instanceof AppError && error.status === 413;
      failAssetIngest(asset.id, workerToken,
        tooBig ? "FileSizeTooLarge" : "DownloadFailed",
        tooBig ? error.message : "Unable to download the asset URL.");
    }
  }
  if (downloaded) await removeStoredMedia(dropUnusedDownloadedMedia(downloaded.id));
}

async function runIngest(signal) {
  while (!signal.aborted) {
    const asset = claimAssetIngest(workerToken, INGEST_LEASE_MS);
    if (!asset) return;
    await handleAssetIngest(asset, signal);
  }
}

export function wakeArkIngest() {
  if (!workerShutdown || workerRun) return;
  workerRun = runIngest(workerShutdown.signal)
    .catch((error) => logger.error("素材后台处理失败", error))
    .finally(() => { workerRun = undefined; });
}

export function startArkIngest() {
  if (workerTimer) return;
  workerShutdown = new AbortController();
  workerTimer = setInterval(wakeArkIngest, 1_000);
  workerTimer.unref();
  wakeArkIngest();
}

export async function stopArkIngest() {
  clearInterval(workerTimer);
  workerTimer = undefined;
  workerShutdown?.abort();
  workerShutdown = undefined;
  await workerRun;
}
