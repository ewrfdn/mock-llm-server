import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { AppError } from "../lib/errors.js";
import { getAccessSecret } from "./store.js";

export const ARK_REGION = "cn-beijing";
export const ARK_SERVICE = "ark";

const ALGORITHM = "HMAC-SHA256";
const MAX_CLOCK_SKEW_MS = 15 * 60 * 1000;
const AUTHORIZATION_PATTERN = /^HMAC-SHA256\s+Credential=([^/,\s]+)\/(\d{8})\/([^/,\s]+)\/([^/,\s]+)\/request,\s*SignedHeaders=([a-z0-9;-]+),\s*Signature=([a-f\d]{64})$/;

function invalidAuthorization() {
  return new AppError(400, "InvalidAuthorization", "Provide a valid Access Key Authorization header.");
}

function signatureMismatch() {
  return new AppError(401, "SignatureDoesNotMatch", "The calculated request signature does not match the provided signature.");
}

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function hmac(key, value) {
  return createHmac("sha256", key).update(value).digest();
}

function encodeQueryPart(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function canonicalQuery(query) {
  return Array.from(query, ([name, value]) => [encodeQueryPart(name), encodeQueryPart(value)])
    .sort(([leftName, leftValue], [rightName, rightValue]) => {
      if (leftName !== rightName) return leftName < rightName ? -1 : 1;
      if (leftValue === rightValue) return 0;
      return leftValue < rightValue ? -1 : 1;
    })
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

function isCurrentDate(value, date) {
  const timestamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(value);
  if (!timestamp || !value.startsWith(date)) return false;
  const [, year, month, day, hour, minute, second] = timestamp;
  const iso = `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`;
  const parsed = new Date(iso);
  return Math.abs(Date.now() - parsed.getTime()) <= MAX_CLOCK_SKEW_MS && parsed.toISOString() === iso;
}

export async function verifyArkSignature(req, query, body) {
  const authorization = req.get("authorization");
  if (!authorization) throw new AppError(401, "InvalidAuthorization", "An Access Key signature is required.");
  const credentials = AUTHORIZATION_PATTERN.exec(authorization);
  if (!credentials) throw invalidAuthorization();

  const [, accessKeyId, date, region, service, headerNames, signature] = credentials;
  const timestamp = req.get("x-date") || "";
  if (region !== ARK_REGION || service !== ARK_SERVICE) {
    throw new AppError(400, "InvalidCredential", "The credential scope must use cn-beijing/ark/request.");
  }
  if (!timestamp) throw new AppError(400, "MissingRequestInfo", "The X-Date header is required.");
  if (!isCurrentDate(timestamp, date)) {
    throw new AppError(400, "InvalidTimestamp", "The signature timestamp is invalid or outside the allowed time window.");
  }

  const headers = headerNames.split(";");
  if (!headers.includes("host") || !headers.includes("x-date") || new Set(headers).size !== headers.length) {
    throw invalidAuthorization();
  }

  const payloadDigest = hash(body);
  const suppliedDigest = req.get("x-content-sha256");
  if (suppliedDigest !== undefined && suppliedDigest !== payloadDigest) throw signatureMismatch();

  const signedValues = headers.map((name) => {
    const value = req.get(name);
    if (value === undefined) throw invalidAuthorization();
    return [name, value.trim().replace(/\s+/g, " ")];
  });

  const secret = await getAccessSecret(accessKeyId);
  if (!secret) throw new AppError(401, "InvalidAccessKey", "The Access Key does not exist or is disabled.");

  const normalizedQuery = canonicalQuery(query);
  const scope = `${date}/${region}/${service}/request`;
  const signingKey = hmac(hmac(hmac(hmac(secret, date), region), service), "request");
  const signatureBytes = Buffer.from(signature, "hex");
  function matches(host) {
    const normalizedHeaders = signedValues.map(([name, value]) => `${name}:${name === "host" ? host : value}\n`).join("");
    const canonicalRequest = [req.method, "/", normalizedQuery, normalizedHeaders, headerNames, payloadDigest].join("\n");
    const stringToSign = [ALGORITHM, timestamp, scope, hash(canonicalRequest)].join("\n");
    return timingSafeEqual(hmac(signingKey, stringToSign), signatureBytes);
  }

  // Volcengine SDKs remove explicit :80 and :443 from the signed Host value.
  const host = req.get("host").trim();
  const sdkHost = host.replace(/^(\[[^\]]+\]|[^:]+):(?:80|443)$/, "$1");
  if (!matches(sdkHost) && (sdkHost === host || !matches(host))) {
    throw signatureMismatch();
  }

  return hmac(secret, "ark-pagination");
}
