import { createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "../lib/errors.js";
import { RESOLUTIONS } from "./store.js";

const GROUP_TYPES = ["AIGC", "LivenessFace"];
const ASSET_STATUSES = ["Active", "Processing", "Failed"];
const ASSET_TYPES = ["Image", "Video", "Audio"];
const VIDEO_MEDIA_FIELDS = new Map([["image_url", "Image"], ["video_url", "Video"], ["audio_url", "Audio"]]);
const ASSET_REFERENCE = /^asset:\/\/([a-zA-Z0-9_-]+)$/;
const SORT_COLUMNS = { CreateTime: "created_at", UpdateTime: "updated_at", GroupId: "group_id" };

function invalid(field, message) {
  return new AppError(400, "InvalidParameter", message || `${field} is invalid.`, { param: field });
}

function missing(field) {
  return new AppError(400, "MissingParameter", `${field} is required.`, { param: field });
}

export function asObject(value, field = "body") {
  if (value === undefined) throw missing(field);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid(field);
  return value;
}

export function readString(value, field, { fallback, maxLength, choices } = {}) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (value === undefined) throw missing(field);
  if (typeof value !== "string" || (!value.trim() && fallback !== "")
      || (maxLength !== undefined && [...value].length > maxLength) || (choices && !choices.includes(value))) {
    throw invalid(field);
  }
  return value;
}

function readInteger(value, field, min, max = Number.MAX_SAFE_INTEGER) {
  if (value === undefined) throw missing(field);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw invalid(field);
  return value;
}

function readStringList(value, field, choices) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw invalid(field);
  return [...new Set(value.map((entry) => readString(entry, field, { choices })))].sort();
}

function isHttpUrl(value) {
  if (value !== value.trim() || !/^https?:\/\//i.test(value)) return false;
  const url = URL.parse(value);
  return Boolean(url?.hostname && !url.username && !url.password);
}

export function projectName(body) {
  return readString(body.ProjectName, "ProjectName", { fallback: "default" });
}

export function groupRequest(body) {
  readString(body.GroupType, "GroupType", { fallback: "AIGC", choices: ["AIGC"] });
  return {
    projectName: projectName(body),
    name: readString(body.Name, "Name", { maxLength: 255 }),
    description: readString(body.Description, "Description", { fallback: "", maxLength: 300 }),
  };
}

export function assetRequest(body) {
  const sourceUrl = readString(body.URL, "URL");
  if (!isHttpUrl(sourceUrl)) throw invalid("URL", "URL must be an accessible HTTP or HTTPS URL.");
  return {
    projectName: projectName(body),
    groupId: readString(body.GroupId, "GroupId"),
    name: readString(body.Name, "Name", { fallback: "", maxLength: 64 }),
    assetType: readString(body.AssetType, "AssetType", { choices: ASSET_TYPES }),
    sourceUrl,
  };
}

function makeCursor(scope, cursor, key) {
  const encoded = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  const digest = createHmac("sha256", key).update(scope).update("\n").update(encoded).digest("hex");
  return `${encoded}.${digest}`;
}

function readCursor(token, scope, key) {
  const parts = /^([A-Za-z0-9_-]{1,512})\.([\da-f]{64})$/.exec(token);
  if (!parts) throw invalid("NextToken");
  const [, encoded, signature] = parts;
  const expected = createHmac("sha256", key).update(scope).update("\n").update(encoded).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) throw invalid("NextToken");
  return JSON.parse(Buffer.from(encoded, "base64url").toString());
}

function compare(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function listRequest(body, action, key) {
  const assets = action === "ListAssets";
  const filter = asObject(body.Filter, "Filter");
  const project = projectName(body);
  const groupType = readString(filter.GroupType, "Filter.GroupType", { choices: GROUP_TYPES });
  const groupIds = readStringList(filter.GroupIds, "Filter.GroupIds");
  const name = readString(filter.Name, "Filter.Name", { fallback: "", maxLength: 64 }).toLowerCase();
  const statuses = assets ? readStringList(filter.Statuses, "Filter.Statuses", ASSET_STATUSES) : [];
  const sortBy = readString(body.SortBy, "SortBy", {
    fallback: "CreateTime", choices: assets ? ["CreateTime", "UpdateTime", "GroupId"] : ["CreateTime", "UpdateTime"],
  });
  const sortOrder = readString(body.SortOrder, "SortOrder", { fallback: "Desc", choices: ["Asc", "Desc"] });
  const sortColumn = SORT_COLUMNS[sortBy];
  const direction = sortOrder === "Asc" ? 1 : -1;
  const compareRow = (a, b) => direction * (compare(a[sortColumn], b[sortColumn]) || compare(a.id, b.id));
  const parseRows = (rows) => rows.filter((row) => row.group_type === groupType
    && (!groupIds.length || groupIds.includes(assets ? row.group_id : row.id))
    && (!name || row.name?.toLowerCase().includes(name))
    && (!statuses.length || statuses.includes(row.status))).sort(compareRow);

  const pageMode = body.PageNumber !== undefined || body.PageSize !== undefined;
  if (pageMode) {
    if (body.MaxResults !== undefined || body.NextToken !== undefined) {
      throw invalid("PageNumber", "PageNumber and PageSize cannot be combined with MaxResults or NextToken.");
    }
    const limit = assets ? 20000 : 10000;
    const PageNumber = readInteger(body.PageNumber, "PageNumber", 1, limit);
    const PageSize = readInteger(body.PageSize, "PageSize", 1, 100);
    if (PageSize * PageNumber > limit) throw invalid("PageNumber", "Use NextToken for pagination at this depth.");
    return {
      projectName: project,
      getPage(rows) {
        const filtered = parseRows(rows);
        const items = filtered.slice((PageNumber - 1) * PageSize, PageNumber * PageSize);
        return { items, pagination: { PageNumber, PageSize, TotalCount: filtered.length } };
      },
    };
  }

  const maxResults = body.MaxResults === undefined ? 10 : readInteger(body.MaxResults, "MaxResults", 1, 100);
  const scope = JSON.stringify([action, project, groupType, groupIds, name, statuses, sortBy, sortOrder]);
  const cursor = body.NextToken === undefined ? null : readCursor(readString(body.NextToken, "NextToken"), scope, key);
  return {
    projectName: project,
    getPage(rows) {
      const filtered = parseRows(rows);
      const eligible = cursor ? filtered.filter((row) => compareRow(row, cursor) > 0) : filtered;
      const items = eligible.slice(0, maxResults);
      const pagination = {};
      if (eligible.length > items.length) {
        const last = items.at(-1);
        pagination.NextToken = makeCursor(scope, { [sortColumn]: last[sortColumn], id: last.id }, key);
      }
      return { items, pagination };
    },
  };
}

export function videoRequest(body) {
  const model = readString(body.model, "model");
  const limitedResolution = /^doubao-seedance-(?:2-5-flash|2-0-(?:fast|mini))(?:-|$)/.test(model);
  const resolution = readString(body.resolution, "resolution", {
    fallback: "720p", choices: limitedResolution ? ["480p", "720p"] : RESOLUTIONS,
  });
  if (body.content === undefined) throw missing("content");
  if (!Array.isArray(body.content) || !body.content.length) throw invalid("content");

  const assetReferences = [];
  for (const [index, content] of body.content.entries()) {
    const field = `content[${index}]`;
    asObject(content, field);
    const type = readString(content.type, `${field}.type`);
    if (type === "text") {
      readString(content.text, `${field}.text`);
      continue;
    }
    if (type === "draft_task") {
      const draftTask = asObject(content.draft_task, `${field}.draft_task`);
      readString(draftTask.id, `${field}.draft_task.id`);
      continue;
    }
    const assetType = VIDEO_MEDIA_FIELDS.get(type);
    if (!assetType) throw invalid(`${field}.type`);
    const media = asObject(content[type], `${field}.${type}`);
    const urlField = `${field}.${type}.url`;
    const url = readString(media.url, urlField);
    const reference = ASSET_REFERENCE.exec(url);
    if (reference) {
      assetReferences.push({ id: reference[1], assetType });
    } else if (!isHttpUrl(url) && !(assetType !== "Video" && url.startsWith(`data:${assetType.toLowerCase()}/`))) {
      throw invalid(urlField);
    }
  }

  return { model, resolution, request: body, assetReferences };
}
