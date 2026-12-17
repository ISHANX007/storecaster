// End to end: the real CLI against one fake server that behaves like all seven store APIs.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { makeProject, SECRETS } from '../helpers/project.js';
import { writeAab, writeApk, makeZip } from '../helpers/fixtures.js';

const leaked = (text) => Object.values(SECRETS).filter((s) => text.includes(s));

test('dry run checks every store and uploads nothing', async () => {
  const p = await makeProject();
  try {
    const r = await p.run(['publish', '--dry-run']);
    assert.equal(r.code, 0, r.all);
    assert.equal(p.fake.uploads.length, 0);
    assert.match(r.err, /7 store\(s\) ready/);
    assert.match(r.err, /Google Play\s+dry run\s+AAB/);
    assert.match(r.err, /Amazon Appstore\s+dry run\s+APK/);
    const report = JSON.parse(readFileSync(path.join(p.dir, 'storecaster-report.json'), 'utf8'));
    assert.equal(report.dryRun, true);
    assert.equal(p.fake.state.amazon.openEdit, null, 'the temporary Amazon edit was cleaned up');
    assert.ok(Object.values(p.fake.state.google.edits).every((e) => e.deleted), 'temporary Play edits deleted');
  } finally {
    await p.close();
  }
});

test('publishes to all seven stores with the right file, notes and settings', async () => {
  const p = await makeProject();
  try {
    const r = await p.run(['publish', '--yes']);
    assert.equal(r.code, 0, r.all);
    const s = p.fake.state;
    const aab = readFileSync(path.join(p.dir, 'app-release.aab'));
    const apk = readFileSync(path.join(p.dir, 'app-release.apk'));
    const { createHash } = await import('node:crypto');
    const sha = (b) => createHash('sha256').update(b).digest('hex');
    const byStore = Object.fromEntries(p.fake.uploads.map((u) => [u.store, u]));
    for (const id of ['googlePlay', 'huawei']) assert.equal(byStore[id].sha256, sha(aab), `${id} got the AAB bytes`);
    for (const id of ['amazon', 'samsung', 'indus', 'github', 'telegram']) assert.equal(byStore[id].sha256, sha(apk), `${id} got the APK bytes`);

    // Google Play: production release, both languages, committed and sent for review.
    const prod = s.google.tracks.find((t) => t.track === 'production').releases[0];
    assert.deepEqual(prod.versionCodes, ['42']);
    assert.equal(prod.status, 'completed');
    assert.equal(prod.name, '1.4.0 (42)');
    assert.deepEqual(prod.releaseNotes.map((n) => n.language).sort(), ['en-US', 'hi-IN']);
    assert.equal(s.google.committed.sentForReview, true);

    // Amazon: APK replaced, both listings got notes in their language, committed.
    assert.equal(s.amazon.committed.apks[0].versionCode, 42);
    assert.match(s.amazon.committed.listings['en-US'].recentChanges, /Faster startup/);
    assert.match(s.amazon.committed.listings['hi-IN'].recentChanges, /तेज़/);

    // Samsung: update created (after 303 polling), binary added, notes, submitted.
    assert.equal(s.samsung.pollCount, 2);
    assert.equal(s.samsung.binaries[0].versionCode, 42);
    assert.equal(s.samsung.binaries[0].gms, 'Y');
    assert.equal(s.samsung.language, 'ENG');
    assert.equal(s.samsung.submitted, true);

    // Huawei: OBS upload with its headers, AAB compile wait, notes, busy retry, submitted.
    assert.equal(s.huawei.files[0].info.versionCode, 42);
    assert.ok(s.huawei.compilePolls < 0);
    assert.match(s.huawei.notes['hi-IN'], /तेज़/);
    assert.equal(s.huawei.busyOnce, false);
    assert.equal(s.huawei.submitted, true);

    // Indus: key cleaned from a pasted header, notes sent.
    assert.equal(s.indus.uploads[0].kind, 'apk');
    assert.match(s.indus.uploads[0].releaseNotes, /Faster startup/);

    // GitHub: release with checksums and the version marker, APK attached.
    const rel = s.github.releases[0];
    assert.equal(rel.tag_name, 'v1.4.0');
    assert.equal(rel.name, 'Hello 1.4.0');
    assert.match(rel.body, new RegExp(sha(apk)));
    assert.match(rel.body, /storecaster:versionCode=42/);
    assert.equal(rel.assets[0].name, 'Hello-1.4.0.apk');

    // Telegram: caption with version and checksum, pinned.
    const msg = s.telegram.messages[0];
    assert.match(msg.caption, /Hello 1\.4\.0 is out/);
    assert.match(msg.caption, new RegExp(sha(apk)));
    assert.equal(s.telegram.pinned, msg.message_id);

    // Nothing secret in output or the report.
    const report = readFileSync(path.join(p.dir, 'storecaster-report.json'), 'utf8');
    assert.deepEqual(leaked(r.all + report), []);
    const parsed = JSON.parse(report);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.results.length, 7);
    assert.ok(parsed.results.every((x) => ['published', 'in-review'].includes(x.state)));
  } finally {
    await p.close();
  }
});

test('running the same release again does not publish twice', async () => {
  const p = await makeProject({ stores: ['googlePlay', 'github', 'telegram'] });
  try {
    assert.equal((await p.run(['publish', '-y'])).code, 0);
    const before = p.fake.uploads.length;
    const r = await p.run(['publish', '-y']);
    assert.equal(r.code, 0, r.all);
    assert.equal(p.fake.uploads.length, before, 'no new uploads');
    assert.match(r.err, /already (published|sent) in the last run/);
    // Even without the report, stores that track versions see it is already there.
    rmSync(path.join(p.dir, 'storecaster-report.json'));
    const r2 = await p.run(['publish', '-y', '--stores', 'play,github']);
    assert.equal(r2.code, 0, r2.all);
    assert.match(r2.err, /already has versionCode 42/);
    assert.equal(p.fake.uploads.length, before);
  } finally {
    await p.close();
  }
});

test('one store failing does not stop the others, and retry only redoes the failed ones', async () => {
  const p = await makeProject();
  try {
    p.fake.state.samsung.submitFail = 'Required field "Privacy policy URL" is missing';
    p.fake.fail('POST', /\/telegram\/bot.*\/sendDocument/, 500, { ok: false, description: 'Internal Server Error' }, 3);
    const r = await p.run(['publish', '--yes']);
    assert.equal(r.code, 1, r.all);
    assert.match(r.err, /Samsung Galaxy Store\s+failed/);
    assert.match(r.err, /Privacy policy URL/);
    assert.match(r.err, /Telegram\s+failed/);
    assert.match(r.err, /storecaster retry/);
    const report = JSON.parse(readFileSync(path.join(p.dir, 'storecaster-report.json'), 'utf8'));
    assert.deepEqual(report.results.filter((x) => x.state === 'failed').map((x) => x.store).sort(), ['samsung', 'telegram']);
    assert.equal(report.results.filter((x) => x.state !== 'failed').length, 5);

    // Fix the problems, retry: only Samsung and Telegram run.
    p.fake.state.samsung.submitFail = null;
    const uploadsBefore = p.fake.uploads.length;
    const requestsBefore = p.fake.requests.length;
    const final = await p.run(['retry', '--yes']);
    assert.equal(final.code, 0, final.all);
    const touched = [...new Set(p.fake.requests.slice(requestsBefore).map((x) => x.path.split('/')[1]))].sort();
    assert.deepEqual(touched, ['samsung', 'telegram']);
    assert.ok(p.fake.uploads.length > uploadsBefore);
    const merged = JSON.parse(readFileSync(path.join(p.dir, 'storecaster-report.json'), 'utf8'));
    assert.equal(merged.command, 'retry');
    assert.equal(merged.ok, true);
    assert.equal(merged.results.length, 7);
    const nothing = await p.run(['retry', '--yes']);
    assert.equal(nothing.code, 0);
    assert.match(nothing.err, /Nothing to retry/);
  } finally {
    await p.close();
  }
});

test('Samsung retry after a failed submit reuses the uploaded binary', async () => {
  const p = await makeProject({ stores: ['samsung'] });
  try {
    p.fake.state.samsung.submitFail = 'Screenshot missing';
    assert.equal((await p.run(['publish', '-y'])).code, 1);
    assert.equal(p.fake.state.samsung.binaries.length, 1);
    p.fake.state.samsung.submitFail = null;
    const r = await p.run(['retry', '-y']);
    assert.equal(r.code, 0, r.all);
    assert.equal(p.fake.state.samsung.binaries.length, 1, 'no second upload');
    assert.match(r.err, /already in this update/);
    assert.equal(p.fake.state.samsung.submitted, true);
  } finally {
    await p.close();
  }
});

test('a lower versionCode than the store has is refused before uploading', async () => {
  const p = await makeProject({ stores: ['googlePlay', 'indus', 'amazon'], versionCode: 40 });
  try {
    const r = await p.run(['publish', '-y']);
    assert.equal(r.code, 1);
    assert.equal(p.fake.uploads.length, 0);
    assert.match(r.err, /newer versionCode \(41\); this file is 40/);
    assert.match(r.err, /Bump versionCode/);
  } finally {
    await p.close();
  }
});

test('debug builds are stopped unless --force', async () => {
  const p = await makeProject({ stores: ['telegram'] });
  try {
    writeApk(path.join(p.dir, 'app-release.apk'), { debuggable: true, debugKey: true });
    writeAab(path.join(p.dir, 'app-release.aab'), { debugKey: true });
    const r = await p.run(['publish', '-y']);
    assert.equal(r.code, 2);
    assert.match(r.err, /debuggable/);
    assert.match(r.err, /debug key/);
    assert.equal(p.fake.uploads.length, 0);
    const forced = await p.run(['publish', '-y', '--force']);
    assert.equal(forced.code, 0, forced.all);
    assert.equal(p.fake.uploads.length, 1);
  } finally {
    await p.close();
  }
});

test('asks before publishing in a terminal, refuses without --yes in scripts', async () => {
  const p = await makeProject({ stores: ['github'] });
  try {
    const noTty = await p.run(['publish']);
    assert.equal(noTty.code, 2);
    assert.match(noTty.err, /--yes/);
    const no = await p.run(['publish'], { tty: true, input: 'n\n' });
    assert.equal(no.code, 0);
    assert.match(no.err, /Cancelled/);
    assert.equal(p.fake.uploads.length, 0);
    const yes = await p.run(['publish'], { tty: true, input: 'y\n' });
    assert.equal(yes.code, 0, yes.all);
    assert.match(yes.err, /Publish Hello 1\.4\.0 to 1 store/);
    assert.equal(p.fake.uploads.length, 1);
  } finally {
    await p.close();
  }
});

test('Google Play: track, rollout, draft and apps that need a manual "Send for review"', async () => {
  const p = await makeProject({ stores: ['googlePlay'] });
  try {
    let r = await p.run(['publish', '-y', '--track', 'beta', '--rollout', '10']);
    assert.equal(r.code, 0, r.all);
    const beta = p.fake.state.google.tracks.find((t) => t.track === 'beta').releases[0];
    assert.equal(beta.status, 'inProgress');
    assert.equal(beta.userFraction, 0.1);
    assert.match(r.err, /10% staged rollout on beta/);

    p.fake.reset();
    p.fake.state.google.needsManualReview = true;
    rmSync(path.join(p.dir, 'storecaster-report.json'));
    r = await p.run(['publish', '-y']);
    assert.equal(r.code, 0, r.all);
    assert.match(r.err, /draft saved/);
    assert.match(r.err, /Send for review/);
    assert.equal(p.fake.state.google.committed.sentForReview, false);

    p.fake.reset();
    rmSync(path.join(p.dir, 'storecaster-report.json'));
    r = await p.run(['publish', '-y', '--draft']);
    assert.equal(p.fake.state.google.tracks.find((t) => t.track === 'production').releases[0].status, 'draft');
  } finally {
    await p.close();
  }
});

test('Amazon: an update left open in the console is reported, or deleted when allowed', async () => {
  const p = await makeProject({ stores: ['amazon'] });
  try {
    p.fake.state.amazon.openEdit = { id: 'old', version: 1, apks: [{ id: 'M1ABC', versionCode: 41, version: 1 }], listings: { 'en-US': { language: 'en-US', recentChanges: '' } } };
    p.fake.state.amazon.edits.old = p.fake.state.amazon.openEdit;
    let r = await p.run(['publish', '-y']);
    assert.equal(r.code, 1);
    assert.match(r.err, /already has an open edit/);
    assert.match(r.err, /discardOpenEdit/);
    const cfg = JSON.parse(readFileSync(path.join(p.dir, 'storecaster.json'), 'utf8').replace(/^\/\/.*\n/, ''));
    cfg.stores.amazon.discardOpenEdit = true;
    writeFileSync(path.join(p.dir, 'storecaster.json'), JSON.stringify(cfg));
    r = await p.run(['publish', '-y']);
    assert.equal(r.code, 0, r.all);
    assert.equal(p.fake.state.amazon.committed.apks[0].versionCode, 42);
  } finally {
    await p.close();
  }
});

test('wrong credentials fail only that store, with a clear message', async () => {
  const p = await makeProject({ stores: ['amazon', 'github'] });
  try {
    const r = await p.run(['publish', '-y'], { envExtra: { AMAZON_CLIENT_SECRET: 'wrong-secret-value' } });
    assert.equal(r.code, 1);
    assert.match(r.err, /Amazon did not accept your security profile/);
    assert.match(r.err, /GitHub Releases\s+live/);
  } finally {
    await p.close();
  }
});

test('APK only, AAB only, and making the APK from the AAB with bundletool', async () => {
  const p = await makeProject({ stores: ['googlePlay', 'amazon', 'indus', 'telegram'] });
  try {
    const cfg = JSON.parse(readFileSync(path.join(p.dir, 'storecaster.json'), 'utf8').replace(/^\/\/.*\n/, ''));
    delete cfg.artifacts;
    writeFileSync(path.join(p.dir, 'storecaster.json'), JSON.stringify(cfg));
    let r = await p.run(['publish', '--dry-run', 'app-release.apk']);
    assert.equal(r.code, 0, r.all);
    assert.match(r.err, /Google Play\s+dry run\s+APK/);

    r = await p.run(['publish', '--dry-run', 'app-release.aab']);
    assert.equal(r.code, 0, r.all);
    assert.match(r.err, /Amazon Appstore\s+skipped\s+needs APK/);
    assert.match(r.err, /Indus Appstore\s+skipped/);

    // A stand-in for bundletool: a small Node script that makes a .apks with universal.apk.
    const universal = path.join(p.dir, 'universal-src.apk');
    writeApk(universal, { versionCode: 42, cert: p.cert });
    const stub = path.join(p.dir, 'fake-bundletool.mjs');
    writeFileSync(
      stub,
      `import { writeFileSync, readFileSync } from 'node:fs';
import { makeZip } from ${JSON.stringify(new URL('../helpers/fixtures.js', import.meta.url).href)};
const args = process.argv.slice(2);
const out = args.find((a) => a.startsWith('--output=')).slice(9);
if (!args.includes('--mode=universal') || args.some((a) => a.includes(${JSON.stringify(SECRETS.keystorePassword)}))) process.exit(3);
if (process.env.STORECASTER_KS_PASS !== ${JSON.stringify(SECRETS.keystorePassword)}) process.exit(4);
writeFileSync(out, makeZip([{ name: 'toc.pb', data: 'x' }, { name: 'universal.apk', data: readFileSync(${JSON.stringify(universal)}), store: true }]));
`,
    );
    chmodSync(stub, 0o755);
    cfg.bundletool = { command: `${process.execPath} ${stub}`, keystore: 'upload.jks', keyAlias: 'upload', storePassword: 'env:KS_PASS', keyPassword: 'env:KS_PASS' };
    writeFileSync(path.join(p.dir, 'storecaster.json'), JSON.stringify(cfg));
    r = await p.run(['publish', '-y', 'app-release.aab'], { envExtra: { KS_PASS: SECRETS.keystorePassword } });
    assert.equal(r.code, 0, r.all);
    assert.match(r.err, /Amazon Appstore\s+sent for review\s+APK/);
    assert.equal(p.fake.state.amazon.committed.apks[0].versionCode, 42);
    assert.equal(p.fake.uploads.find((u) => u.store === 'googlePlay').info.kind, 'aab');
    assert.deepEqual(leaked(r.all), []);
  } finally {
    await p.close();
  }
});

test('Indus takes an AAB with the keystore; Telegram refuses files over its limit', async () => {
  const p = await makeProject({
    stores: ['indus', 'telegram'],
    config: { stores: { indus: { keystore: 'upload.jks', keystorePassword: 'env:KS', keyAlias: 'upload', keyPassword: 'env:KS' }, telegram: { maxFileMb: 0.001 } } },
  });
  try {
    const r = await p.run(['publish', '-y', 'app-release.aab', 'app-release.apk'], { envExtra: { KS: SECRETS.keystorePassword } });
    assert.equal(r.code, 1);
    assert.equal(p.fake.state.indus.uploads[0].kind, 'apk', 'APK is preferred when both exist');
    rmSync(path.join(p.dir, 'storecaster-report.json'));
    p.fake.state.indus.versionCode = 1;
    const aabOnly = await p.run(['publish', '-y', '--stores', 'indus', 'app-release.aab'], { envExtra: { KS: SECRETS.keystorePassword } });
    assert.equal(aabOnly.code, 0, aabOnly.all);
    assert.equal(p.fake.state.indus.uploads[1].kind, 'aab');
    assert.equal(p.fake.state.indus.uploads[1].keystoreBytes, 300);
    assert.match(r.err, /Telegram bots can send files up to/);
    assert.match(r.err, /local Bot API server/);
    assert.deepEqual(leaked(r.all), []);
  } finally {
    await p.close();
  }
});

test('a short network hiccup is retried', async () => {
  const p = await makeProject({ stores: ['googlePlay'] });
  try {
    p.fake.fail('POST', /\/upload\/androidpublisher/, 503, { error: { message: 'backend error' } }, 1);
    const r = await p.run(['publish', '-y']);
    assert.equal(r.code, 0, r.all);
  } finally {
    await p.close();
  }
});

test('--json, GitHub Actions summary and outputs', async () => {
  const p = await makeProject({ stores: ['github', 'telegram'] });
  try {
    const summary = path.join(p.dir, 'summary.md');
    const output = path.join(p.dir, 'output.txt');
    writeFileSync(summary, '');
    writeFileSync(output, '');
    const r = await p.run(['publish', '-y', '--json'], { envExtra: { GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output } });
    assert.equal(r.code, 0, r.err);
    const json = JSON.parse(r.out);
    assert.equal(json.ok, true);
    assert.equal(json.app.packageName, 'com.example.hello');
    assert.match(readFileSync(summary, 'utf8'), /\| GitHub Releases \| ✓ live \| apk \|/);
    const out = readFileSync(output, 'utf8');
    assert.match(out, /^ok=true$/m);
    assert.match(out, /^published=github,telegram$/m);
  } finally {
    await p.close();
  }
});

test('status, doctor, inspect, stores and help', async () => {
  const p = await makeProject();
  try {
    let r = await p.run(['status']);
    assert.equal(r.code, 0, r.all);
    assert.match(r.err, /Google Play\s+live 1\.3\.0 \(41\)/);
    assert.match(r.err, /Samsung Galaxy Store\s+live 1\.3\.0 \(41\)/);
    assert.match(r.err, /Huawei AppGallery\s+.*version 1\.3\.0, released/);
    r = await p.run(['doctor']);
    assert.equal(r.code, 0, r.all);
    assert.match(r.err, /signed in as publisher@hello\.iam\.gserviceaccount\.com/);
    assert.match(r.err, /bot @hello_release_bot can see "Hello News"/);
    r = await p.run(['doctor'], { envExtra: { HUAWEI_CLIENT_SECRET: 'bad-secret-xx' } });
    assert.equal(r.code, 1);
    assert.match(r.err, /✗ Huawei AppGallery/);
    r = await p.run(['inspect', 'app-release.apk', '--json']);
    assert.equal(JSON.parse(r.out).versionCode, 42);
    r = await p.run(['inspect', 'app-release.aab']);
    assert.match(r.out, /com\.example\.hello\s+1\.4\.0 \(versionCode 42\)/);
    r = await p.run(['stores']);
    assert.match(r.out, /Indus Appstore/);
    r = await p.run(['help']);
    assert.match(r.out, /storecaster publish/);
    r = await p.run(['bogus']);
    assert.equal(r.code, 2);
    r = await p.run(['--version']);
    assert.match(r.out, /^\d+\.\d+\.\d+/);
    assert.equal(p.fake.uploads.length, 0);
  } finally {
    await p.close();
  }
});

test('config mistakes exit with code 2 and say what to fix', async () => {
  const p = await makeProject({ stores: ['amazon'] });
  try {
    let r = await p.run(['publish', '-y'], { envExtra: { AMAZON_CLIENT_SECRET: '' } });
    assert.equal(r.code, 2);
    assert.match(r.err, /Amazon Appstore: missing clientSecret/);
    r = await p.run(['publish', '-y', '--stores', 'samsung']);
    assert.equal(r.code, 2);
    assert.match(r.err, /samsung: not set up/);
    r = await p.run(['publish', '-y', 'notes.txt']);
    assert.equal(r.code, 2);
    writeFileSync(path.join(p.dir, 'broken.apk'), makeZip([{ name: 'a', data: 'b' }]));
    r = await p.run(['publish', '-y', 'broken.apk']);
    assert.equal(r.code, 2);
    assert.match(r.err, /no AndroidManifest/);
  } finally {
    await p.close();
  }
});
