// Turning results into a terminal table, a JSON report (used by "storecaster retry"),
// a GitHub Actions job summary and step outputs.

import { appendFileSync, writeFileSync } from 'node:fs';
import { formatBytes } from './artifact/inspect.js';
import { VERSION } from './version.js';

const ICON = { published: '✓', 'in-review': '✓', draft: '◐', 'dry-run': '·', skipped: '–', failed: '✗' };
const COLOR = { published: 'green', 'in-review': 'green', draft: 'yellow', 'dry-run': 'blue', skipped: 'gray', failed: 'red' };
const LABEL = { published: 'live', 'in-review': 'sent for review', draft: 'draft saved', 'dry-run': 'dry run', skipped: 'skipped', failed: 'failed' };

const width = (s) => [...String(s)].length;
const pad = (s, n) => String(s) + ' '.repeat(Math.max(0, n - width(s)));

export const subjectText = (subject = {}) =>
  ['CN', 'O', 'C'].filter((k) => subject[k]).map((k) => `${k}=${subject[k]}`).join(', ') || 'unknown';

export function artifactLines(artifacts) {
  const lines = [];
  for (const info of Object.values(artifacts)) {
    lines.push(`${info.fileName}  ${formatBytes(info.size)}`);
    lines.push(`  ${info.packageName}  ${info.versionName ?? '?'} (versionCode ${info.versionCode})  minSdk ${info.minSdk ?? '?'}  targetSdk ${info.targetSdk ?? '?'}`);
    if (info.abis?.length) lines.push(`  ABIs: ${info.abis.join(', ')}`);
    if (info.modules) lines.push(`  modules: ${info.modules.join(', ')}`);
    const cert = info.signing?.certificate;
    if (cert) lines.push(`  signed (${info.signing.schemes.join(', ')}) by ${subjectText(cert.subject)}${cert.debug ? '  [DEBUG KEY]' : ''}`);
    else if (info.kind === 'apk') lines.push('  NOT SIGNED');
    if (cert) lines.push(`  cert SHA-256 ${cert.sha256}`);
    lines.push(`  SHA-256 ${info.sha256}`);
  }
  return lines;
}

/** Terminal table of results. */
export function resultsTable(results, paint = (_, t) => t) {
  const rows = results.map((r) => [
    paint(COLOR[r.state], `${ICON[r.state]} ${r.name}`),
    paint(COLOR[r.state], LABEL[r.state] || r.state),
    r.format ? String(r.format).toUpperCase().replace('(FROM AAB)', '(from AAB)') : '',
    r.message || '',
  ]);
  // Width without color codes.
  const plain = results.map((r) => [`${ICON[r.state]} ${r.name}`, LABEL[r.state] || r.state, r.format || '']);
  const w = [0, 1, 2].map((i) => Math.max(...plain.map((p) => width(p[i])), 0));
  const lines = rows.map((row, i) => `${row[0]}${' '.repeat(w[0] - width(plain[i][0]) + 2)}${row[1]}${' '.repeat(w[1] - width(plain[i][1]) + 2)}${pad(row[2], w[2] + 2)}${row[3]}`);
  const out = [];
  for (const [i, r] of results.entries()) {
    out.push(lines[i]);
    if (r.hint) out.push(`${' '.repeat(4)}↳ ${r.hint}`);
    if (r.url && r.state !== 'failed') out.push(`${' '.repeat(4)}${r.url}`);
  }
  return out.join('\n');
}

export function countStates(results) {
  const c = {};
  for (const r of results) c[r.state] = (c[r.state] || 0) + 1;
  return c;
}

export function summaryLine(outcome) {
  const c = countStates(outcome.results);
  const parts = [];
  const sent = (c.published || 0) + (c['in-review'] || 0);
  if (outcome.dryRun) parts.push(`${c['dry-run'] || 0} store(s) ready`);
  else if (sent) parts.push(`${sent} store(s) done`);
  if (c.draft) parts.push(`${c.draft} draft`);
  if (c.skipped) parts.push(`${c.skipped} skipped`);
  if (c.failed) parts.push(`${c.failed} failed`);
  return parts.join(', ') || 'nothing to do';
}

/** The JSON report: everything needed to understand (and retry) a run. Never holds secrets. */
export function toReport(outcome, { command = 'publish' } = {}) {
  const artifact = (i) =>
    i && {
      file: i.file,
      fileName: i.fileName,
      kind: i.kind,
      size: i.size,
      sha256: i.sha256,
      packageName: i.packageName,
      versionName: i.versionName,
      versionCode: i.versionCode,
      minSdk: i.minSdk,
      targetSdk: i.targetSdk,
      certificateSha256: i.signing?.certificate?.sha256,
    };
  return {
    tool: `storecaster ${VERSION}`,
    command,
    date: new Date().toISOString(),
    dryRun: Boolean(outcome.dryRun),
    ok: Boolean(outcome.ok),
    app: outcome.app,
    artifacts: { aab: artifact(outcome.artifacts?.aab), apk: artifact(outcome.artifacts?.apk) },
    results: outcome.results.map(({ store, name, state, format, versionCode, url, message, hint, ms }) => ({
      store,
      name,
      state,
      format,
      versionCode,
      url,
      message,
      hint,
      ms,
    })),
  };
}

export function writeReport(file, report) {
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
}

const mdEscape = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

/** Markdown for $GITHUB_STEP_SUMMARY. */
export function toMarkdown(report) {
  const a = report.artifacts.aab || report.artifacts.apk;
  const lines = [];
  lines.push(`### ${report.dryRun ? 'storecaster dry run' : 'storecaster release'}: ${mdEscape(report.app?.name)} ${mdEscape(a?.versionName)} (${a?.versionCode})`);
  lines.push('');
  lines.push('| Store | Result | File | Details |', '|---|---|---|---|');
  for (const r of report.results) {
    const details = [r.message, r.hint && `_${r.hint}_`, r.url && r.state !== 'failed' ? `[open](${r.url})` : ''].filter(Boolean).join(' ');
    lines.push(`| ${mdEscape(r.name)} | ${ICON[r.state]} ${LABEL[r.state] || r.state} | ${mdEscape(r.format || '')} | ${mdEscape(details)} |`);
  }
  lines.push('');
  if (a) lines.push(`\`${mdEscape(a.packageName)}\` · SHA-256 \`${a.sha256}\``);
  return `${lines.join('\n')}\n`;
}

/** Write the job summary and step outputs when running in GitHub Actions. */
export function writeGithubOutputs(report, { env = process.env, reportPath } = {}) {
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, toMarkdown(report));
  if (env.GITHUB_OUTPUT) {
    const pick = (fn) => report.results.filter(fn).map((r) => r.store).join(',');
    const out = [
      `ok=${report.ok}`,
      `published=${pick((r) => ['published', 'in-review', 'draft'].includes(r.state))}`,
      `failed=${pick((r) => r.state === 'failed')}`,
      `skipped=${pick((r) => r.state === 'skipped')}`,
    ];
    if (reportPath) out.push(`report=${reportPath}`);
    appendFileSync(env.GITHUB_OUTPUT, `${out.join('\n')}\n`);
  }
}
