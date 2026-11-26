import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";

const privateAddresses = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
]) {
  privateAddresses.addSubnet(address, prefix, "ipv4");
}
for (const [address, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
]) {
  privateAddresses.addSubnet(address, prefix, "ipv6");
}

const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export function mediaSourceUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("素材地址须为无用户凭证的 HTTP 或 HTTPS URL");
  }
  return url;
}

function isPublicAddress(address, family) {
  if (family === 4) return !privateAddresses.check(address, "ipv4");
  return family === 6 &&
    globalIpv6.check(address, "ipv6") &&
    !privateAddresses.check(address, "ipv6");
}

async function resolvePublicAddress(url, signal) {
  signal.throwIfAborted();
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(hostname);
  const candidates = family ? [{ address: hostname, family }] : await lookupWithSignal(hostname, signal);
  signal.throwIfAborted();
  const chosen = candidates.find((entry) => isPublicAddress(entry.address, entry.family));
  if (!chosen) throw new Error("素材地址没有可访问的公网 IP");
  return chosen;
}

function lookupWithSignal(hostname, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    lookup(hostname, { all: true }).then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function requestMedia(url, target, signal) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const request = client.get(url, {
      agent: false,
      signal,
      headers: { Accept: "*/*", "Accept-Encoding": "identity" },
      lookup(_hostname, options, callback) {
        if (options.all) callback(null, [target]);
        else callback(null, target.address, target.family);
      },
    }, (response) => {
      response.once("error", () => {});
      resolve(response);
    });
    request.once("error", reject);
  });
}

export async function fetchRemoteMedia(source, signal) {
  let url = mediaSourceUrl(source);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const target = await resolvePublicAddress(url, signal);
    const response = await requestMedia(url, target, signal);
    if (response.statusCode === 200) return { response, url };

    const location = response.headers.location;
    response.destroy();
    if (!redirectStatuses.has(response.statusCode) || !location) {
      throw new Error(`素材地址返回 HTTP ${response.statusCode}`);
    }
    if (redirects === 5) throw new Error("素材地址跳转次数超限");
    url = mediaSourceUrl(new URL(location, url));
  }
}
