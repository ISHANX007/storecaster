// Turn an .aab into one universal .apk for stores and channels that only take APKs
// (Amazon Appstore, GitHub Releases, Telegram). Uses Google's bundletool, which the user
// installs themselves; storecaster never downloads or runs anything they did not set up.

import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ZipFile } from './zip.js';

function run(cmd, args, { env, timeoutMs = 15 * 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        error.message = `${error.message}\n${String(stderr || stdout).trim().slice(-1500)}`;
        reject(error);
      } else resolve({ stdout, stderr });
    });
  });
}

/** Split a command string like `java -jar "/opt/bundle tool.jar"` into argv. */
export function splitCommand(command) {
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(command))) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/**
 * @param {string} aab path to the bundle
 * @param {object} o { command: 'bundletool' | 'java -jar bundletool.jar', signing: { keystore, storePassword, keyAlias, keyPassword }, outDir }
 * @returns {Promise<string>} path to universal APK
 */
export async function aabToUniversalApk(aab, { command, signing, outDir } = {}) {
  if (!command) {
    throw new Error(
      'This store needs an APK but you gave an AAB. Either pass an APK too (--apk), or install bundletool and set ' +
        '"bundletool": { "command": "java -jar /path/bundletool.jar" } plus your keystore in storecaster.json.',
    );
  }
  if (!signing?.keystore) throw new Error('bundletool needs your release keystore to sign the APK (bundletool.keystore in storecaster.json)');
  const work = mkdtempSync(path.join(os.tmpdir(), 'storecaster-'));
  const apks = path.join(work, 'universal.apks');
  const [cmd, ...pre] = splitCommand(command);
  const args = [
    ...pre,
    'build-apks',
    `--bundle=${aab}`,
    `--output=${apks}`,
    '--mode=universal',
    `--ks=${signing.keystore}`,
    `--ks-key-alias=${signing.keyAlias}`,
  ];
  // Passwords go through environment variables so they never show up in `ps`.
  const env = { ...process.env };
  if (signing.storePassword) {
    env.STORECASTER_KS_PASS = signing.storePassword;
    args.push('--ks-pass=env:STORECASTER_KS_PASS');
  }
  if (signing.keyPassword) {
    env.STORECASTER_KEY_PASS = signing.keyPassword;
    args.push('--key-pass=env:STORECASTER_KEY_PASS');
  }
  try {
    await run(cmd, args, { env });
    const zip = new ZipFile(apks);
    let universal;
    try {
      const name = zip.names().find((n) => n.endsWith('universal.apk')) || zip.names().find((n) => n.endsWith('.apk'));
      if (!name) throw new Error('bundletool did not produce a universal APK');
      universal = zip.read(name, { maxBytes: 4 * 1024 ** 3 });
    } finally {
      zip.close();
    }
    const target = path.join(outDir || path.dirname(aab), `${path.basename(aab, '.aab')}-universal.apk`);
    writeFileSync(target, universal);
    return target;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
