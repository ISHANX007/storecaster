// The orchestrator: read the files once, work out what each store gets, check versions,
// then publish to every store in parallel. One store failing never stops the others.

import path from 'node:path';
import { artifactProblems, inspectArtifact } from './artifact/inspect.js';
import { aabToUniversalApk } from './artifact/bundletool.js';
import { ConfigError } from './config.js';
import { createHttp } from './http.js';
import { redact, silentLogger } from './log.js';
import { loadNotes } from './notes.js';
import { storeId } from './stores/index.js';

export const STATES = ['published', 'in-review', 'draft', 'dry-run', 'skipped', 'failed'];
export const OK_STATES = new Set(['published', 'in-review', 'draft', 'dry-run', 'skipped']);
const DONE = new Set(['published', 'in-review']);

/** A shared http function. Tests make retries fast with STORECASTER_RETRY_BASE_MS. */
export function defaultHttp(env = process.env) {
  return createHttp({ retryBaseMs: Number(env.STORECASTER_RETRY_BASE_MS) || 1000 });
}

/** Turn --stores "play,amazon" into store ids, failing on names we don't know. */
export function parseStoreList(list) {
  if (!list) return undefined;
  const names = (Array.isArray(list) ? list : String(list).split(','))
    .map((s) => s.trim())
    .filter(Boolean);
  return names.map((n) => {
    const id = storeId(n);
    if (!id) throw new ConfigError(`unknown store "${n}". Try: play, amazon, samsung, huawei, indus, github, telegram`);
    return id;
  });
}

/** Choose the stores to use and fail early, with every missing setting named, if one is not set up. */
export function selectStores(config, only) {
  const chosen = [];
  const problems = [];
  const ids = only || Object.keys(config.stores);
  for (const id of ids) {
    const entry = config.stores[id];
    if (!entry) {
      problems.push(`${id}: not set up (add it to storecaster.json or set its environment variables; see "storecaster stores")`);
      continue;
    }
    if (entry.missing.length) problems.push(`${entry.store.name}: missing ${entry.missing.join(', ')}`);
    else chosen.push(entry);
  }
  if (problems.length) throw new ConfigError(`Some stores are not ready:\n  - ${problems.join('\n  - ')}`);
  if (!chosen.length) {
    throw new ConfigError('No stores are set up yet. Run "storecaster init" to make a storecaster.json, or set store environment variables (see "storecaster stores").');
  }
  return chosen;
}

/** Apply --track / --rollout / --draft to the stores they mean something for. */
export function applyOverrides(entries, { track, rollout, draft } = {}) {
  return entries.map((e) => {
    const values = { ...e.values };
    if (e.store.id === 'googlePlay') {
      if (track) values.track = track;
      if (rollout !== undefined) {
        const r = Number(rollout) > 1 ? Number(rollout) / 100 : Number(rollout);
        if (!(r > 0 && r <= 1)) throw new ConfigError('--rollout must be between 0 and 1, or a percent like 10');
        values.rollout = r;
      }
    }
    if (draft) {
      if ('draft' in e.store.fields) values.draft = true;
      if ('submit' in e.store.fields) values.submit = false;
    }
    return { ...e, values };
  });
}

/** Read and check the APK and/or AAB. */
export async function readArtifacts({ apk, aab }, config) {
  // Files named on the command line replace the ones in the config (both of them).
  const files = apk || aab ? { apk, aab } : { apk: config.artifacts.apk, aab: config.artifacts.aab };
  if (!files.apk && !files.aab) throw new ConfigError('Give the file to publish: --aab app-release.aab and/or --apk app-release.apk (or "artifacts" in storecaster.json).');
  const out = {};
  for (const kind of ['aab', 'apk']) {
    if (!files[kind]) continue;
    const file = path.resolve(files[kind]);
    const info = await inspectArtifact(file);
    if (info.kind !== kind) throw new ConfigError(`--${kind} expects a .${kind} file, got ${path.basename(file)}`);
    out[kind] = info;
  }
  if (out.apk && out.aab) {
    if (out.apk.packageName !== out.aab.packageName) {
      throw new ConfigError(`The APK (${out.apk.packageName}) and AAB (${out.aab.packageName}) are different apps.`);
    }
    if (out.apk.versionCode !== out.aab.versionCode) {
      throw new ConfigError(`The APK has versionCode ${out.apk.versionCode} but the AAB has ${out.aab.versionCode}; build both from the same version.`);
    }
  }
  const main = out.aab || out.apk;
  if (config.app.packageName && config.app.packageName !== main.packageName) {
    throw new ConfigError(`storecaster.json says the app is ${config.app.packageName}, but the file is ${main.packageName}.`);
  }
  return out;
}

/** Which file each store gets: its first accepted format we have, else an APK made from the AAB. */
export function planFormats(entries, artifacts, { bundletool } = {}) {
  return entries.map((e) => {
    for (const kind of e.store.accepts) {
      if (artifacts[kind] && (!e.store.canTake || e.store.canTake(e.values, kind))) return { ...e, kind, source: kind };
    }
    if (e.store.accepts.includes('apk') && artifacts.aab && bundletool?.command) return { ...e, kind: 'apk', source: 'converted' };
    const wants = e.store.accepts.filter((k) => !e.store.canTake || e.store.canTake(e.values, k)).map((k) => k.toUpperCase());
    return { ...e, kind: null, skipReason: `needs ${wants.join(' or ')}; give --apk too, or set up bundletool to make one from the AAB` };
  });
}

async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function makeCtx(entry, app, { http, log, dryRun, force, env }) {
  return {
    values: entry.values,
    app,
    http,
    log: log.child(entry.store.id),
    dryRun,
    force,
    cache: {},
    pollMs: Number(env.STORECASTER_POLL_MS) || undefined,
  };
}

function failure(entry, error, extra = {}) {
  return {
    store: entry.store.id,
    name: entry.store.name,
    state: 'failed',
    message: redact(error?.message || String(error)),
    hint: error?.hint ? redact(error.hint) : undefined,
    ...extra,
  };
}

/**
 * Publish one release everywhere.
 * @param {object} o config, apk, aab, notes, stores (ids), track, rollout, draft, dryRun, force,
 *   http, log, env, concurrency, previous (last run's report, to skip stores already done),
 *   onPlan(plan) -> Promise<boolean> (return false to stop)
 */
export async function publish(o) {
  const { config, dryRun = false, force = false, env = process.env } = o;
  const log = o.log || silentLogger;
  const http = o.http || defaultHttp(env);
  const artifacts = await readArtifacts(o, config);
  const main = artifacts.aab || artifacts.apk;

  const problems = [];
  for (const info of Object.values(artifacts)) for (const p of artifactProblems(info)) problems.push(`${info.fileName}: ${p}`);
  if (problems.length && !force) {
    throw new ConfigError(`Stopped before publishing:\n  - ${problems.join('\n  - ')}\n(use --force only if you are sure)`);
  }

  const notes = loadNotes(o.notes ?? config.releaseNotes, { cwd: config.baseDir });
  const entries = applyOverrides(selectStores(config, o.stores), o);
  const plan = planFormats(entries, artifacts, config);
  const app = {
    packageName: main.packageName,
    name: config.app.name || main.label || main.packageName.split('.').pop(),
  };
  const summary = { app, artifacts, plan, problems, dryRun, notes };
  if (o.onPlan && (await o.onPlan(summary)) === false) return { ...summary, results: [], cancelled: true, ok: false };

  // Convert the AAB once, only if a store needs it and we are really publishing.
  let converted;
  let convertError;
  if (plan.some((p) => p.source === 'converted')) {
    if (dryRun) converted = { ...artifacts.aab, kind: 'apk', fileName: `${path.basename(artifacts.aab.fileName, '.aab')}-universal.apk`, file: null };
    else {
      try {
        log.info('making a universal APK from the AAB with bundletool');
        const file = await aabToUniversalApk(artifacts.aab.file, { command: config.bundletool.command, signing: config.bundletool });
        converted = await inspectArtifact(file);
      } catch (error) {
        convertError = error;
      }
    }
  }

  const prevMain = o.previous?.artifacts?.aab || o.previous?.artifacts?.apk;
  const sameRelease = Boolean(o.previous && !o.previous.dryRun && prevMain && prevMain.sha256 === main.sha256);

  const started = Date.now();
  const results = await pool(plan, o.concurrency || config.concurrency || 3, async (entry) => {
    const t0 = Date.now();
    const base = { store: entry.store.id, name: entry.store.name };
    if (!entry.kind) return { ...base, state: 'skipped', message: entry.skipReason };
    const info = entry.source === 'converted' ? converted : artifacts[entry.kind];
    if (!info) return failure(entry, convertError || new Error('no file'), { format: 'apk' });
    const release = {
      file: info.file,
      fileName: info.fileName,
      kind: entry.kind,
      info,
      notes,
      appName: app.name,
    };
    const ctx = makeCtx(entry, app, { http, log, dryRun, force, env });
    // Running the same command twice must not post the same release twice.
    const before = sameRelease && o.previous.results.find((r) => r.store === entry.store.id && DONE.has(r.state));
    if (before && !force) {
      return { ...base, state: 'skipped', format: entry.kind, versionCode: info.versionCode, url: before.url, message: `already ${before.state === 'published' ? 'published' : 'sent'} in the last run (use --force to send again)`, ms: 0 };
    }
    try {
      // Version check first: never upload a file a store will refuse.
      let status;
      try {
        status = await entry.store.status(ctx);
      } catch (error) {
        if (dryRun) throw error;
        ctx.log.debug(`could not read status: ${error.message}`);
      }
      const highest = status?.highestVersionCode;
      if (highest !== undefined && !force) {
        if (highest === info.versionCode) {
          return { ...base, state: 'skipped', format: entry.kind, versionCode: info.versionCode, message: `already has versionCode ${highest}`, ms: Date.now() - t0 };
        }
        if (highest > info.versionCode) {
          return failure(
            entry,
            { message: `${entry.store.name} already has a newer versionCode (${highest}); this file is ${info.versionCode}`, hint: 'Bump versionCode in your build.' },
            { format: entry.kind, versionCode: info.versionCode, ms: Date.now() - t0 },
          );
        }
      }
      if (dryRun) {
        return {
          ...base,
          state: 'dry-run',
          format: entry.kind + (entry.source === 'converted' ? ' (from AAB)' : ''),
          versionCode: info.versionCode,
          message: `would ${entry.store.describe(ctx, release)}`,
          ms: Date.now() - t0,
        };
      }
      const r = await entry.store.publish(ctx, release);
      ctx.log.info(`${r.state}: ${r.message}`);
      return { ...base, format: entry.kind, ...r, message: redact(r.message || ''), ms: Date.now() - t0 };
    } catch (error) {
      ctx.log.error(redact(error.message));
      return failure(entry, error, { format: entry.kind, versionCode: info.versionCode, ms: Date.now() - t0 });
    }
  });

  return {
    ...summary,
    results,
    ms: Date.now() - started,
    ok: results.every((r) => OK_STATES.has(r.state)),
  };
}

/** Read every store's current state (live version, what is in review). */
export async function status({ config, stores, http, log = silentLogger, env = process.env }) {
  const entries = selectStores(config, stores);
  return pool(entries, config.concurrency || 3, async (entry) => {
    const ctx = makeCtx(entry, { packageName: config.app.packageName, name: config.app.name }, { http: http || defaultHttp(env), log, dryRun: true, force: false, env });
    try {
      return { store: entry.store.id, name: entry.store.name, ok: true, ...(await entry.store.status(ctx)) };
    } catch (error) {
      return { store: entry.store.id, name: entry.store.name, ok: false, message: redact(error.message), hint: error.hint };
    }
  });
}

/** Sign in to each store and check the app is there, without changing anything. */
export async function doctor({ config, stores, http, log = silentLogger, env = process.env }) {
  const entries = selectStores(config, stores);
  return pool(entries, config.concurrency || 3, async (entry) => {
    const ctx = makeCtx(entry, { packageName: config.app.packageName, name: config.app.name }, { http: http || defaultHttp(env), log, dryRun: true, force: false, env });
    try {
      return { store: entry.store.id, name: entry.store.name, ok: true, message: redact(await entry.store.check(ctx)) };
    } catch (error) {
      return { store: entry.store.id, name: entry.store.name, ok: false, message: redact(error.message), hint: error.hint ? redact(error.hint) : undefined };
    }
  });
}
