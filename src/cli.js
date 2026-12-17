// Command line interface. Logs go to stderr, --json results to stdout.
// Exit codes: 0 all good, 1 at least one store failed, 2 config or usage error.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { inspectArtifact, artifactProblems } from './artifact/inspect.js';
import { ConfigError, loadConfig } from './config.js';
import { init } from './init.js';
import { createLogger, redact } from './log.js';
import { hasNotes } from './notes.js';
import { doctor, parseStoreList, publish, status } from './publish.js';
import { artifactLines, resultsTable, summaryLine, toReport, writeGithubOutputs, writeReport } from './report.js';
import { STORES } from './stores/index.js';
import { VERSION } from './version.js';

const HELP = `storecaster ${VERSION}: publish one Android release to every app store at once

Usage:
  storecaster publish [app.aab] [app.apk] [options]   Publish to every store that is set up
  storecaster publish --dry-run                       Check everything, upload nothing
  storecaster retry                                   Publish again only where the last run failed
  storecaster status                                  Live version and review state in each store
  storecaster doctor                                  Sign in to each store and check the setup
  storecaster inspect <file.apk|file.aab>             Show package, versions, signing, SHA-256
  storecaster init [--stores play,amazon]             Write a starter storecaster.json
  storecaster stores                                  Supported stores and their settings

Options:
  --aab <file> / --apk <file>   Files to publish (or put them in storecaster.json)
  --notes <dir|file|text>       Release notes: a folder (default.txt, hi-IN.txt...), a file, or text
  --stores <list>               Only these stores: play, amazon, samsung, huawei, indus, github, telegram
  --track <name>                Google Play track (production, beta, alpha, internal)
  --rollout <0-1 or %>          Google Play staged rollout, e.g. 0.1 or 10
  --draft                       Save drafts / don't submit for review anywhere
  --dry-run                     Do every check, sign in, but upload nothing
  -y, --yes                     Don't ask before publishing (needed in CI)
  --force                       Publish even if checks fail (debug build, lower versionCode...)
  --config <file>               Config file (default: ./storecaster.json)
  --report <file>               Where to save the run report (default: storecaster-report.json)
  --json                        Print the result as JSON on stdout
  -v, --version                 Print the version

Docs: https://github.com/ISHANX007/storecaster`;

const FLAGS = new Set(['dry-run', 'yes', 'force', 'json', 'draft', 'help', 'version', 'quiet', 'verbose']);
const SHORT = { y: 'yes', h: 'help', v: 'version', q: 'quiet' };

export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      args._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      let [key, value] = a.slice(2).split(/=(.*)/s, 2);
      if (FLAGS.has(key)) {
        args[key] = value === undefined ? true : !/^(false|no|0)$/i.test(value);
        continue;
      }
      if (value === undefined) {
        value = argv[++i];
        if (value === undefined) throw new ConfigError(`--${key} needs a value`);
      }
      args[key] = value;
    } else if (/^-[a-z]$/.test(a) && SHORT[a[1]]) {
      args[SHORT[a[1]]] = true;
    } else args._.push(a);
  }
  return args;
}

/** Find a release AAB/APK in a standard Gradle project when none is given. */
export function findDefaultArtifacts(cwd) {
  const found = {};
  const look = (dir, ext) => {
    const full = path.join(cwd, dir);
    if (!existsSync(full)) return undefined;
    const files = readdirSync(full)
      .filter((f) => f.endsWith(ext) && !/unsigned|debug/i.test(f))
      .map((f) => path.join(full, f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    return files[0];
  };
  found.aab = look('app/build/outputs/bundle/release', '.aab');
  found.apk = look('app/build/outputs/apk/release', '.apk');
  return found;
}

function fileArgs(args, cwd) {
  const out = { aab: args.aab, apk: args.apk };
  for (const p of args._) {
    if (/\.aab$/i.test(p)) out.aab = p;
    else if (/\.apk$/i.test(p)) out.apk = p;
    else throw new ConfigError(`don't know what to do with "${p}" (expected a .aab or .apk file)`);
  }
  for (const k of ['aab', 'apk']) if (out[k]) out[k] = path.resolve(cwd, out[k]);
  return out;
}

async function confirm(question, io) {
  const rl = createInterface({ input: io.stdin, output: io.stderr });
  const answer = await new Promise((resolve) => rl.question(question, resolve));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

function printPlan(summary, log, out) {
  out(artifactLines(summary.artifacts).join('\n'));
  if (summary.problems.length) for (const p of summary.problems) log.warn(p);
  if (!hasNotes(summary.notes)) log.warn('no release notes given (--notes); stores will show none, Amazon gets its default line');
  out('');
  for (const p of summary.plan) {
    const what = p.kind ? `${p.kind.toUpperCase()}${p.source === 'converted' ? ' (made from the AAB)' : ''}` : `skip: ${p.skipReason}`;
    out(`  ${p.store.name.padEnd(22)} ${what}`);
  }
  out('');
}

async function cmdPublish(args, io, { retry = false } = {}) {
  const { cwd, env, log } = io;
  const out = (s) => io.stderr.write(`${s}\n`);
  const reportPath = path.resolve(cwd, args.report || 'storecaster-report.json');
  let only = parseStoreList(args.stores);
  let files = fileArgs(args, cwd);

  let last = null;
  if (existsSync(reportPath)) {
    try {
      last = JSON.parse(readFileSync(reportPath, 'utf8'));
    } catch {
      log.warn(`ignoring unreadable report ${reportPath}`);
    }
  }
  if (retry) {
    if (!last) throw new ConfigError(`no report found at ${reportPath}; run "storecaster publish" first`);
    if (last.dryRun) throw new ConfigError('the last run was a dry run; run "storecaster publish" to publish');
    const failed = last.results.filter((r) => r.state === 'failed').map((r) => r.store);
    if (!failed.length) {
      out('Nothing to retry: no store failed in the last run.');
      return 0;
    }
    only = only ? only.filter((s) => failed.includes(s)) : failed;
    if (!files.aab && !files.apk) files = { aab: last.artifacts?.aab?.file, apk: last.artifacts?.apk?.file };
    out(`Retrying: ${failed.map((id) => STORES[id]?.name || id).join(', ')}`);
  }

  const config = loadConfig({ file: args.config, cwd, env, only });
  if (!files.aab && !files.apk && !config.artifacts.aab && !config.artifacts.apk) {
    files = findDefaultArtifacts(cwd);
    if (files.aab || files.apk) log.info(`using ${[files.aab, files.apk].filter(Boolean).map((f) => path.relative(cwd, f)).join(' and ')}`);
  }
  const interactive = Boolean(io.stdin.isTTY) && !args.json;
  if (!args['dry-run'] && !args.yes && !interactive) {
    throw new ConfigError('refusing to publish without a prompt: add --yes (or -y) in scripts and CI, or try --dry-run first');
  }

  const outcome = await publish({
    config,
    ...files,
    notes: args.notes,
    stores: only,
    track: args.track,
    rollout: args.rollout,
    draft: args.draft,
    dryRun: Boolean(args['dry-run']),
    force: Boolean(args.force),
    log,
    env,
    http: io.http,
    previous: last,
    onPlan: async (summary) => {
      if (!args.json) printPlan(summary, log, out);
      if (args['dry-run'] || args.yes) return true;
      const n = summary.plan.filter((p) => p.kind).length;
      const v = (summary.artifacts.aab || summary.artifacts.apk).versionName;
      return confirm(`Publish ${summary.app.name} ${v} to ${n} store(s)? [y/N] `, io);
    },
  });
  if (outcome.cancelled) {
    out('Cancelled. Nothing was uploaded.');
    return 0;
  }

  if (retry && last) {
    // Keep the stores that were fine last time in the report, replace the retried ones.
    const fresh = new Map(outcome.results.map((r) => [r.store, r]));
    const merged = last.results.map((r) => fresh.get(r.store) || r);
    for (const r of outcome.results) if (!merged.includes(r)) merged.push(r);
    outcome.results = merged;
    outcome.ok = merged.every((r) => r.state !== 'failed');
  }
  const report = toReport(outcome, { command: retry ? 'retry' : 'publish' });
  writeReport(reportPath, report);
  writeGithubOutputs(report, { env, reportPath });
  if (args.json) io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    out(resultsTable(outcome.results, log.paint));
    out('');
    out(`${outcome.ok ? '✓' : '✗'} ${summaryLine(outcome)}${outcome.ms ? ` in ${Math.round(outcome.ms / 100) / 10}s` : ''}. Report: ${path.relative(cwd, reportPath) || reportPath}`);
    if (!outcome.ok) out('Fix the problem above, then run "storecaster retry" to publish only where it failed.');
  }
  return outcome.ok ? 0 : 1;
}

async function resolvePackage(args, io, config) {
  if (config.app.packageName) return;
  const files = fileArgs(args, io.cwd);
  const f = files.aab || files.apk || config.artifacts.aab || config.artifacts.apk || Object.values(findDefaultArtifacts(io.cwd)).find(Boolean);
  if (f && existsSync(f)) {
    const info = await inspectArtifact(f);
    config.app.packageName = info.packageName;
    config.app.name = config.app.name || info.label;
  }
  if (!config.app.packageName && Object.keys(config.stores).some((id) => ['googlePlay', 'huawei', 'indus'].includes(id))) {
    throw new ConfigError('set app.packageName in storecaster.json (or pass the --aab/--apk file) so stores can find the app');
  }
}

async function cmdStatus(args, io, which) {
  const only = parseStoreList(args.stores);
  const config = loadConfig({ file: args.config, cwd: io.cwd, env: io.env, only });
  await resolvePackage(args, io, config);
  const fn = which === 'doctor' ? doctor : status;
  const rows = await fn({ config, stores: only, http: io.http, log: io.log, env: io.env });
  if (args.json) {
    io.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  } else {
    const p = io.log.paint;
    for (const r of rows) {
      if (!r.ok) {
        io.stderr.write(`${p('red', '✗')} ${r.name.padEnd(22)} ${r.message}\n`);
        if (r.hint) io.stderr.write(`    ↳ ${r.hint}\n`);
        continue;
      }
      let detail = r.message || r.note || '';
      if (which !== 'doctor') {
        const bits = [];
        if (r.live) {
          const name = String(r.live.versionName ?? '');
          const code = r.live.versionCode && !name.includes(`(${r.live.versionCode})`) ? ` (${r.live.versionCode})` : '';
          bits.push(`live ${name}${code}`.replace('  ', ' '));
        }
        if (r.pending) bits.push(`${r.pending.state}${r.pending.versionCode ? ` ${r.pending.versionCode}` : ''}`);
        if (r.note) bits.push(r.note);
        detail = bits.join(' · ');
      }
      io.stderr.write(`${p('green', '✓')} ${r.name.padEnd(22)} ${detail}\n`);
    }
  }
  return rows.every((r) => r.ok) ? 0 : 1;
}

async function cmdInspect(args, io) {
  if (!args._.length) throw new ConfigError('usage: storecaster inspect <file.apk|file.aab> ...');
  let bad = false;
  const all = [];
  for (const f of args._) {
    const info = await inspectArtifact(path.resolve(io.cwd, f));
    const problems = artifactProblems(info);
    if (problems.length) bad = true;
    all.push({ ...info, problems });
    if (!args.json) {
      io.stdout.write(`${artifactLines({ x: info }).join('\n')}\n`);
      if (info.permissions?.length) io.stdout.write(`  permissions: ${info.permissions.map((x) => x.replace('android.permission.', '')).join(', ')}\n`);
      for (const pr of problems) io.stdout.write(`  ${io.log.paint('yellow', '!')} ${pr}\n`);
    }
  }
  if (args.json) io.stdout.write(`${JSON.stringify(all.length === 1 ? all[0] : all, null, 2)}\n`);
  return bad ? 1 : 0;
}

function cmdStores(args, io) {
  const rows = Object.values(STORES).map((s) => ({
    id: s.id,
    name: s.name,
    accepts: s.accepts,
    settings: Object.entries(s.fields).map(([key, f]) => ({ key, env: f.env, required: Boolean(f.required), secret: Boolean(f.secret), default: f.default })),
    ready: Object.values(s.fields)
      .filter((f) => f.required)
      .every((f) => io.env[f.env]) && (!s.envReady || s.envReady(io.env)),
  }));
  if (args.json) {
    io.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
    return 0;
  }
  for (const r of rows) {
    io.stdout.write(`${r.ready ? '●' : '○'} ${r.name} (${r.id}), takes ${r.accepts.map((a) => a.toUpperCase()).join(' or ')}\n`);
    for (const s of r.settings) {
      if (!s.env) continue;
      io.stdout.write(`    ${s.env.padEnd(28)} ${s.required ? 'required' : 'optional'}${io.env[s.env] ? ' (set)' : ''}\n`);
    }
  }
  io.stdout.write('\n● = environment variables found. Details: docs/stores.md\n');
  return 0;
}

function cmdInit(args, io) {
  const stores = parseStoreList(args.stores);
  const written = init({ cwd: io.cwd, stores, force: Boolean(args.force), packageName: args.package, appName: args.name });
  for (const f of written) io.stderr.write(`created ${path.relative(io.cwd, f)}\n`);
  io.stderr.write('Next: put each store key in an environment variable (see docs/stores.md), then run "storecaster doctor".\n');
  return 0;
}

/**
 * Run the CLI. Returns the exit code instead of exiting (so it can be tested).
 * @param {string[]} argv
 * @param {object} io { stdout, stderr, stdin, env, cwd, http }
 */
export async function main(argv, io = {}) {
  io = {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    env: process.env,
    cwd: process.cwd(),
    ...io,
  };
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    io.stderr.write(`storecaster: ${error.message}\n`);
    return 2;
  }
  io.log = createLogger({ stream: io.stderr, level: args.quiet ? 'warn' : args.verbose ? 'debug' : io.env.STORECASTER_LOG_LEVEL || 'info', color: io.env.NO_COLOR ? false : undefined });
  if (args.version) {
    io.stdout.write(`${VERSION}\n`);
    return 0;
  }
  const command = args._.shift();
  if (!command || args.help || command === 'help') {
    io.stdout.write(`${HELP}\n`);
    return command || args.help ? 0 : 2;
  }
  try {
    switch (command) {
      case 'publish':
        return await cmdPublish(args, io);
      case 'retry':
        return await cmdPublish(args, io, { retry: true });
      case 'status':
        return await cmdStatus(args, io, 'status');
      case 'doctor':
        return await cmdStatus(args, io, 'doctor');
      case 'inspect':
        return await cmdInspect(args, io);
      case 'stores':
        return cmdStores(args, io);
      case 'init':
        return cmdInit(args, io);
      default:
        io.stderr.write(`storecaster: unknown command "${command}". Run "storecaster help".\n`);
        return 2;
    }
  } catch (error) {
    const expected = error instanceof ConfigError || /storecaster reads|is it really|no AndroidManifest|not a zip|ZIP/i.test(error.message) || error.code === 'ENOENT';
    io.stderr.write(`${io.log.paint('red', '✗')} ${redact(error.message)}\n`);
    if (!expected && args.verbose) io.stderr.write(`${redact(error.stack || '')}\n`);
    return expected ? 2 : 1;
  }
}
