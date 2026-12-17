// Helpers shared by the store adapters.

import { HttpError } from '../http.js';

/** An error with a message written for people, not stack traces. */
export class StoreError extends Error {
  constructor(message, { hint, cause } = {}) {
    super(message);
    this.name = 'StoreError';
    this.hint = hint;
    if (cause) this.cause = cause;
  }
}

/** Fill {placeholders} from release info. Unknown names stay as they are. */
export function fillTemplate(template, vars) {
  return String(template).replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

export function templateVars(release) {
  return {
    appName: release.appName,
    packageName: release.info.packageName,
    versionName: release.info.versionName ?? String(release.info.versionCode),
    versionCode: release.info.versionCode,
    sha256: release.info.sha256,
    date: new Date().toISOString().slice(0, 10),
  };
}

/** Find every numeric versionCode in an unknown JSON shape (for stores with loose docs). */
export function collectVersionCodes(value, out = []) {
  if (Array.isArray(value)) for (const v of value) collectVersionCodes(v, out);
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (/^version_?code$/i.test(k) && /^\d+$/.test(String(v))) out.push(Number(v));
      else collectVersionCodes(v, out);
    }
  }
  return out;
}

export function collectFirst(value, keyRe) {
  if (Array.isArray(value)) {
    for (const v of value) {
      const r = collectFirst(v, keyRe);
      if (r !== undefined) return r;
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (keyRe.test(k) && (typeof v === 'string' || typeof v === 'number')) return v;
    }
    for (const v of Object.values(value)) {
      const r = collectFirst(v, keyRe);
      if (r !== undefined) return r;
    }
  }
  return undefined;
}

export const maxOf = (list) => (list.length ? Math.max(...list) : undefined);

/** Turn auth failures into one clear sentence. */
export function explainAuth(error, storeName, what) {
  if (error instanceof HttpError && (error.status === 401 || error.status === 403)) {
    return new StoreError(`${storeName} did not accept your ${what} (HTTP ${error.status}).`, {
      hint: 'Check that the credentials are copied whole and still active, and that they have access to this app.',
      cause: error,
    });
  }
  return error;
}

export const pct = (fraction) => `${Math.round(fraction * 1000) / 10}%`;
