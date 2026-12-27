import { webcrypto } from "node:crypto";

const LEGACY_CDN = "https://new2.adjykj.com";
const LEGACY_SITE = "https://huangguoai.com";
const PROTOCOL_PATH = "/static/web/js/plugins/crypto-image-protocol.js";
const PERMANENT_CONFIG = {name: "permanent", url: LEGACY_SITE + PROTOCOL_PATH, timeout: 2500};
const PREVIOUS_CONFIG = {name: "previous", url: "https://rxcqo.dfyywnzli.cc" + PROTOCOL_PATH, timeout: 8000};
const PUBLISH_PAGE = "https://huangguo88.pages.dev/";
const COVER_PATH = /^\/(?:cover|thumb)(\/upload_01\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:jpe?g|png|bmp)\.webp)$/i;
const MAX_BYTES = 2 * 1024 * 1024;
const THUMB_TARGET_BYTES = 60 * 1024;
const THUMB_MAX_INPUT_PIXELS = 12_000_000;
const CACHE_BYTES = 8 * 1024 * 1024;
const CACHE_ITEMS = 32;
const CACHE_TTL = 900_000;
const THUMB_EDGE = 400;
const THUMB_QUALITY = 52;
const encoder = new TextEncoder();
const protocolCache = new Map();
const imageCache = new Map();
const originalFlights = new Map();
const thumbnailFlights = new Map();
let imageCacheSize = 0;
let publishedSitesCache = [];
let publishedSitesUntil = 0;
let publishedSitesFlight;
let preferredSource;
let discoveryFlight;
let retryDiscoveryAt = 0;
let retryLegacyAt = 0;
let retryPermanentAt = 0;

class CoverError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.status = status;
  }
}
function reply(code, status, head = false) {
  return new Response(head ? null : `${code}\n`, {
    status,
    headers: {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Netlify-CDN-Cache-Control": "no-store"},
  });
}
function credentialsMatch(request, secret) {
  const a = request.headers.get("Authorization") || "";
  const b = `Bearer ${secret}`;
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < b.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
async function getBytes(url, limit, mode, timeout = 8000, referer = LEGACY_SITE) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let reader;
  try {
    const headers = mode === "config"
      ? {Accept: "application/javascript,text/javascript", "User-Agent": "Mozilla/5.0"}
      : {Accept: "image/webp,image/*,application/octet-stream", Referer: `${referer}/`, "User-Agent": "Mozilla/5.0"};
    const response = await fetch(url, {headers, redirect: "manual", signal: controller.signal});
    if (response.status !== 200) {
      controller.abort();
      throw new CoverError(`${mode}_upstream_${response.status}`, mode === "image" && response.status === 404 ? 404 : 502);
    }
    const type = (response.headers.get("Content-Type") || "").split(";")[0].trim();
    const validType = mode === "config"
      ? /^(?:application|text)\/(?:javascript|x-javascript|ecmascript)$/i.test(type)
      : /^(?:image\/(?:webp|jpe?g|png)|(?:application|binary)\/octet-stream)$/i.test(type);
    if (!validType) {
      controller.abort();
      const error = new CoverError(`${mode}_unexpected_type`);
      const mime = type.toLowerCase();
      error.upstreamType = !mime ? "missing" : /^[a-z0-9.+_-]{1,40}\/[a-z0-9.+_-]{1,60}$/.test(mime) ? mime : "unrecognized";
      throw error;
    }
    const size = Number(response.headers.get("Content-Length"));
    if (size > limit) {
      controller.abort();
      throw new CoverError(`${mode}_too_large`, mode === "image" ? 413 : 502);
    }
    if (!response.body) throw new CoverError(`${mode}_empty`);
    reader = response.body.getReader();
    let total = 0;
    const chunks = [];
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        controller.abort();
        throw new CoverError(`${mode}_too_large`, mode === "image" ? 413 : 502);
      }
      chunks.push(value);
    }
    if (!total) throw new CoverError(`${mode}_empty`);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
    return out;
  } catch (error) {
    if (error instanceof CoverError) throw error;
    throw new CoverError(`${mode}_unreachable`);
  } finally {
    clearTimeout(timer);
    if (reader) { try { reader.releaseLock(); } catch {} }
  }
}
async function measure(timing, name, run) {
  const start = performance.now();
  try { return await run(); }
  finally { timing[name] += performance.now() - start; }
}
function publicOrigin(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || url.pathname !== "/") return null;
    if (!/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(url.hostname)) return null;
    if (/\.(?:localhost|local|internal|test|invalid)$/i.test(url.hostname)) return null;
    return url.origin;
  } catch { return null; }
}
async function discoveryText(url, limit, timeout = 5000, scanImageConfig = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "manual",
      headers: {"User-Agent": "Mozilla/5.0", Accept: "text/html,application/javascript,text/javascript"},
    });
    if (response.status !== 200 || !response.body) throw new CoverError(`discovery_upstream_${response.status}`);
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) throw new CoverError("discovery_too_large");
        chunks.push(value);
        if (scanImageConfig) {
          const prefix = chunks.map(chunk => new TextDecoder().decode(chunk)).join("");
          if (/\{\s*"enabled"\s*:\s*true\s*,\s*"base"\s*:\s*"[^"]+"\s*,\s*"hosts"\s*:\s*\[/.test(prefix)) return prefix;
        }
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      return new TextDecoder().decode(bytes);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch (error) {
    if (error instanceof CoverError) throw error;
    throw new CoverError("discovery_unreachable");
  } finally { clearTimeout(timer); }
}
function directoryScriptUrl(html) {
  for (const tag of html.matchAll(/<script\b[^>]*\ssrc\s*=\s*(["'])([^"']+)\1[^>]*>/gi)) {
    let url;
    try { url = new URL(tag[2].replace(/&amp;/gi, '&'), PUBLISH_PAGE); } catch { continue; }
    if (url.origin + '/' !== PUBLISH_PAGE || url.username || url.password || url.pathname !== '/publish.js') continue;
    url.hash = '';
    return url.href;
  }
  throw new CoverError('publish_script_missing');
}
// Parse literal strings only. The publisher's JavaScript is never executed.
function directoryList(script, key) {
  const block = new RegExp('^\\s*(?:var|let|const)\\s+' + key + '\\s*=\\s*\\[([^\\]]*)\\]', 'm').exec(script);
  if (!block) throw new CoverError('publish_format_changed');
  const values = new Set();
  let rest = block[1];
  while (rest.trim()) {
    const token = /^\s*(?:\/\/[^\r\n]*|(["'])([^'"\r\n]+)\1\s*(?:,|$))/.exec(rest);
    if (!token) throw new CoverError('publish_format_changed');
    if (token[2]) values.add(token[2].toLowerCase());
    rest = rest.slice(token[0].length);
  }
  return [...values];
}
function parsePublishedSites(script) {
  const labels = directoryList(script,'subdomains').filter(x => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x));
  const roots = directoryList(script,'urls').filter(x => /^[a-z0-9.-]+\.[a-z]{2,63}\/?$/.test(x) && publicOrigin('https://' + x));
  const fast = directoryList(script,'highSpeedUrls').map(publicOrigin).filter(Boolean).slice(0,2);
  const latest = [];
  const count = Math.min(6, roots.length * 3, labels.length);
  for (let i=0; i<count; i++) {
    const prefix = labels.splice(Math.floor(Math.random()*labels.length),1)[0];
    const site = publicOrigin('https://' + prefix + '.' + roots[i % roots.length]);
    if (site) latest.push(site);
  }
  const sites = [...new Set([...latest.slice(0,3), ...fast, ...latest.slice(3)])].filter(site => site + '/' !== PUBLISH_PAGE);
  if (!sites.length) throw new CoverError('publish_no_sites');
  return sites;
}
async function publishedSites(force) {
  if (!force && publishedSitesUntil > Date.now()) return publishedSitesCache;
  if (publishedSitesFlight) return publishedSitesFlight;
  publishedSitesFlight = (async () => {
    const html = await discoveryText(PUBLISH_PAGE,65536);
    const script = await discoveryText(directoryScriptUrl(html),262144);
    const sites = parsePublishedSites(script);
    publishedSitesCache = sites;
    publishedSitesUntil = Date.now() + 300000;
    return sites;
  })();
  try { return await publishedSitesFlight; } finally { publishedSitesFlight = null; }
}

function sourceFromPage(site, html) {
  const match = /\{\s*"enabled"\s*:\s*true\s*,\s*"base"\s*:\s*"([^"]+)"\s*,\s*"hosts"\s*:\s*\[/.exec(html);
  const cdn = match && publicOrigin(match[1]);
  if (!cdn) throw new CoverError("site_webp_config_missing");
  return {name: site, site, cdn, url: site + PROTOCOL_PATH, timeout: 5000, until: Date.now() + 300_000};
}
async function discoverSources(force = false) {
  if (discoveryFlight) return discoveryFlight;
  if (retryDiscoveryAt > Date.now()) throw new CoverError("discovery_retry_later");
  discoveryFlight = (async () => {
    const sites = await publishedSites(force);
    // Keep the original five-request concurrency limit. Try remaining sites only if needed.
    for (let i=0; i<sites.length; i+=5) {
      const choices = await Promise.allSettled(sites.slice(i,i+5).map(async site =>
        sourceFromPage(site, await discoveryText(site+'/',1024*1024,6000,true))));
      const sources = choices.filter(x=>x.status==='fulfilled').map(x=>x.value);
      if (sources.length) return sources;
    }
    throw new CoverError('published_sites_unreachable');
  })();
  try { return await discoveryFlight; }
  catch (error) { retryDiscoveryAt = Date.now() + 15_000; throw error; }
  finally { discoveryFlight = null; }
}
async function getProtocol(source) {
  const cached = protocolCache.get(source.name);
  if (cached && cached.until > Date.now()) return cached;
  const script = new TextDecoder().decode(await getBytes(source.url, 8192, "config", source.timeout));
  const match = /CryptoImageProtocol\s*=\s*Object\.freeze\(\s*(\{[\s\S]*?\})\s*\)/.exec(script);
  if (!match) throw new CoverError("config_format_changed");
  let data;
  try { data = JSON.parse(match[1]); } catch { throw new CoverError("config_not_json"); }
  if (data.decryptEnabled !== true || typeof data.decryptKey !== "string" || typeof data.decryptIV !== "string") throw new CoverError("config_unsupported");
  const keyBytes = encoder.encode(data.decryptKey), iv = encoder.encode(data.decryptIV);
  if (![16, 24, 32].includes(keyBytes.length) || iv.length !== 16) throw new CoverError("config_bad_aes_parameters");
  const key = await webcrypto.subtle.importKey("raw", keyBytes, "AES-CBC", false, ["encrypt", "decrypt"]);
  const protocol = {key, iv, until: Date.now() + 300_000};
  protocolCache.set(source.name, protocol);
  return protocol;
}
function validWebp(bytes) {
  if (bytes.length < 20 || bytes[0] !== 82 || bytes[1] !== 73 || bytes[2] !== 70 || bytes[3] !== 70 ||
      bytes[8] !== 87 || bytes[9] !== 69 || bytes[10] !== 66 || bytes[11] !== 80) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) + 8;
  return length >= 20 && length <= bytes.byteLength ? bytes.subarray(0, length) : null;
}
function detectCover(bytes) {
  const webp = validWebp(bytes);
  if (webp) return {bytes: webp, mime: "image/webp"};
  if (bytes.length < 16 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) return null;
  const min = Math.max(3, bytes.length - 18);
  for (let index = bytes.length - 2; index >= min; index--) {
    if (bytes[index] === 255 && bytes[index + 1] === 217) return {bytes: bytes.subarray(0, index + 2), mime: "image/jpeg"};
  }
  return null;
}
async function decryptWithProtocol(bytes, {key, iv}) {
  let decoded;
  try {
    const last = bytes.subarray(bytes.length - 16);
    const tail = await webcrypto.subtle.encrypt({name: "AES-CBC", iv: last}, key, new Uint8Array(0));
    const padded = new Uint8Array(bytes.length + 16);
    padded.set(bytes);
    padded.set(new Uint8Array(tail), bytes.length);
    decoded = new Uint8Array(await webcrypto.subtle.decrypt({name: "AES-CBC", iv}, key, padded));
  } catch { throw new CoverError("image_decrypt_failed"); }
  const image = detectCover(decoded);
  if (!image) throw new CoverError("image_not_webp_or_jpeg_after_decrypt");
  return image;
}
async function decryptCover(bytes, timing, source = PERMANENT_CONFIG) {
  const plain = detectCover(bytes);
  if (plain) return plain;
  if (bytes.length < 16 || bytes.length % 16 !== 0) throw new CoverError("image_unexpected_cipher_length");
  const sources = source.name === PERMANENT_CONFIG.name
    ? (Date.now() >= retryPermanentAt ? [PERMANENT_CONFIG, PREVIOUS_CONFIG] : [PREVIOUS_CONFIG])
    : [source];
  let lastError;
  for (const upstream of sources) {
    try {
      const protocol = await measure(timing, "config", () => getProtocol(upstream));
      const image = await measure(timing, "decrypt", () => decryptWithProtocol(bytes, protocol));
      timing.configSource = upstream.name;
      return image;
    } catch (error) {
      if (upstream.name === "permanent") retryPermanentAt = Date.now() + 60_000;
      lastError = error;
    }
  }
  throw lastError || new CoverError("config_unavailable");
}
async function sourceImage(source, path, timing) {
  timing.attempts++;
  const bytes = await measure(timing, "image", () => getBytes(source.cdn + path, MAX_BYTES, "image", 8000, source.site));
  return decryptCover(bytes, timing, source);
}
async function attemptCover(source, path, timing, kind) {
  const started = performance.now();
  try {
    const image = await sourceImage(source, path, timing);
    console.log(JSON.stringify({event: "cover_attempt", source: kind, site: source.site, cdn: source.cdn,
      result: "success", total_ms: Math.round(performance.now() - started)}));
    return image;
  } catch (error) {
    console.log(JSON.stringify({event: "cover_attempt", source: kind, site: source.site, cdn: source.cdn,
      result: "failed", code: error instanceof CoverError ? error.message : "upstream_error",
      total_ms: Math.round(performance.now() - started)}));
    throw error;
  }
}
async function autoCover(path, timing) {
  let lastError;
  const tried = new Set();
  if (preferredSource && preferredSource.until > Date.now()) {
    const source = preferredSource;
    tried.add(source.site + "|" + source.cdn);
    try { return await attemptCover(source, path, timing, "preferred"); }
    catch (error) { lastError = error; preferredSource = null; protocolCache.delete(source.name); }
  }
  let sources = [];
  try { sources = await measure(timing, "discovery", () => discoverSources(!!lastError)); }
  catch (error) { lastError = error; }
  for (const source of sources) {
    if (tried.has(source.site + "|" + source.cdn)) continue;
    try {
      const image = await attemptCover(source, path, timing, "discovered");
      preferredSource = source;
      return image;
    } catch (error) { lastError = error; protocolCache.delete(source.name); }
  }
  if (retryLegacyAt <= Date.now()) {
    const legacy = {...PERMANENT_CONFIG, site: LEGACY_SITE, cdn: LEGACY_CDN};
    try { return await attemptCover(legacy, path, timing, "legacy"); }
    catch (error) { lastError = error; retryLegacyAt = Date.now() + 60_000; }
  }
  throw lastError || new CoverError("auto_sources_failed");
}
function cacheGet(key) {
  const entry = imageCache.get(key);
  if (!entry) return null;
  if (entry.until <= Date.now()) { cacheDelete(key); return null; }
  imageCache.delete(key);
  imageCache.set(key, entry);
  return entry.image;
}
function cacheDelete(key) {
  const entry = imageCache.get(key);
  if (entry) imageCacheSize -= entry.image.bytes.byteLength;
  imageCache.delete(key);
}
function cachePut(key, image, ttl = CACHE_TTL) {
  cacheDelete(key);
  while (imageCache.size && (imageCache.size >= CACHE_ITEMS || imageCacheSize + image.bytes.byteLength > CACHE_BYTES)) {
    cacheDelete(imageCache.keys().next().value);
  }
  if (image.bytes.byteLength > CACHE_BYTES) return;
  imageCache.set(key, {image, until: Date.now() + ttl});
  imageCacheSize += image.bytes.byteLength;
}
function reportCover(timing, cache, status, bytes, error, shared = false) {
  const round = value => Math.round((Number(value) || 0) * 10) / 10;
  const report = {event: "cover_timing", cache, status, bytes, shared,
    total_ms: round(performance.now() - timing.started), image_ms: round(timing.image),
    config_ms: round(timing.config), decrypt_ms: round(timing.decrypt),
    discovery_ms: round(timing.discovery), upstream_attempts: timing.attempts};
  if (error) report.error = error;
  console.log(JSON.stringify(report));
  return report;
}
function coverResponse(image, head, hit) {
  return new Response(head ? null : image.bytes, {headers: {
    "Content-Type": image.mime,
    "Content-Length": String(image.bytes.byteLength),
    "Cache-Control": "private, max-age=300",
    "Netlify-CDN-Cache-Control": "no-store",
    "Vary": "Authorization",
    "X-Cover-Cache": hit ? "HIT" : "MISS",
    "X-Cover-Variant": image.thumbnail ? "thumbnail" : "original",
    "X-Cover-Config-Source": image.configSource || "none",
    "X-Content-Type-Options": "nosniff",
  }});
}
function timingState() {
  return {started: performance.now(), image: 0, config: 0, decrypt: 0, discovery: 0, attempts: 0};
}
async function loadOriginal(path, timing) {
  const key = "cover:" + path;
  const cached = cacheGet(key);
  if (cached) {
    reportCover(timing, "HIT", 200, cached.bytes.byteLength);
    return {image: cached, hit: true, shared: false};
  }
  let flight = originalFlights.get(path);
  const shared = !!flight;
  if (!flight) {
    flight = (async () => {
      const image = await autoCover(path, timing);
      image.configSource = timing.configSource || "none";
      cachePut(key, image);
      return image;
    })();
    originalFlights.set(path, flight);
  }
  try {
    const image = await flight;
    reportCover(timing, "MISS", 200, image.bytes.byteLength, null, shared);
    return {image, hit: false, shared};
  } catch (error) {
    const code = error instanceof CoverError ? error.message : "worker_failed";
    const status = error instanceof CoverError ? error.status : 502;
    reportCover(timing, "ERROR", status, 0, code, shared);
    const typeNote = error instanceof CoverError && error.upstreamType ? ` upstream_type=${error.upstreamType}` : "";
    console.warn(`cover_failed status=${status} code=${code}${typeNote}`);
    throw error;
  } finally {
    if (originalFlights.get(path) === flight) originalFlights.delete(path);
  }
}
async function resizeThumbnail(image) {
  const {default: sharp} = await import("sharp");
  const bytes = await sharp(image.bytes, {limitInputPixels: THUMB_MAX_INPUT_PIXELS})
    .rotate()
    .resize({width: THUMB_EDGE, height: THUMB_EDGE, fit: "inside", withoutEnlargement: true})
    .webp({quality: THUMB_QUALITY, effort: 2})
    .toBuffer();
  const webp = validWebp(new Uint8Array(bytes));
  if (!webp) throw new CoverError("thumbnail_invalid_webp");
  return {bytes: webp, mime: "image/webp", thumbnail: true};
}
function thumbResponse(image, head, hit, started, result, originalBytes, resizeMs, shared = false) {
  const processed = result === "compressed" || result === "original-smaller";
  const headers = {
    "Content-Type": image.mime,
    "Content-Length": String(image.bytes.byteLength),
    "Cache-Control": processed ? "private, max-age=3600" : "private, no-store",
    "Netlify-CDN-Cache-Control": "no-store",
    "Vary": "Authorization",
    "X-Thumb-Cache": hit ? "HIT" : "MISS",
    "X-Thumb-Result": result,
    "X-Thumb-Original-Bytes": String(originalBytes),
    "X-Thumb-Resize-Ms": String(resizeMs),
    "X-Content-Type-Options": "nosniff",
  };
  console.log(JSON.stringify({event: "thumb_timing", cache: hit ? "HIT" : "MISS", status: 200,
    result, shared, original_bytes: originalBytes, bytes: image.bytes.byteLength,
    total_ms: Math.round(performance.now() - started), resize_ms: resizeMs}));
  return new Response(head ? null : image.bytes, {headers});
}
async function buildThumbnail(path) {
  const started = performance.now();
  const timing = timingState();
  const {image: original} = await loadOriginal(path, timing);
  let image = original, result = "fallback-unavailable", resizeMs = 0;
  if (original.bytes.byteLength <= THUMB_TARGET_BYTES) {
    result = "original-smaller";
  } else {
    const resizeStarted = performance.now();
    try {
      const resized = await resizeThumbnail(original);
      if (resized.bytes.byteLength < original.bytes.byteLength) {
        image = resized;
        result = "compressed";
      } else {
        result = "original-smaller";
      }
    } catch {
      result = "fallback-error";
      console.warn("cover_thumbnail_fallback");
    } finally { resizeMs = Math.round(performance.now() - resizeStarted); }
  }
  const entry = {image, result, originalBytes: original.bytes.byteLength, resizeMs, until: Date.now() + CACHE_TTL};
  return {entry, started};
}
async function handleThumbnail(path, head, timingStarted) {
  const key = "thumb:" + path;
  const started = timingStarted;
  const cached = cacheGet(key);
  if (cached) return thumbResponse(cached, head, true, started, cached.thumbResult, cached.thumbOriginalBytes, cached.thumbResizeMs);
  let flight = thumbnailFlights.get(path);
  const shared = !!flight;
  if (!flight) {
    flight = buildThumbnail(path);
    thumbnailFlights.set(path, flight);
  }
  try {
    const {entry} = await flight;
    const cachedImage = {...entry.image, thumbResult: entry.result, thumbOriginalBytes: entry.originalBytes, thumbResizeMs: entry.resizeMs};
    cachePut(key, cachedImage, entry.result === "fallback-error" || entry.result === "fallback-unavailable" ? 60_000 : CACHE_TTL);
    return thumbResponse(entry.image, head, false, started, entry.result, entry.originalBytes, entry.resizeMs, shared);
  } finally {
    if (thumbnailFlights.get(path) === flight) thumbnailFlights.delete(path);
  }
}
async function handler(request) {
  const url = new URL(request.url);
  const head = request.method === "HEAD";
  if (request.method !== "GET" && !head) return reply("method_not_allowed", 405, head);
  if (url.pathname === "/health" && !url.search) return reply("ok", 200, head);
  const match = url.pathname.length <= 240 && !url.search && COVER_PATH.exec(url.pathname);
  if (!match) return reply("invalid_cover_path", 404, head);
  const token = process.env.COVER_TOKEN;
  if (typeof token !== "string" || !/^[a-zA-Z0-9_-]{32,128}$/.test(token)) return reply("worker_token_not_configured", 503, head);
  if (!credentialsMatch(request, token)) return reply("unauthorized", 401, head);
  const path = match[1];
  if (url.pathname.startsWith("/thumb/")) {
    try { return await handleThumbnail(path, head, performance.now()); }
    catch (error) {
      const code = error instanceof CoverError ? error.message : "worker_failed";
      const status = error instanceof CoverError ? error.status : 502;
      console.warn(`thumbnail_failed status=${status} code=${code}`);
      return reply(code, status, head);
    }
  }
  const timing = timingState();
  try {
    const {image, hit} = await loadOriginal(path, timing);
    return coverResponse(image, head, hit);
  } catch (error) {
    const status = error instanceof CoverError ? error.status : 502;
    return reply(error instanceof CoverError ? error.message : "worker_failed", status, head);
  }
}

export default handler;
export const config = {path: ["/health", "/cover/*", "/thumb/*"]};

