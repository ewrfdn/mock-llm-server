import express from "express";
import { z } from "zod";
import { receiveMediaUpload, removeStoredMedia, signedMediaUrl } from "../ark/media.js";
import {
  ASSET_LINK_TTL_MS,
  RESOLUTIONS,
  createReviewFixture,
  deleteAsset,
  getAccessKey,
  getAsset,
  getSettings,
  issueAccessKey,
  listAccessKeys,
  listAssets,
  listGroupsForAdmin,
  listMediaFiles,
  listReviewFixtures,
  listVideoOutputs,
  setVideoOutput,
  updateReviewFixture,
  updateSettings,
} from "../ark/store.js";
import { asyncHandler } from "../lib/async.js";
import { notFound } from "../lib/errors.js";
import { logger } from "../logger.js";
import { requireApiKey } from "../middleware/auth.js";

export const arkAdminRouter = express.Router();
arkAdminRouter.use(requireApiKey("admin"));
arkAdminRouter.use((req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

const idSchema = z.string().min(1).max(100);
const verdictSchema = z.enum(["approved", "rejected"]);
const delaySchema = z.number().int().min(0).max(2 ** 47 - 1);
const settingsSchema = z.object({
  review_delay_min_ms: delaySchema,
  review_delay_max_ms: delaySchema,
}).refine((settings) => settings.review_delay_min_ms <= settings.review_delay_max_ms, {
  path: ["review_delay_max_ms"],
  message: "最大审核时长需大于或等于最小时长",
});

function fileForAdmin(req, file) {
  return {
    id: file.id,
    original_name: file.original_name,
    mime_type: file.mime_type,
    size_bytes: file.size_bytes,
    sha256: file.sha256,
    created_at: file.created_at,
    url: signedMediaUrl(req, "files", file.id, Date.now() + ASSET_LINK_TTL_MS),
  };
}

function assetForAdmin(req, asset) {
  return {
    id: asset.id,
    group_id: asset.group_id,
    project_name: asset.project_name,
    name: asset.name,
    asset_type: asset.asset_type,
    status: asset.status,
    source_url: asset.source_url,
    review_delay_ms: asset.review_delay_ms,
    created_at: asset.created_at,
    updated_at: asset.updated_at,
    ...(asset.status === "Failed" && { error_code: asset.error_code, error_message: asset.error_message }),
    ...(asset.status === "Active" && { url: signedMediaUrl(req, "assets", asset.id, Date.now() + ASSET_LINK_TTL_MS) }),
  };
}

function fixtureForAdmin(fixture) {
  return { ...fixture, enabled: Boolean(fixture.enabled) };
}

arkAdminRouter.get("/settings", (req, res) => res.json(getSettings()));
arkAdminRouter.patch("/settings", (req, res) => {
  const settings = settingsSchema.parse(req.body);
  res.json(updateSettings(settings.review_delay_min_ms, settings.review_delay_max_ms));
});

arkAdminRouter.get("/access-keys", (req, res) => res.json({ items: listAccessKeys() }));

arkAdminRouter.post("/access-keys", (req, res) => {
  const { name } = z.object({ name: z.string().trim().min(1).max(100) }).parse(req.body);
  res.status(201).json(issueAccessKey(name));
});

arkAdminRouter.get("/access-keys/:id", (req, res) => {
  const accessKey = getAccessKey(req.params.id);
  if (!accessKey) throw notFound("AK/SK 不存在", "ark_access_key_not_found");
  res.json(accessKey);
});

arkAdminRouter.get("/media-files", (req, res) => {
  res.json({ items: listMediaFiles().map((file) => fileForAdmin(req, file)) });
});

arkAdminRouter.post("/media-files", asyncHandler(async (req, res) => {
  const file = await receiveMediaUpload(req);
  res.status(201).json(fileForAdmin(req, file));
}));

arkAdminRouter.get("/review-fixtures", (req, res) => {
  res.json({ items: listReviewFixtures().map(fixtureForAdmin) });
});

arkAdminRouter.post("/review-fixtures", (req, res) => {
  const { file_id: fileId, verdict } = z.object({ file_id: idSchema, verdict: verdictSchema }).parse(req.body);
  res.status(201).json(fixtureForAdmin(createReviewFixture(fileId, verdict)));
});

arkAdminRouter.patch("/review-fixtures/:id", (req, res) => {
  const patch = z.object({ verdict: verdictSchema.optional(), enabled: z.boolean().optional() }).parse(req.body);
  res.json(fixtureForAdmin(updateReviewFixture(req.params.id, patch)));
});

arkAdminRouter.get("/asset-groups", (req, res) => res.json({ items: listGroupsForAdmin() }));

arkAdminRouter.get("/assets", (req, res) => {
  const filters = z.object({
    group_id: idSchema.optional(),
    status: z.enum(["Processing", "Active", "Failed"]).optional(),
  }).parse(req.query);
  res.json({
    items: listAssets({ groupId: filters.group_id, status: filters.status }).map((asset) => assetForAdmin(req, asset)),
  });
});

arkAdminRouter.get("/assets/:id", (req, res) => {
  const asset = getAsset(req.params.id);
  if (!asset) throw notFound("素材不存在", "asset_not_found");
  res.json(assetForAdmin(req, asset));
});

arkAdminRouter.delete("/assets/:id", asyncHandler(async (req, res) => {
  const file = deleteAsset(req.params.id);
  if (file) {
    await removeStoredMedia(file).catch((error) => logger.warn("清理已删除素材的文件失败", error.message));
  }
  res.status(204).end();
}));

arkAdminRouter.get("/video-outputs", (req, res) => res.json({ items: listVideoOutputs() }));
arkAdminRouter.put("/video-outputs/:resolution", (req, res) => {
  const resolution = z.enum(RESOLUTIONS).parse(req.params.resolution);
  const { file_id: fileId } = z.object({ file_id: idSchema.nullable() }).parse(req.body);
  res.json(setVideoOutput(resolution, fileId));
});
