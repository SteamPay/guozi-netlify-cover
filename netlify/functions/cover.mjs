import { webcrypto } from "node:crypto";
const CDN = "https://new2.adjykj.com";
const IMAGE_REFERER = "https://rxcqo.dfyywnzli.cc/";
const PROTOCOL_PATH = "/static/web/js/plugins/crypto-image-protocol.js";
const PERMANENT_CONFIG = {name: "permanent", url: "https://huangguoai.com" + PROTOCOL_PATH, timeout: 2500};
const PREVIOUS_CONFIG = {name: "previous", url: new URL(PROTOCOL_PATH, IMAGE_REFERER).href, timeout: 8000};
const COVER_PATH = /^\/cover(\/upload_01\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:jpe?g|png|bmp)\.webp)$/i;
const MAX_BYTES = 2 * 1024 * 1024;
const encoder = new TextEncoder();
const protocolCache = new Map();
let retryPermanentAt = 0;

class CoverError extends Error {
  constructor(code, status = 502) {
    super(code);
    this.status = status;
  }
}
function reply(code, status, head = false) {
  return new Response(head ? null : `${code}\n`, {
    status, headers: {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Netlify-CDN-Cache-Control": "no-store"},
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
async function getBytes(url, limit, mode, timeout = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let reader;
  try {
    const headers = mode === "config"
      ? {Accept: "application/javascript,text/javascript", "User-Agent": "Mozilla/5.0"}
      : {Accept: "image/webp,image/*,application/octet-stream", Referer: IMAGE_REFERER, "User-Agent": "Mozilla/5.0"};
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
    const parts = [];
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        controller.abort();
        throw new CoverError(`${mode}_too_large`, mode === "image" ? 413 : 502);
      }
      parts.push(value);
    }
    if (total === 0) throw new CoverError(`${mode}_empty`);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const part of parts) { out.set(part, pos); pos += part.byteLength; }
    return out;
  } catch (error) {
    if (error instanceof CoverError) throw error;
    throw new CoverError(`${mode}_unreachable`);
  } finally {
    clearTimeout(timer);
    if (reader) { try { reader.releaseLock(); } catch {} }
  }
}
async function getProtocol(upstream) {
  const cached = protocolCache.get(upstream.name);
  if (cached && cached.until > Date.now()) return cached;
  const source = new TextDecoder().decode(await getBytes(upstream.url, 8192, "config", upstream.timeout));
  const match = /CryptoImageProtocol\s*=\s*Object\.freeze\(\s*(\{[\s\S]*?\})\s*\)/.exec(source);
  if (!match) throw new CoverError("config_format_changed");
  let data;
  try { data = JSON.parse(match[1]); } catch { throw new CoverError("config_not_json"); }
  if (data.decryptEnabled !== true || typeof data.decryptKey !== "string" || typeof data.decryptIV !== "string") throw new CoverError("config_unsupported");
  const bytes = encoder.encode(data.decryptKey), iv = encoder.encode(data.decryptIV);
  if (![16, 24, 32].includes(bytes.length) || iv.length !== 16) throw new CoverError("config_bad_aes_parameters");
  const key = await webcrypto.subtle.importKey("raw", bytes, "AES-CBC", false, ["encrypt", "decrypt"]);
  const protocol = {key, iv, until: Date.now() + 300_000};
  protocolCache.set(upstream.name, protocol);
  return protocol;
}
function validWebp(bytes) {
  if (bytes.length < 20) return null;
  if (bytes[0] !== 82 || bytes[1] !== 73 || bytes[2] !== 70 || bytes[3] !== 70 ||
      bytes[8] !== 87 || bytes[9] !== 69 || bytes[10] !== 66 || bytes[11] !== 80) return null;
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(4, true) + 8;
  return len >= 20 && len <= bytes.byteLength ? bytes.subarray(0, len) : null;
}
function detectCover(bytes) {
  const webp = validWebp(bytes);
  if (webp) return {bytes: webp, mime: "image/webp"};
  if (bytes.length < 16 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) return null;
  // The decrypted stream can retain the final AES block's padding bytes.
  const min = Math.max(3, bytes.length - 18);
  for (let i = bytes.length - 2; i >= min; i--) {
    if (bytes[i] === 255 && bytes[i + 1] === 217) {
      return {bytes: bytes.subarray(0, i + 2), mime: "image/jpeg"};
    }
  }
  return null;
}
async function measureCoverStage(timing, name, run) {
  const start = performance.now();
  try { return await run(); }
  finally { timing[name] += performance.now() - start; }
}

async function decryptCover(bytes, timing) {
  const plain = detectCover(bytes);
  if (plain) return plain;
  if (bytes.length < 16 || bytes.length % 16 !== 0) throw new CoverError("image_unexpected_cipher_length");
  const sources = Date.now() >= retryPermanentAt ? [PERMANENT_CONFIG, PREVIOUS_CONFIG] : [PREVIOUS_CONFIG];
  let lastError;
  for (const upstream of sources) {
    let protocol;
    try {
      protocol = await measureCoverStage(timing, "config", () => getProtocol(upstream));
    } catch (error) {
      // Back off in this instance if the permanent endpoint is unreachable or malformed.
      if (upstream === PERMANENT_CONFIG) retryPermanentAt = Date.now() + 60_000;
      lastError = error;
      continue;
    }
    try {
      const image = await measureCoverStage(timing, "decrypt", () => decryptWithProtocol(bytes, protocol));
      timing.configSource = upstream.name;
      return image;
    } catch (error) {
      // A well-formed configuration may not match this CDN object. Try the previous one.
      lastError = error;
    }
  }
  throw lastError;
}

async function decryptWithProtocol(bytes, {key, iv}) {
  let decoded;
  try {
    // Web Crypto requires PKCS#7. Encrypt empty input with the last ciphertext block as IV
    // to create one genuine padding block, then append it solely for the decrypt call.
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
const THUMB_TARGET_BYTES = 60 * 1024;
const THUMB_MAX_INPUT_PIXELS = 12_000_000;
const THUMB_PRESETS = [[480, 65], [400, 52], [320, 45]];

async function mobileCover(image) {
  if (image.bytes.byteLength <= THUMB_TARGET_BYTES) return image;
  try {
    // A packaging or decoder failure must not break otherwise working covers.
    const {default: sharp} = await import("sharp");
    const source = sharp(image.bytes, {limitInputPixels: THUMB_MAX_INPUT_PIXELS});
    let smallest = image;
    for (const [edge, quality] of THUMB_PRESETS) {
      const bytes = await source.clone().autoOrient()
        .resize({width: edge, height: edge, fit: "inside", withoutEnlargement: true})
        .webp({quality, effort: 2}).toBuffer();
      if (bytes.byteLength < smallest.bytes.byteLength) {
        smallest = {bytes, mime: "image/webp", thumbnail: true};
        if (bytes.byteLength <= THUMB_TARGET_BYTES) break;
      }
    }
    return smallest;
  } catch {
    console.warn("cover_thumbnail_fallback");
    return image;
  }
}

// Netlify's CDN must not cache a token-protected function response publicly.
const coverCache = new Map();
const COVER_CACHE_BYTES = 8 * 1024 * 1024;
let coverCacheSize = 0;
function removeCover(key) {
  const existing = coverCache.get(key);
  if (existing) coverCacheSize -= existing.image.bytes.byteLength;
  coverCache.delete(key);
}
function cachedCover(key) {
  const entry = coverCache.get(key);
  if (!entry) return null;
  if (entry.until <= Date.now()) { removeCover(key); return null; }
  coverCache.delete(key);
  coverCache.set(key, entry);
  return entry.image;
}
function rememberCover(key, image) {
  removeCover(key);
  while (coverCache.size && (coverCache.size >= 32 || coverCacheSize + image.bytes.byteLength > COVER_CACHE_BYTES)) {
    removeCover(coverCache.keys().next().value);
  }
  if (image.bytes.byteLength > COVER_CACHE_BYTES) return;
  coverCache.set(key, {image, until: Date.now() + 900_000});
  coverCacheSize += image.bytes.byteLength;
}
function netlifyImageResponse(image, head, hit, timing) {
  const stages = {app: performance.now() - timing.start, image: timing.image,
    config: timing.config, decrypt: timing.decrypt, resize: timing.resize};
  const serverTiming = Object.entries(stages)
    .map(([name, ms]) => `cover_${name};dur=${ms.toFixed(1)}`).join(', ');
  return new Response(head ? null : image.bytes, {headers:{
    "Content-Type":image.mime,
    "Content-Length":String(image.bytes.byteLength),
    "Cache-Control":"private, max-age=300",
    "Netlify-CDN-Cache-Control":"no-store",
    "Vary":"Authorization",
    "X-Cover-Cache":hit ? "HIT" : "MISS",
    "X-Cover-Variant":image.thumbnail ? "thumbnail" : "original",
    "X-Cover-Config-Source":image.configSource || "none",
    "Server-Timing":serverTiming,
    "X-Cover-Timing":serverTiming,
    "X-Content-Type-Options":"nosniff",
  }});
}
async function handleCover(request, token) {
  const start = performance.now();
  const url = new URL(request.url), head = request.method === "HEAD";
  if (request.method !== "GET" && !head) return reply("method_not_allowed", 405, head);
  if (url.pathname === "/health" && !url.search) return reply("ok", 200, head);
  const path = url.pathname.length <= 240 && !url.search && COVER_PATH.exec(url.pathname);
  if (!path) return reply("invalid_cover_path", 404, head);
  if (typeof token !== "string" || !/^[a-zA-Z0-9_-]{32,128}$/.test(token)) return reply("worker_token_not_configured", 503, head);
  if (!credentialsMatch(request, token)) return reply("unauthorized", 401, head);
  try {
    const timing = {start, image: 0, config: 0, decrypt: 0, resize: 0};
    const key = path[1], cached = cachedCover(key);
    if (cached) return netlifyImageResponse(cached, head, true, timing);
    const bytes = await measureCoverStage(timing, "image", () => getBytes(CDN + key, MAX_BYTES, "image"));
    const decoded = await decryptCover(bytes, timing);
    const image = await measureCoverStage(timing, "resize", () => mobileCover(decoded));
    image.configSource = timing.configSource;
    rememberCover(key, image);
    return netlifyImageResponse(image, head, false, timing);
  } catch (error) {
    const code = error instanceof CoverError ? error.message : "worker_failed";
    const status = error instanceof CoverError ? error.status : 502;
    const typeNote = error instanceof CoverError && error.upstreamType ? ` upstream_type=${error.upstreamType}` : "";
    console.warn(`cover_failed status=${status} code=${code}${typeNote}`);
    return reply(code, status, head);
  }
}
export default async function handler(request) {
  return handleCover(request, process.env.COVER_TOKEN);
}
export const config = {path: ["/health", "/cover/*"]};
