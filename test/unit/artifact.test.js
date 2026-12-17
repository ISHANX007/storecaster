import { test } from 'node:test';
import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { inspectArtifact, artifactProblems, formatBytes, kindOf } from '../../src/artifact/inspect.js';
import { ZipFile } from '../../src/artifact/zip.js';
import { parseAxml } from '../../src/artifact/axml.js';
import { parseProtoXml } from '../../src/artifact/proto.js';
import { certsFromPkcs7, describeCert } from '../../src/artifact/signing.js';
import { certSha256, encodeAxml, encodeProtoXml, makeCert, makeZip, manifestTree, pkcs7, tmpDir, writeAab, writeApk } from '../helpers/fixtures.js';

const dir = tmpDir();

test('zip: reads stored and deflated entries and their sizes', () => {
  const file = path.join(dir, 'x.zip');
  writeFileSync(file, makeZip([{ name: 'a.txt', data: 'hello hello hello hello' }, { name: 'dir/b.bin', data: Buffer.alloc(5000, 1), store: true }]));
  const zip = new ZipFile(file);
  try {
    assert.deepEqual(zip.names().sort(), ['a.txt', 'dir/b.bin']);
    assert.equal(zip.read('a.txt').toString(), 'hello hello hello hello');
    assert.equal(zip.read('dir/b.bin').length, 5000);
    assert.equal(zip.has('missing'), false);
    assert.throws(() => zip.read('a.txt', { maxBytes: 3 }));
  } finally {
    zip.close();
  }
});

test('zip: refuses files that are not ZIP archives', () => {
  const file = path.join(dir, 'not.apk');
  writeFileSync(file, Buffer.alloc(200, 0x41));
  assert.throws(() => new ZipFile(file), /not a ZIP/);
});

test('axml: UTF-16 manifest gives package, versions, sdk levels, label, permissions', () => {
  const m = parseAxml(encodeAxml(manifestTree({ permissions: ['android.permission.INTERNET', 'android.permission.CAMERA'] })));
  assert.equal(m.name, 'manifest');
  assert.equal(m.attrs.package, 'com.example.hello');
  assert.equal(m.attrs.versionCode, 42);
  assert.equal(m.attrs.versionName, '1.4.0');
  assert.equal(m.children[0].attrs.minSdkVersion, 24);
  assert.equal(m.children.filter((c) => c.name === 'uses-permission').length, 2);
});

test('axml: UTF-8 string pool with obfuscated (empty) attribute names still works via resource ids', () => {
  const m = parseAxml(encodeAxml(manifestTree({ versionCode: 900001, label: 'हैलो' }), { utf8: true, stripNames: true }));
  assert.equal(m.attrs.versionCode, 900001);
  assert.equal(m.attrs.versionName, '1.4.0');
  assert.equal(m.children.find((c) => c.name === 'application').attrs.label, 'हैलो');
});

test('axml: rejects data that is not binary XML', () => {
  assert.throws(() => parseAxml(Buffer.from('<manifest/>')), /not an Android binary XML/);
});

test('proto: bundle manifest gives typed numbers and booleans', () => {
  const m = parseProtoXml(encodeProtoXml(manifestTree({ versionCode: 2147480000, debuggable: true })));
  assert.equal(m.attrs.versionCode, 2147480000);
  assert.equal(m.children.find((c) => c.name === 'application').attrs.debuggable, true);
  assert.equal(m.children.find((c) => c.name === 'uses-sdk').attrs.targetSdkVersion, 35);
});

test('signing: certificate fingerprint matches what X509Certificate computes', () => {
  const cert = makeCert({ cn: 'Ishan Release' });
  const d = describeCert(cert);
  assert.equal(d.sha256, new X509Certificate(cert).fingerprint256);
  assert.equal(d.sha256, certSha256(cert));
  assert.deepEqual(d.subject, { C: 'IN', O: 'Example', CN: 'Ishan Release' });
  assert.equal(d.debug, false);
  assert.deepEqual(certsFromPkcs7(pkcs7(cert))[0], cert);
});

test('inspect: signed APK (v1 + v2) with native libraries', async () => {
  const { cert } = writeApk(path.join(dir, 'a.apk'), { v1: true, abis: ['x86_64', 'arm64-v8a'] });
  const info = await inspectArtifact(path.join(dir, 'a.apk'));
  assert.equal(info.kind, 'apk');
  assert.equal(info.packageName, 'com.example.hello');
  assert.equal(info.versionCode, 42);
  assert.deepEqual(info.abis, ['arm64-v8a', 'x86_64']);
  assert.deepEqual(info.signing.schemes, ['v1', 'v2']);
  assert.equal(info.signing.certificate.sha256, certSha256(cert));
  assert.match(info.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(artifactProblems(info), []);
});

test('inspect: v2 + v3 signing block', async () => {
  writeApk(path.join(dir, 'v3.apk'), { schemes: [0x7109871a, 0xf05368c0] });
  const info = await inspectArtifact(path.join(dir, 'v3.apk'));
  assert.deepEqual(info.signing.schemes, ['v2', 'v3']);
});

test('inspect: flags debuggable, debug-signed and unsigned builds', async () => {
  writeApk(path.join(dir, 'debug.apk'), { debuggable: true, debugKey: true });
  const p = artifactProblems(await inspectArtifact(path.join(dir, 'debug.apk')));
  assert.equal(p.length, 2);
  assert.match(p.join(' '), /debuggable/);
  assert.match(p.join(' '), /debug key/);
  writeApk(path.join(dir, 'unsigned.apk'), { signed: false });
  assert.match(artifactProblems(await inspectArtifact(path.join(dir, 'unsigned.apk'))).join(' '), /not signed/);
});

test('inspect: AAB with feature modules and JAR signature', async () => {
  const { cert } = writeAab(path.join(dir, 'b.aab'), { modules: ['dynamic_feature'], abis: ['armeabi-v7a'], versionCode: 77 });
  const info = await inspectArtifact(path.join(dir, 'b.aab'));
  assert.equal(info.kind, 'aab');
  assert.equal(info.versionCode, 77);
  assert.deepEqual(info.modules, ['base', 'dynamic_feature']);
  assert.deepEqual(info.abis, ['armeabi-v7a']);
  assert.equal(info.signing.certificate.sha256, certSha256(cert));
});

test('inspect: clear errors for wrong files', async () => {
  writeFileSync(path.join(dir, 'empty.apk'), makeZip([{ name: 'x', data: 'y' }]));
  await assert.rejects(inspectArtifact(path.join(dir, 'empty.apk')), /no AndroidManifest/);
  await assert.rejects(inspectArtifact(path.join(dir, 'file.zip')), /\.apk and \.aab/);
  assert.equal(kindOf('x.AAB'), 'aab');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
});
