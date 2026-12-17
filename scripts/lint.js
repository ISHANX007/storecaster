#!/usr/bin/env node
// Zero-dependency checks: every JS file parses, versions match, no stray debug code or secrets.

import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.git')) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

const files = walk(root);
const js = files.filter((f) => f.endsWith('.js'));
for (const file of js) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (error) {
    problems.push(`${path.relative(root, file)} does not parse:\n${error.stderr}`);
  }
  const text = readFileSync(file, 'utf8');
  const rel = path.relative(root, file);
  if (rel !== path.join('scripts', 'lint.js')) {
    if (/^\s*debugger;?\s*$/m.test(text)) problems.push(`${rel}: remove the debugger statement`);
    if (/\b(it|test|describe)\.only\(/.test(text)) problems.push(`${rel}: remove .only`);
  }
  if (rel.startsWith('src') && /console\.log\(/.test(text)) problems.push(`${rel}: use the logger, not console.log`);
}

for (const file of files) {
  if (!/\.(js|json|md|yml|sh)$/.test(file) && !/Dockerfile$/.test(file)) continue;
  const text = readFileSync(file, 'utf8');
  const rel = path.relative(root, file);
  if (/-----BEGIN [A-Z ]*PRIVATE KEY-----\r?\n[A-Za-z0-9+/=]{40,}/.test(text)) problems.push(`${rel}: contains a private key`);
  if (/\b\d{8,10}:AA[A-Za-z0-9_-]{30,}\b/.test(text) && !rel.startsWith('test')) problems.push(`${rel}: looks like it contains a Telegram bot token`);
  if (text.length && !text.endsWith('\n')) problems.push(`${rel}: file should end with a newline`);
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const versionFile = readFileSync(path.join(root, 'src/version.js'), 'utf8');
if (!versionFile.includes(`'${pkg.version}'`)) problems.push(`src/version.js does not match package.json version ${pkg.version}`);
if (Object.keys(pkg.dependencies || {}).length) problems.push('storecaster has no runtime dependencies on purpose; please discuss before adding one');

if (problems.length) {
  console.error(problems.map((p) => `✗ ${p}`).join('\n'));
  process.exit(1);
}
console.log(`✓ ${js.length} JavaScript files parse, versions match, nothing suspicious found.`);
