// Small HTTP client on node:http / node:https with no dependencies.
// Streams files from disk (so a 300 MB bundle never sits in memory), builds multipart
// bodies with an exact Content-Length, retries transient failures with backoff and
// never puts tokens from URLs into error messages.

import http from 'node:http';
import https from 'node:https';
import { createReadStream, statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export class HttpError extends Error {
  constructor(message, { status, body, url, headers } = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
    this.url = url;
    this.headers = headers || {};
  }
}

const RETRY_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Remove query strings and Telegram bot tokens from a URL before it is shown anywhere. */
export function safeUrl(url) {
  return String(url).replace(/\/bot[^/]+\//, '/bot<token>/').split('?')[0];
}

const MIME = {
  '.apk': 'application/vnd.android.package-archive',
  '.aab': 'application/octet-stream',
  '.apks': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jks': 'application/octet-stream',
  '.keystore': 'application/octet-stream',
};
export const mimeFor = (file) => MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';

/**
 * Build a body description: { length, open() -> Readable | Buffer, contentType }.
 * open() is called once per attempt so retries resend the whole body.
 */
function buildBody({ json, form, file, raw, multipart }) {
  if (json !== undefined) {
    const buf = Buffer.from(JSON.stringify(json));
    return { length: buf.length, open: () => buf, contentType: 'application/json' };
  }
  if (form !== undefined) {
    const buf = Buffer.from(new URLSearchParams(form).toString());
    return { length: buf.length, open: () => buf, contentType: 'application/x-www-form-urlencoded' };
  }
  if (raw !== undefined) {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw));
    return { length: buf.length, open: () => buf, contentType: 'application/octet-stream' };
  }
  if (file !== undefined) {
    const size = statSync(file).size;
    return { length: size, open: () => createReadStream(file), contentType: mimeFor(file) };
  }
  if (multipart !== undefined) return buildMultipart(multipart);
  return null;
}

function buildMultipart(parts) {
  const boundary = `----storecaster${randomBytes(12).toString('hex')}`;
  const pieces = [];
  for (const part of parts) {
    if (part == null || part.value === undefined && part.file === undefined) continue;
    if (part.file !== undefined) {
      const filename = (part.filename || path.basename(part.file)).replace(/"/g, '');
      const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"; filename="${filename}"\r\n` +
          `Content-Type: ${part.contentType || mimeFor(part.file)}\r\n\r\n`,
      );
      pieces.push(head, { file: part.file, size: statSync(part.file).size }, Buffer.from('\r\n'));
    } else {
      pieces.push(
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"\r\n\r\n`),
        Buffer.from(String(part.value)),
        Buffer.from('\r\n'),
      );
    }
  }
  pieces.push(Buffer.from(`--${boundary}--\r\n`));
  const length = pieces.reduce((sum, p) => sum + (Buffer.isBuffer(p) ? p.length : p.size), 0);
  const open = () => {
    // Async generator streaming each piece in order.
    async function* gen() {
      for (const p of pieces) {
        if (Buffer.isBuffer(p)) yield p;
        else for await (const chunk of createReadStream(p.file)) yield chunk;
      }
    }
    return gen();
  };
  return { length, open, contentType: `multipart/form-data; boundary=${boundary}` };
}

function once(url, { method, headers, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'http:' ? http : https;
    const req = lib.request(
      target,
      { method, headers, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`)));
    req.on('error', reject);
    if (!body) return req.end();
    const payload = body.open();
    if (Buffer.isBuffer(payload)) return req.end(payload);
    (async () => {
      try {
        for await (const chunk of payload) {
          if (!req.write(chunk)) await new Promise((r) => req.once('drain', r));
        }
        req.end();
      } catch (error) {
        req.destroy(error);
      }
    })();
  });
}

function parse(buffer, headers) {
  const text = buffer.toString('utf8');
  if (!text) return { text, data: null };
  const type = String(headers['content-type'] || '');
  if (type.includes('json') || /^[\s]*[{[]/.test(text)) {
    try {
      return { text, data: JSON.parse(text) };
    } catch {
      /* not JSON after all */
    }
  }
  return { text, data: null };
}

export function errorMessageFrom(data, text) {
  if (!data) return (text || '').slice(0, 300).trim();
  return (
    data.error?.message ||
    data.error_description ||
    data.errorMsg ||
    data.resultMessage ||
    data.ret?.msg ||
    data.description ||
    data.message ||
    (typeof data.error === 'string' ? data.error : '') ||
    JSON.stringify(data).slice(0, 300)
  );
}

/**
 * Make a request.
 * @param {string} url
 * @param {object} o method, headers, query, json | form | file | raw | multipart, timeoutMs,
 *   retries, retryBaseMs, okStatus (array, default 2xx), throwOnError (default true)
 * @returns {Promise<{status:number, headers:object, data:any, text:string}>}
 */
export async function request(url, o = {}) {
  const {
    method = 'GET',
    headers = {},
    query,
    timeoutMs = 60_000,
    retries = 3,
    retryBaseMs = 1000,
    okStatus,
    throwOnError = true,
    userAgent = 'storecaster',
  } = o;
  let finalUrl = url;
  if (query) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    finalUrl = u.toString();
  }
  const body = buildBody(o);
  const finalHeaders = { 'user-agent': userAgent, accept: 'application/json', ...lower(headers) };
  if (body) {
    if (!finalHeaders['content-type']) finalHeaders['content-type'] = body.contentType;
    finalHeaders['content-length'] = String(body.length);
  } else if (['POST', 'PUT', 'PATCH'].includes(method)) {
    finalHeaders['content-length'] = '0';
  }
  // Uploads get more time: at least 10 minutes, or about 200 KB/s worth.
  const effectiveTimeout = body && body.length > 1_000_000 ? Math.max(timeoutMs, 600_000, (body.length / 200_000) * 1000) : timeoutMs;

  let attempt = 0;
  for (;;) {
    attempt += 1;
    let res;
    try {
      res = await once(finalUrl, { method, headers: finalHeaders, body, timeoutMs: effectiveTimeout });
    } catch (error) {
      if (attempt <= retries) {
        await sleep(retryBaseMs * 2 ** (attempt - 1));
        continue;
      }
      throw new HttpError(`Network error for ${method} ${safeUrl(finalUrl)}: ${error.message}`, { url: safeUrl(finalUrl) });
    }
    const { text, data } = parse(res.buffer, res.headers);
    const ok = okStatus ? okStatus.includes(res.status) : res.status >= 200 && res.status < 300;
    if (ok || !throwOnError) return { status: res.status, headers: res.headers, data, text };
    if (RETRY_STATUS.has(res.status) && attempt <= retries) {
      const retryAfter = Number(res.headers['retry-after']) || Number(data?.parameters?.retry_after) || 0;
      await sleep(retryAfter > 0 ? Math.min(retryAfter, 60) * 1000 : retryBaseMs * 2 ** (attempt - 1));
      continue;
    }
    throw new HttpError(`${method} ${safeUrl(finalUrl)} failed (${res.status}): ${errorMessageFrom(data, text)}`, {
      status: res.status,
      body: data ?? text,
      url: safeUrl(finalUrl),
      headers: res.headers,
    });
  }
}

function lower(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (v !== undefined && v !== null) out[k.toLowerCase()] = String(v);
  return out;
}

/** Create a request function with shared defaults (used to make tests fast). */
export function createHttp(defaults = {}) {
  const fn = (url, o = {}) => request(url, { ...defaults, ...o, headers: { ...(defaults.headers || {}), ...(o.headers || {}) } });
  fn.defaults = defaults;
  return fn;
}
