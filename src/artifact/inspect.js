// Read everything storecaster needs from an APK or AAB: package name, version code and name,
// SDK levels, permissions, native ABIs, signing certificate and a SHA-256 of the file.

import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import path from 'node:path';
import { parseAxml } from './axml.js';
import { parseProtoXml } from './proto.js';
import { readSigning } from './signing.js';
import { ZipFile } from './zip.js';

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file)
      .on('data', (c) => hash.update(c))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

function toInt(v) {
  if (typeof v === 'number') return v;
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) return Number(v.trim());
  if (typeof v === 'string' && /^0x[0-9a-f]+$/i.test(v.trim())) return Number.parseInt(v.trim(), 16);
  return undefined;
}

function manifestFacts(manifest) {
  const usesSdk = manifest.children.find((c) => c.name === 'uses-sdk')?.attrs || {};
  const app = manifest.children.find((c) => c.name === 'application')?.attrs || {};
  const permissions = manifest.children
    .filter((c) => c.name === 'uses-permission' || c.name === 'uses-permission-sdk-23')
    .map((c) => c.attrs.name)
    .filter(Boolean);
  return {
    packageName: manifest.attrs.package,
    versionCode: toInt(manifest.attrs.versionCode),
    versionName: manifest.attrs.versionName !== undefined ? String(manifest.attrs.versionName) : undefined,
    minSdk: toInt(usesSdk.minSdkVersion) ?? 1,
    targetSdk: toInt(usesSdk.targetSdkVersion) ?? toInt(usesSdk.minSdkVersion),
    debuggable: app.debuggable === true || app.debuggable === 'true',
    label: typeof app.label === 'string' && !app.label.startsWith('@') ? app.label : undefined,
    permissions: [...new Set(permissions)].sort(),
  };
}

export function kindOf(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.aab') return 'aab';
  if (ext === '.apk') return 'apk';
  return null;
}

/**
 * Inspect an .apk or .aab file.
 * @returns {Promise<object>}
 */
export async function inspectArtifact(file) {
  const kind = kindOf(file);
  if (!kind) throw new Error(`${path.basename(file)}: storecaster reads .apk and .aab files only`);
  const size = statSync(file).size;
  const zip = new ZipFile(file);
  let facts;
  let abis;
  let signing;
  try {
    const names = zip.names();
    if (kind === 'apk') {
      if (!zip.has('AndroidManifest.xml')) throw new Error(`${path.basename(file)} has no AndroidManifest.xml (is it really an APK?)`);
      facts = manifestFacts(parseAxml(zip.read('AndroidManifest.xml')));
      abis = [...new Set(names.filter((n) => /^lib\/[^/]+\/[^/]+\.so$/.test(n)).map((n) => n.split('/')[1]))];
    } else {
      if (!zip.has('base/manifest/AndroidManifest.xml')) throw new Error(`${path.basename(file)} has no base/manifest/AndroidManifest.xml (is it really an app bundle?)`);
      facts = manifestFacts(parseProtoXml(zip.read('base/manifest/AndroidManifest.xml')));
      abis = [...new Set(names.filter((n) => /^[^/]+\/lib\/[^/]+\/[^/]+\.so$/.test(n)).map((n) => n.split('/')[2]))];
      facts.modules = [...new Set(names.filter((n) => /^[^/]+\/manifest\/AndroidManifest\.xml$/.test(n)).map((n) => n.split('/')[0]))];
    }
    signing = readSigning(zip);
  } finally {
    zip.close();
  }
  return {
    file: path.resolve(file),
    fileName: path.basename(file),
    kind,
    size,
    sha256: await sha256File(file),
    ...facts,
    abis: abis.sort(),
    signing,
  };
}

/** Problems that would make stores refuse this file. */
export function artifactProblems(info) {
  const problems = [];
  if (!info.packageName) problems.push('the manifest has no package name');
  if (!Number.isInteger(info.versionCode) || info.versionCode < 1) problems.push('the manifest has no valid versionCode');
  if (info.debuggable) problems.push('the build is debuggable (android:debuggable="true"); stores reject debug builds');
  if (info.signing?.certificate?.debug) problems.push('it is signed with the Android debug key; stores reject debug-signed builds');
  if (!info.signing?.certificate && info.kind === 'apk') problems.push('the APK is not signed');
  return problems;
}

export const formatBytes = (n) => {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
};
