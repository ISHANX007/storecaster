// Loads storecaster.json (or builds a config from environment variables alone) and resolves
// secret references. Secrets never live in the file itself:
//   "clientSecret": "env:AMAZON_CLIENT_SECRET"   read from an environment variable
//   "serviceAccount": "file:play-key.json"       read from a file next to the config

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { registerSecret } from './log.js';
import { STORES } from './stores/index.js';

export const CONFIG_NAMES = ['storecaster.json', 'storecaster.jsonc', '.storecaster.json'];

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** JSON with // and /* comments and trailing commas allowed. */
export function parseJsonc(text, where = 'config') {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (inString) {
      out += c;
      if (c === '\\') {
        out += n ?? '';
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i += 1;
    } else if (c === '"') {
      inString = true;
      out += c;
      i += 1;
    } else if (c === '/' && n === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
    } else if (c === '/' && n === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
    } else {
      out += c;
      i += 1;
    }
  }
  out = out.replace(/,(\s*[}\]])/g, '$1');
  try {
    return JSON.parse(out);
  } catch (error) {
    throw new ConfigError(`${where} is not valid JSON: ${error.message}`);
  }
}

export function findConfig(cwd = process.cwd()) {
  for (const name of CONFIG_NAMES) {
    const p = path.join(cwd, name);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Resolve "env:NAME", "file:path" and "${NAME}" references. */
export function resolveRef(value, { env = process.env, baseDir = process.cwd(), secret = false, label = 'value' } = {}) {
  if (typeof value !== 'string') return value;
  let out = value;
  if (out.startsWith('env:')) {
    const name = out.slice(4).trim();
    out = env[name];
    if (out === undefined || out === '') return undefined;
  } else if (out.startsWith('file:')) {
    const file = path.resolve(baseDir, out.slice(5).trim());
    if (!existsSync(file)) throw new ConfigError(`${label}: file not found: ${file}`);
    out = readFileSync(file, 'utf8');
  } else {
    out = out.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => env[name] ?? '');
  }
  if (secret) registerSecret(out);
  return out;
}

function coerce(field, value, label, baseDir = process.cwd()) {
  if (value === undefined || value === null || value === '') return undefined;
  switch (field.type) {
    case 'boolean':
      if (typeof value === 'boolean') return value;
      if (/^(true|yes|1|y)$/i.test(String(value))) return true;
      if (/^(false|no|0|n)$/i.test(String(value))) return false;
      throw new ConfigError(`${label} must be true or false`);
    case 'number': {
      const n = Number(value);
      if (!Number.isFinite(n)) throw new ConfigError(`${label} must be a number`);
      return n;
    }
    case 'path':
      return path.resolve(baseDir, String(value));
    case 'enum':
      if (!field.values.includes(String(value))) throw new ConfigError(`${label} must be one of: ${field.values.join(', ')}`);
      return String(value);
    default:
      return typeof value === 'string' ? value : String(value);
  }
}

/** Resolve one store's settings against its field list. Returns { values, missing }. */
export function resolveStore(store, raw = {}, { env = process.env, baseDir = process.cwd(), useEnvDefaults = true } = {}) {
  const values = {};
  const missing = [];
  for (const [key, field] of Object.entries(store.fields)) {
    const label = `stores.${store.id}.${key}`;
    let value = raw[key];
    if (value === undefined && field.env && useEnvDefaults) value = env[field.env];
    value = resolveRef(value, { env, baseDir, secret: field.secret, label });
    value = coerce(field, value, label, baseDir);
    if (value === undefined && field.default !== undefined) value = field.default;
    if (value === undefined && field.required) missing.push(field.env ? `${key} (or ${field.env})` : key);
    values[key] = value;
  }
  for (const key of Object.keys(raw)) {
    if (key !== 'enabled' && !store.fields[key]) throw new ConfigError(`stores.${store.id}.${key} is not a known setting for ${store.name}`);
  }
  if (store.validate && missing.length === 0) {
    const problem = store.validate(values);
    if (problem) throw new ConfigError(`${store.name}: ${problem}`);
  }
  return { values, missing };
}

/**
 * Load the whole config.
 * @param {object} o { file, cwd, env, only: store ids named with --stores }
 */
export function loadConfig({ file, cwd = process.cwd(), env = process.env, only } = {}) {
  const configPath = file ? path.resolve(cwd, file) : findConfig(cwd);
  let raw = {};
  if (configPath) {
    if (!existsSync(configPath)) throw new ConfigError(`config file not found: ${configPath}`);
    raw = parseJsonc(readFileSync(configPath, 'utf8'), path.basename(configPath));
  }
  const baseDir = configPath ? path.dirname(configPath) : cwd;
  const app = raw.app || {};
  const stores = {};
  const rawStores = raw.stores || {};
  for (const key of Object.keys(rawStores)) {
    if (!STORES[key]) throw new ConfigError(`stores.${key} is not a supported store. Supported: ${Object.keys(STORES).join(', ')}`);
  }
  for (const store of Object.values(STORES)) {
    const section = rawStores[store.id];
    const listed = section !== undefined;
    if (listed && section.enabled === false) continue;
    // Without a config file, a store is used when all its required environment variables are set.
    if (configPath) {
      if (!listed) continue;
    } else {
      const required = Object.values(store.fields).filter((f) => f.required);
      if (!required.every((f) => f.env && env[f.env]) || (store.envReady && !store.envReady(env))) continue;
      // Some stores (GitHub Releases) have their variables set everywhere in CI; use them only when named.
      if (store.optIn && !(only || []).includes(store.id)) continue;
    }
    const { values, missing } = resolveStore(store, section || {}, { env, baseDir });
    stores[store.id] = { store, values, missing };
  }
  const bundletool = raw.bundletool
    ? {
        command: resolveRef(raw.bundletool.command, { env, baseDir }),
        keystore: raw.bundletool.keystore ? path.resolve(baseDir, resolveRef(raw.bundletool.keystore, { env, baseDir })) : undefined,
        keyAlias: resolveRef(raw.bundletool.keyAlias, { env, baseDir }),
        storePassword: resolveRef(raw.bundletool.storePassword, { env, baseDir, secret: true }),
        keyPassword: resolveRef(raw.bundletool.keyPassword, { env, baseDir, secret: true }),
      }
    : env.STORECASTER_BUNDLETOOL
      ? {
          command: env.STORECASTER_BUNDLETOOL,
          keystore: env.STORECASTER_KEYSTORE,
          keyAlias: env.STORECASTER_KEY_ALIAS,
          storePassword: resolveRef(env.STORECASTER_KEYSTORE_PASSWORD, { secret: true }),
          keyPassword: resolveRef(env.STORECASTER_KEY_PASSWORD, { secret: true }),
        }
      : null;
  return {
    path: configPath,
    baseDir,
    app: { name: app.name, packageName: app.packageName },
    artifacts: {
      aab: raw.artifacts?.aab ? path.resolve(baseDir, raw.artifacts.aab) : undefined,
      apk: raw.artifacts?.apk ? path.resolve(baseDir, raw.artifacts.apk) : undefined,
    },
    releaseNotes: raw.releaseNotes ? path.resolve(baseDir, raw.releaseNotes) : undefined,
    concurrency: Number(raw.concurrency) || 3,
    bundletool,
    stores,
  };
}
