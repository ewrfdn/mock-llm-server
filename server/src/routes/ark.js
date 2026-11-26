import express from "express";
import { AppError } from "../lib/errors.js";
import { asyncHandler } from "../lib/async.js";
import { logger } from "../logger.js";
import { requireApiKey } from "../middleware/auth.js";
import { signedMediaUrl, wakeArkIngest } from "../ark/media.js";
import { ARK_REGION, ARK_SERVICE, verifyArkSignature } from "../ark/signature.js";
import { asObject, assetRequest, groupRequest, listRequest, projectName, readString, videoRequest } from "../ark/requests.js";
import {
  ASSET_LINK_TTL_MS, VIDEO_LINK_TTL_MS, createAsset, createGroup, createVideoTask, getAsset, getVideoTask, listAssets, listGroups,
} from "../ark/store.js";

export const arkBusinessRouter = express.Router();

const VERSION = "2024-01-01";
const VIDEO_TASKS = "/api/v3/contents/generations/tasks";
const ACTIONS = new Set(["CreateAssetGroup", "ListAssetGroups", "CreateAsset", "GetAsset", "ListAssets"]);
const authenticateInference = requireApiKey("inference");
const readVideoJson = express.json({ limit: "64mb" });
const readAssetBytes = express.raw({ type: "application/json", limit: "1mb", inflate: false });
const utf8 = new TextDecoder("utf-8", { fatal: true });

function isoTime(milliseconds) {
  return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function groupResult(row) {
  return {
    Id: row.id,
    Name: row.name,
    Description: row.description,
    ProjectName: row.project_name,
    GroupType: row.group_type,
    CreateTime: isoTime(row.created_at),
    UpdateTime: isoTime(row.updated_at),
  };
}

function assetResult(req, row) {
  const failed = row.status === "Failed";
  const result = {
    Id: row.id,
    GroupId: row.group_id,
    Name: row.name,
    ProjectName: row.project_name,
    AssetType: row.asset_type,
    Status: row.status,
    CreateTime: isoTime(row.created_at),
    UpdateTime: isoTime(row.updated_at),
    Moderation: { Strategy: "Default" },
    Error: { Code: failed ? row.error_code || "" : "", Message: failed ? row.error_message || "" : "" },
  };
  if (row.status === "Active" && row.file_id) result.URL = signedMediaUrl(req, "assets", row.id, Date.now() + ASSET_LINK_TTL_MS);
  if (row.last_inference_at) result.LastInferenceTime = isoTime(row.last_inference_at);
  return result;
}

function videoResult(req, row) {
  const result = {
    id: row.id,
    model: row.model,
    status: row.status,
    resolution: row.selected_resolution || row.resolution,
    created_at: Math.floor(row.created_at / 1000),
    updated_at: Math.floor(row.updated_at / 1000),
    error: row.error_code ? { code: row.error_code, message: row.error_message } : null,
  };
  if (row.status === "succeeded" && row.result_file_id) {
    result.content = { video_url: signedMediaUrl(req, "video-tasks", row.id, row.completed_at + VIDEO_LINK_TTL_MS) };
  }
  return result;
}

function setupAssetAction(req, res, next) {
  const queryStart = req.originalUrl.indexOf("?");
  const query = new URLSearchParams(queryStart === -1 ? "" : req.originalUrl.slice(queryStart + 1));
  if (!query.has("Action") && !query.has("Version")) return next("route");
  const action = query.get("Action") || "";
  const version = query.get("Version") || "";
  res.locals.arkMetadata = {
    RequestId: req.requestId,
    Action: action,
    Version: version,
    Service: ARK_SERVICE,
    Region: ARK_REGION,
  };
  if (!action || !version) throw new AppError(400, "MissingParameter", "Action and Version are required.");
  if (query.getAll("Action").length !== 1 || query.getAll("Version").length !== 1) {
    throw new AppError(400, "InvalidParameter", "Action and Version must each have exactly one value.");
  }
  if (version !== VERSION || !ACTIONS.has(action)) {
    throw new AppError(404, "InvalidActionOrVersion", "The requested Action or Version is not available.");
  }
  if (!req.is("application/json")) {
    throw new AppError(400, "InvalidPayload", "Content-Type must be application/json.");
  }
  res.locals.arkQuery = query;
  next();
}

function assetJson(raw) {
  try {
    return JSON.parse(utf8.decode(raw));
  } catch {
    throw new AppError(400, "InvalidPayload", "The request body must be valid UTF-8 JSON.");
  }
}

async function assetAction(action, req, body, paginationKey) {
  switch (action) {
    case "CreateAssetGroup": {
      const group = await createGroup(groupRequest(body));
      return { Id: group.id };
    }
    case "CreateAsset": {
      const asset = await createAsset(assetRequest(body));
      wakeArkIngest();
      return { Id: asset.id };
    }
    case "GetAsset": {
      const asset = await getAsset(readString(body.Id, "Id"), projectName(body));
      if (!asset) throw new AppError(404, "ResourceNotFound", "The requested asset does not exist.");
      return assetResult(req, asset);
    }
    case "ListAssetGroups":
    case "ListAssets": {
      const paging = listRequest(body, action, paginationKey);
      const groups = action === "ListAssetGroups";
      const rows = await (groups ? listGroups : listAssets)({ projectName: paging.projectName });
      const { items, pagination } = paging.getPage(rows);
      const Items = groups ? items.map(groupResult) : items.map((row) => assetResult(req, row));
      return { Items, ...pagination };
    }
    default:
      throw new AppError(404, "InvalidActionOrVersion", "The requested Action is not available.");
  }
}

arkBusinessRouter.post("/", setupAssetAction, readAssetBytes, asyncHandler(async (req, res) => {
  const metadata = res.locals.arkMetadata;
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  const key = await verifyArkSignature(req, res.locals.arkQuery, raw);
  const result = await assetAction(metadata.Action, req, asObject(assetJson(raw)), key);
  res.json({ ResponseMetadata: metadata, Result: result });
}));

function requireVideoKey(req, res, next) {
  res.locals.arkVideo = true;
  if (!/^Bearer\s+\S+$/i.test(req.get("authorization")?.trim() || "")) {
    throw new AppError(401, "AuthenticationError", "Provide a valid Bearer API key.");
  }
  return authenticateInference(req, res, next);
}

arkBusinessRouter.post(VIDEO_TASKS, requireVideoKey, readVideoJson, asyncHandler(async (req, res) => {
  if (!req.is("application/json")) throw new AppError(400, "InvalidPayload", "Content-Type must be application/json.");
  const task = await createVideoTask({ apiKeyId: req.apiKey.id, ...videoRequest(asObject(req.body)) });
  res.json({ id: task.id });
}));

arkBusinessRouter.get(`${VIDEO_TASKS}/:id`, requireVideoKey, asyncHandler(async (req, res) => {
  const task = await getVideoTask(req.params.id, req.apiKey.id);
  if (!task) throw new AppError(404, "ResourceNotFound", "The requested video task does not exist.");
  res.json(videoResult(req, task));
}));

arkBusinessRouter.use((error, req, res, next) => {
  if ((!res.locals.arkMetadata && !res.locals.arkVideo) || res.headersSent) return next(error);
  const status = error.status || 500;
  let code = error.code;
  let message = error.message;
  if (status >= 500 && !(error instanceof AppError)) {
    logger.error(`Ark request ${req.requestId} failed`, error);
    code = "InternalError";
    message = "An internal error occurred.";
  } else if (error.type === "entity.parse.failed" || error.type === "encoding.unsupported") {
    code = "InvalidPayload";
    message = "The request body is invalid.";
  } else if (error.type === "entity.too.large") {
    code = "RequestTooLarge";
    message = "The request body exceeds the size limit.";
  } else if (status === 401 && res.locals.arkVideo) {
    code = "AuthenticationError";
    message = "Provide a valid Bearer API key.";
  } else if (status === 403 && res.locals.arkVideo) {
    code = "AccessDenied";
    message = "The API key does not have inference access.";
  }

  if (res.locals.arkMetadata) {
    res.status(status).json({
      ResponseMetadata: { ...res.locals.arkMetadata, Error: { Code: code || "InvalidParameter", Message: message } },
    });
    return;
  }
  res.status(status).json({ error: { code: code || "InvalidParameter", message, ...(error.details?.param && { param: error.details.param }) } });
});
