// One local HTTP server that behaves like all seven store APIs, closely enough to test
// storecaster end to end: auth checks, ETag/If-Match, open edits, 303 polling, upload URLs,
// AAB processing waits, "try again later" answers and injected failures.
// Every uploaded file is saved and inspected, so tests can prove the right bytes arrived.

import { createHash, createVerify } from 'node:crypto';
import http from 'node:http';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { inspectArtifact } from '../../src/artifact/inspect.js';
import { tmpDir } from './fixtures.js';

export const TOKENS = {
  google: 'ya29.fake-google-access-token',
  amazon: 'Atza|fake-amazon-access-token',
  samsung: 'fake-samsung-access-token-123',
  huawei: 'fake-huawei-access-token-456',
};

function parseMultipart(body, contentType) {
  const m = /boundary=(.+)$/.exec(contentType || '');
  if (!m) return [];
  const boundary = Buffer.from(`--${m[1]}`);
  const parts = [];
  let pos = body.indexOf(boundary);
  while (pos >= 0) {
    const start = pos + boundary.length;
    if (body.subarray(start, start + 2).toString() === '--') break;
    const next = body.indexOf(boundary, start);
    if (next < 0) break;
    const chunk = body.subarray(start + 2, next - 2); // skip \r\n ... \r\n
    const headEnd = chunk.indexOf('\r\n\r\n');
    const head = chunk.subarray(0, headEnd).toString();
    const data = chunk.subarray(headEnd + 4);
    const name = /name="([^"]*)"/.exec(head)?.[1];
    const filename = /filename="([^"]*)"/.exec(head)?.[1];
    parts.push({ name, filename, data, value: filename === undefined ? data.toString() : undefined });
    pos = next;
  }
  return parts;
}

function verifyJwt(token, publicKey) {
  const [h, p, s] = String(token).split('.');
  const v = createVerify('RSA-SHA256');
  v.update(`${h}.${p}`);
  if (!v.verify(publicKey, Buffer.from(s, 'base64url'))) return null;
  return JSON.parse(Buffer.from(p, 'base64url').toString());
}

export function defaultState() {
  return {
    google: { packageName: 'com.example.hello', tracks: [{ track: 'production', releases: [{ name: '1.3.0', versionCodes: ['41'], status: 'completed' }] }], needsManualReview: false, edits: {} },
    amazon: { appId: 'amzn1.devportal.mobileapp.abc123', liveVersionCode: 41, openEdit: null, inReview: false, listings: ['en-US', 'hi-IN'], committed: null, edits: {} },
    samsung: { contentId: '000001234567', status: 'FOR_SALE', liveVersionCode: 41, updating: false, submitted: false, submitFail: null, binaries: [] },
    huawei: { appId: '101234567', packageName: 'com.example.hello', compilePolls: 1, busyOnce: true, submitted: false, files: [], notes: {} },
    indus: { packageName: 'com.example.hello', versionCode: 41, uploads: [] },
    github: { repo: 'ISHANX007/hello', releases: [], nextId: 1 },
    telegram: { token: '123456789:AAFakeTelegramBotTokenForTests_abcdefghij', chat: '@hellonews', messages: [] },
  };
}

export async function startFakeStores({ googlePublicKey, samsungPublicKey, secrets = {} } = {}) {
  const dir = tmpDir('storecaster-fake-');
  const state = defaultState();
  const requests = [];
  const uploads = [];
  const failures = [];
  let base;

  async function saveUpload(store, data, name = 'upload.bin') {
    const file = path.join(dir, `${uploads.length}-${path.basename(name)}`);
    writeFileSync(file, data);
    let info = null;
    try {
      info = await inspectArtifact(file);
    } catch {
      /* not an apk/aab (keystore etc.) */
    }
    const u = { store, file, size: data.length, sha256: createHash('sha256').update(data).digest('hex'), info };
    uploads.push(u);
    return u;
  }

  const json = (res, status, data, headers = {}) => {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(data === undefined ? '' : JSON.stringify(data));
  };

  async function handle(req, res, body) {
    const url = new URL(req.url, base);
    const p = url.pathname;
    const q = Object.fromEntries(url.searchParams);
    const auth = req.headers.authorization || '';
    const inj = failures.find((f) => f.times > 0 && f.method === req.method && f.match.test(p));
    if (inj) {
      inj.times -= 1;
      return json(res, inj.status, inj.body, inj.headers);
    }
    const bodyJson = () => (body.length ? JSON.parse(body.toString()) : {});

    // ---------------- Google Play ----------------
    if (p === '/google/token') {
      const form = new URLSearchParams(body.toString());
      const claims = googlePublicKey ? verifyJwt(form.get('assertion'), googlePublicKey) : {};
      if (!claims || form.get('grant_type') !== 'urn:ietf:params:oauth:grant-type:jwt-bearer') return json(res, 400, { error: 'invalid_grant', error_description: 'Invalid JWT Signature.' });
      if (!String(claims.scope || 'androidpublisher').includes('androidpublisher')) return json(res, 400, { error: 'invalid_scope' });
      return json(res, 200, { access_token: TOKENS.google, expires_in: 3599 });
    }
    if (p.startsWith('/google/')) {
      if (auth !== `Bearer ${TOKENS.google}`) return json(res, 401, { error: { code: 401, message: 'Request had invalid authentication credentials.' } });
      const g = state.google;
      const m = /^\/google\/(upload\/)?androidpublisher\/v3\/applications\/([^/]+)\/edits(?:\/([^/:]+))?(?::commit)?(?:\/(.*))?$/.exec(p);
      if (!m) return json(res, 404, { error: { message: 'not found' } });
      const [, upload, pkg, editId, rest] = m;
      if (pkg !== g.packageName) return json(res, 404, { error: { message: 'Package not found: ' + pkg } });
      if (!editId && req.method === 'POST') {
        const id = `edit${Object.keys(g.edits).length + 1}`;
        g.edits[id] = { tracks: structuredClone(g.tracks), uploads: [], deleted: false };
        return json(res, 200, { id, expiryTimeSeconds: '9999999999' });
      }
      const edit = g.edits[editId];
      if (!edit || edit.deleted) return json(res, 404, { error: { message: 'edit not found' } });
      if (p.endsWith(':commit')) {
        if (g.needsManualReview && q.changesNotSentForReview !== 'true') {
          return json(res, 400, { error: { code: 400, message: 'Changes cannot be sent for review automatically. Please set the query parameter changesNotSentForReview to true.' } });
        }
        g.tracks = edit.tracks;
        edit.committed = true;
        g.committed = { editId, sentForReview: q.changesNotSentForReview !== 'true' };
        return json(res, 200, { id: editId });
      }
      if (req.method === 'DELETE' && !rest) {
        edit.deleted = true;
        return json(res, 204);
      }
      if (upload && (rest === 'bundles' || rest === 'apks')) {
        if (q.uploadType !== 'media') return json(res, 400, { error: { message: 'uploadType' } });
        const u = await saveUpload('googlePlay', body, rest === 'bundles' ? 'g.aab' : 'g.apk');
        if (!u.info) return json(res, 400, { error: { message: 'APK/AAB could not be parsed' } });
        const all = g.tracks.flatMap((t) => t.releases.flatMap((r) => r.versionCodes.map(Number)));
        if (all.includes(u.info.versionCode)) return json(res, 403, { error: { message: `APK specifies a version code that has already been used.` } });
        edit.uploads.push(u.info.versionCode);
        return json(res, 200, { versionCode: u.info.versionCode, sha256: u.sha256 });
      }
      if (rest === 'tracks' && req.method === 'GET') return json(res, 200, { kind: 'androidpublisher#tracksListResponse', tracks: edit.tracks });
      const tm = /^tracks\/(.+)$/.exec(rest || '');
      if (tm && req.method === 'PUT') {
        const b = bodyJson();
        for (const r of b.releases) for (const vc of r.versionCodes) if (!edit.uploads.includes(Number(vc))) return json(res, 400, { error: { message: `Version ${vc} not uploaded in this edit` } });
        const track = decodeURIComponent(tm[1]);
        edit.tracks = edit.tracks.filter((t) => t.track !== track).concat([{ track, releases: b.releases }]);
        return json(res, 200, b);
      }
      return json(res, 404, { error: { message: 'no route' } });
    }

    // ---------------- Amazon ----------------
    if (p === '/amazon/auth') {
      const form = new URLSearchParams(body.toString());
      if (form.get('client_secret') !== secrets.amazonSecret || form.get('scope') !== 'appstore::apps:readwrite') return json(res, 401, { error: 'invalid_client', error_description: 'Client authentication failed' });
      return json(res, 200, { access_token: TOKENS.amazon, token_type: 'bearer', expires_in: 3600 });
    }
    if (p.startsWith('/amazon/')) {
      if (auth !== `Bearer ${TOKENS.amazon}`) return json(res, 401, { message: 'Unauthorized' });
      const a = state.amazon;
      const m = /^\/amazon\/api\/appstore\/v1\/applications\/([^/]+)\/edits(?:\/([^/]+))?(?:\/(.*))?$/.exec(p);
      if (!m || decodeURIComponent(m[1]) !== a.appId) return json(res, 404, { message: 'Application not found' });
      const [, , editId, rest] = m;
      const etag = (e) => `"edit-${e.id}-${e.version}"`;
      if (!editId) {
        if (req.method === 'GET') return a.openEdit ? json(res, 200, { id: a.openEdit.id, status: 'IN_PROGRESS' }, { etag: etag(a.openEdit) }) : json(res, 200, {});
        if (req.method === 'POST') {
          if (a.inReview) return json(res, 412, { message: 'An edit is under review' });
          if (a.openEdit) return json(res, 409, { message: 'An edit already exists' });
          const id = `amzedit${Object.keys(a.edits).length + 1}`;
          a.openEdit = { id, version: 1, apks: [{ id: 'M1ABC', versionCode: a.liveVersionCode, version: 1 }], listings: Object.fromEntries(a.listings.map((l) => [l, { language: l, title: 'Hello', recentChanges: '' }])) };
          a.edits[id] = a.openEdit;
          return json(res, 200, { id, status: 'IN_PROGRESS' }, { etag: etag(a.openEdit) });
        }
      }
      const e = a.edits[editId];
      if (!e || a.openEdit !== e) return json(res, 404, { message: 'Edit not found' });
      const bump = () => {
        e.version += 1;
      };
      if (!rest) {
        if (req.method === 'GET') return json(res, 200, { id: e.id, status: 'IN_PROGRESS' }, { etag: etag(e) });
        if (req.method === 'DELETE') {
          if (req.headers['if-match'] !== etag(e)) return json(res, 412, { message: 'ETag mismatch' });
          a.openEdit = null;
          return json(res, 204);
        }
      }
      if (rest === 'commit' && req.method === 'POST') {
        if (req.headers['if-match'] !== etag(e)) return json(res, 412, { message: 'ETag mismatch' });
        for (const l of Object.values(e.listings)) if (!l.recentChanges) return json(res, 400, { message: `recentChanges is required for ${l.language}` });
        a.committed = structuredClone(e);
        a.openEdit = null;
        a.inReview = true;
        return json(res, 200, { id: e.id, status: 'SUBMITTED' });
      }
      if (rest === 'apks' && req.method === 'GET') return json(res, 200, e.apks.map((x) => ({ id: x.id, versionCode: x.versionCode, name: 'app.apk' })));
      if (rest === 'apks/upload' && req.method === 'POST') {
        const u = await saveUpload('amazon', body, 'a.apk');
        e.apks.push({ id: `NEW${e.apks.length}`, versionCode: u.info?.versionCode, version: 1 });
        bump();
        return json(res, 200, { id: `NEW${e.apks.length - 1}` });
      }
      const am = /^apks\/([^/]+)(\/replace)?$/.exec(rest || '');
      if (am) {
        const apk = e.apks.find((x) => x.id === am[1]);
        if (!apk) return json(res, 404, { message: 'APK not found' });
        const apkTag = `"apk-${apk.id}-${apk.version}"`;
        if (req.method === 'GET' && !am[2]) return json(res, 200, { id: apk.id, versionCode: apk.versionCode }, { etag: apkTag });
        if (req.headers['if-match'] !== apkTag) return json(res, 412, { message: 'ETag mismatch for APK' });
        if (req.method === 'DELETE') {
          e.apks = e.apks.filter((x) => x !== apk);
          return json(res, 204);
        }
        if (req.method === 'PUT' && am[2]) {
          if (req.headers['content-type'] !== 'application/vnd.android.package-archive') return json(res, 415, { message: 'wrong content type' });
          const u = await saveUpload('amazon', body, 'a.apk');
          apk.versionCode = u.info?.versionCode;
          apk.version += 1;
          bump();
          return json(res, 200, { id: apk.id, versionCode: apk.versionCode });
        }
      }
      if (rest === 'listings' && req.method === 'GET') return json(res, 200, { listings: e.listings });
      const lm = /^listings\/([^/]+)$/.exec(rest || '');
      if (lm) {
        const lang = decodeURIComponent(lm[1]);
        const l = e.listings[lang];
        if (!l) return json(res, 404, { message: 'listing not found' });
        const tag = `"listing-${lang}-${e.version}"`;
        if (req.method === 'GET') return json(res, 200, l, { etag: tag });
        if (req.method === 'PUT') {
          if (req.headers['if-match'] !== tag) return json(res, 412, { message: 'ETag mismatch for listing' });
          const b = bodyJson();
          if (!b.recentChanges) return json(res, 400, { message: 'recentChanges must not be empty' });
          e.listings[lang] = b;
          return json(res, 200, b, { etag: tag });
        }
      }
      return json(res, 404, { message: 'no route' });
    }

    // ---------------- Samsung ----------------
    if (p === '/samsung/auth/accessToken') {
      const claims = samsungPublicKey ? verifyJwt(auth.replace(/^Bearer /, ''), samsungPublicKey) : null;
      if (!claims || !claims.scopes?.includes('publishing') || claims.exp - claims.iat > 20 * 60) return json(res, 200, { ok: false, errorMsg: 'Invalid JWT' });
      return json(res, 200, { ok: true, createdItem: { accessToken: TOKENS.samsung, userId: 'x', grantedScope: 'publishing' } });
    }
    if (p.startsWith('/samsung/') || p.startsWith('/samsung-upload/')) {
      const s = state.samsung;
      if (auth !== `Bearer ${TOKENS.samsung}` || req.headers['service-account-id'] !== secrets.samsungServiceAccount) return json(res, 401, { code: 'AUTH_FAIL', message: 'Unauthorized' });
      if (p === '/samsung/seller/contentInfo') {
        if (q.contentId !== s.contentId) return json(res, 200, []);
        const live = { contentId: s.contentId, appTitle: 'Hello', contentStatus: 'FOR_SALE', binaryList: [{ versionCode: String(s.liveVersionCode), versionName: '1.3.0' }] };
        const list = [live];
        if (s.updating) list.push({ contentId: s.contentId, appTitle: 'Hello', contentStatus: s.submitted ? 'READY_FOR_REVIEW' : 'UPDATING', binaryList: [...live.binaryList, ...s.binaries.map((b) => ({ versionCode: String(b.versionCode), versionName: b.versionName }))] });
        return json(res, 200, list);
      }
      if (p === '/samsung/seller/contentUpdate' && req.method === 'POST') {
        const b = bodyJson();
        if (b.contentId !== s.contentId) return json(res, 200, { resultCode: '3010', resultMessage: 'content not found' });
        if (b.newFeature !== undefined) {
          s.newFeature = b.newFeature;
          s.language = b.defaultLanguageCode;
          return json(res, 200, { resultCode: '0000', resultMessage: 'Ok' });
        }
        s.updating = true;
        return json(res, 303, undefined, { location: '/samsung/poll/update' });
      }
      if (p === '/samsung/poll/update') {
        s.pollCount = (s.pollCount || 0) + 1;
        if (s.pollCount < 2) return json(res, 303, undefined, { location: '/samsung/poll/update' });
        return json(res, 200, { resultCode: '0000', resultMessage: 'Ok' });
      }
      if (p === '/samsung/seller/createUploadSessionId') return json(res, 200, { url: `${base}/samsung-upload/galaxyapi/fileUpload`, sessionId: 'session-abc' });
      if (p === '/samsung-upload/galaxyapi/fileUpload') {
        const parts = parseMultipart(body, req.headers['content-type']);
        const file = parts.find((x) => x.name === 'file');
        if (parts.find((x) => x.name === 'sessionId')?.value !== 'session-abc' || !file) return json(res, 200, { errorCode: 'E001', errorMsg: 'bad session' });
        const u = await saveUpload('samsung', file.data, file.filename);
        s.pendingFile = u;
        return json(res, 200, { fileKey: 'filekey-xyz', fileName: file.filename, fileSize: String(u.size) });
      }
      if (p === '/samsung/seller/v2/content/binary') {
        const b = bodyJson();
        if (!s.updating) return json(res, 200, { resultCode: '1100', resultMessage: 'Content is not in an editable state' });
        if (b.filekey !== 'filekey-xyz' || !['Y', 'N'].includes(b.gms)) return json(res, 200, { resultCode: '1200', resultMessage: 'invalid binary' });
        s.binaries.push({ versionCode: s.pendingFile.info.versionCode, versionName: s.pendingFile.info.versionName, gms: b.gms });
        return json(res, 200, { resultCode: '0000', data: { binarySeq: String(s.binaries.length) } });
      }
      if (p === '/samsung/seller/contentSubmit') {
        if (s.submitFail) return json(res, 200, { resultCode: '9001', resultMessage: s.submitFail });
        s.submitted = true;
        return json(res, 200, { resultCode: '0000', resultMessage: 'Ok' });
      }
      return json(res, 404, { message: 'no route' });
    }

    // ---------------- Huawei ----------------
    if (p === '/huawei/api/oauth2/v1/token') {
      const b = bodyJson();
      if (b.client_secret !== secrets.huaweiSecret || b.grant_type !== 'client_credentials') return json(res, 200, { ret: { code: 1, msg: 'client token authorization fail' } });
      return json(res, 200, { access_token: TOKENS.huawei, expires_in: 172799 });
    }
    if (p.startsWith('/huawei-obs/')) {
      if (req.headers['x-obs-test'] !== 'yes') return json(res, 403, { message: 'SignatureDoesNotMatch' });
      const u = await saveUpload('huawei', body, state.huawei.uploadName || 'h.bin');
      state.huawei.obj = u;
      return json(res, 200, {});
    }
    if (p.startsWith('/huawei/')) {
      const h = state.huawei;
      if (auth !== `Bearer ${TOKENS.huawei}` || !req.headers.client_id) return json(res, 401, { ret: { code: 205524993, msg: 'token invalid' } });
      const ok = (extra = {}) => json(res, 200, { ret: { code: 0, msg: 'success' }, ...extra });
      if (p === '/huawei/api/publish/v2/appid-list') return q.packageName === h.packageName ? ok({ appids: [{ key: h.packageName, value: h.appId }] }) : json(res, 200, { ret: { code: 204144647, msg: 'app not found' } });
      if (q.appId !== h.appId) return json(res, 200, { ret: { code: 204144647, msg: 'appId not found' } });
      if (p === '/huawei/api/publish/v2/app-info') return ok({ appInfo: { versionNumber: h.submitted ? h.newVersion : '1.3.0', releaseState: h.submitted ? 4 : 0 } });
      if (p === '/huawei/api/publish/v2/upload-url/for-obs') {
        if (!q.fileName || !q.contentLength || !['apk', 'aab'].includes(q.suffix)) return json(res, 200, { ret: { code: 204144660 + 1, msg: 'bad params' } });
        h.uploadName = q.fileName;
        return ok({ urlInfo: { objectId: 'cn/obj-777', url: `${base}/huawei-obs/obj-777`, method: 'PUT', headers: { 'x-obs-test': 'yes', Host: 'obs.example' } } });
      }
      if (p === '/huawei/api/publish/v2/app-file-info' && req.method === 'PUT') {
        const b = bodyJson();
        if (b.files?.[0]?.fileDestUrl !== 'cn/obj-777' || !h.obj) return json(res, 200, { ret: { code: 204144700, msg: 'file not found' } });
        h.files.push({ ...b.files[0], info: h.obj.info });
        h.newVersion = h.obj.info?.versionName;
        return ok({ pkgVersion: ['pkg-1'] });
      }
      if (p === '/huawei/api/publish/v2/aab/complile/status') {
        h.compilePolls -= 1;
        return ok({ pkgStateList: [{ pkgId: q.pkgIds, aabCompileStatus: h.compilePolls >= 0 ? 1 : 2 }] });
      }
      if (p === '/huawei/api/publish/v2/app-language-info' && req.method === 'PUT') {
        const b = bodyJson();
        h.notes[b.lang] = b.newFeatures;
        return ok();
      }
      if (p === '/huawei/api/publish/v2/app-submit' && req.method === 'POST') {
        if (h.busyOnce) {
          h.busyOnce = false;
          return json(res, 200, { ret: { code: 204144660, msg: 'The file is being processed. It may take 2-5 minutes.' } });
        }
        h.submitted = true;
        return ok();
      }
      return json(res, 404, { message: 'no route' });
    }

    // ---------------- Indus ----------------
    if (p.startsWith('/indus/')) {
      const i = state.indus;
      if (auth !== `O-Bearer ${secrets.indusKey}`) return json(res, 401, { message: 'Invalid API key' });
      const m = /^\/indus\/(app\/details|apk\/upgrade|aab\/upgrade|apks\/upgrade|app\/versions)\/(.+)$/.exec(p);
      if (!m || decodeURIComponent(m[2]) !== i.packageName) return json(res, 404, { message: 'App not found' });
      if (m[1] === 'app/details') return json(res, 200, { packageName: i.packageName, appName: 'Hello', status: 'LIVE', latestVersion: { versionCode: i.versionCode, versionName: '1.3.0' } });
      if (m[1] === 'app/versions') return json(res, 200, []);
      const parts = parseMultipart(body, req.headers['content-type']);
      const files = parts.filter((x) => x.name === 'file');
      if (!files.length) return json(res, 400, { message: 'file missing' });
      const u = await saveUpload('indus', files[0].data, files[0].filename);
      if (m[1] === 'aab/upgrade' && (files.length < 2 || !parts.find((x) => x.name === 'keystorePassword'))) return json(res, 400, { message: 'keystore required for AAB' });
      i.uploads.push({ kind: m[1].split('/')[0], info: u.info, releaseNotes: parts.find((x) => x.name === 'releaseNotes')?.value, keystoreBytes: files[1]?.data.length });
      return json(res, 200, { message: 'App submitted for review', status: 'IN_REVIEW' });
    }

    // ---------------- GitHub ----------------
    if (p.startsWith('/github/') || p.startsWith('/github-uploads/')) {
      const g = state.github;
      if (auth !== `Bearer ${secrets.githubToken}`) return json(res, 401, { message: 'Bad credentials' });
      const repoPath = `/repos/${g.repo}`;
      const sub = p.replace(/^\/github(-uploads)?/, '');
      if (!sub.startsWith(repoPath)) return json(res, 404, { message: 'Not Found' });
      const rest = sub.slice(repoPath.length);
      if (rest === '') return json(res, 200, { full_name: g.repo, permissions: { push: true } });
      if (rest === '/releases' && req.method === 'GET') return json(res, 200, [...g.releases].reverse());
      if (rest === '/releases' && req.method === 'POST') {
        const b = bodyJson();
        if (g.releases.some((r) => r.tag_name === b.tag_name)) return json(res, 422, { message: 'Validation Failed', errors: [{ code: 'already_exists' }] });
        const id = g.nextId++;
        const rel = { id, ...b, html_url: `https://github.com/${g.repo}/releases/tag/${b.tag_name}`, upload_url: `${base}/github-uploads${repoPath}/releases/${id}/assets{?name,label}`, assets: [] };
        g.releases.push(rel);
        return json(res, 201, rel);
      }
      const tm = /^\/releases\/tags\/(.+)$/.exec(rest);
      if (tm) {
        const rel = g.releases.find((r) => r.tag_name === decodeURIComponent(tm[1]));
        return rel ? json(res, 200, rel) : json(res, 404, { message: 'Not Found' });
      }
      const um = /^\/releases\/(\d+)\/assets$/.exec(rest);
      if (um && req.method === 'POST' && p.startsWith('/github-uploads/')) {
        const rel = g.releases.find((r) => r.id === Number(um[1]));
        if (!rel || !q.name) return json(res, 404, { message: 'Not Found' });
        if (rel.assets.some((x) => x.name === q.name)) return json(res, 422, { message: 'Validation Failed', errors: [{ code: 'already_exists', field: 'name' }] });
        const u = await saveUpload('github', body, q.name);
        const asset = { id: 1000 + rel.assets.length, name: q.name, size: u.size, content_type: req.headers['content-type'] };
        rel.assets.push(asset);
        return json(res, 201, asset);
      }
      const dm = /^\/releases\/assets\/(\d+)$/.exec(rest);
      if (dm && req.method === 'DELETE') {
        for (const r of g.releases) r.assets = r.assets.filter((x) => x.id !== Number(dm[1]));
        return json(res, 204);
      }
      return json(res, 404, { message: 'Not Found' });
    }

    // ---------------- Telegram ----------------
    if (p.startsWith('/telegram/')) {
      const t = state.telegram;
      const m = /^\/telegram\/bot([^/]+)\/(\w+)$/.exec(p);
      if (!m || m[1] !== t.token) return json(res, 401, { ok: false, error_code: 401, description: 'Unauthorized' });
      const method = m[2];
      if (method === 'getMe') return json(res, 200, { ok: true, result: { id: 1, is_bot: true, username: 'hello_release_bot' } });
      const params = req.headers['content-type']?.startsWith('multipart/')
        ? Object.fromEntries(parseMultipart(body, req.headers['content-type']).map((x) => [x.name, x.value ?? x]))
        : bodyJson();
      if (String(params.chat_id) !== t.chat) return json(res, 400, { ok: false, error_code: 400, description: 'Bad Request: chat not found' });
      if (method === 'getChat') return json(res, 200, { ok: true, result: { id: -100123, title: 'Hello News', username: 'hellonews', type: 'channel' } });
      if (method === 'sendDocument') {
        if ((params.caption || '').length > 1024) return json(res, 400, { ok: false, description: 'Bad Request: message caption is too long' });
        const u = await saveUpload('telegram', params.document.data, params.document.filename);
        const msg = { message_id: 10 + t.messages.length, chat: { id: -100123, username: 'hellonews' }, caption: params.caption, document: { file_name: params.document.filename }, silent: params.disable_notification };
        t.messages.push({ ...msg, upload: u });
        return json(res, 200, { ok: true, result: msg });
      }
      if (method === 'pinChatMessage') {
        t.pinned = Number(params.message_id);
        return json(res, 200, { ok: true, result: true });
      }
      return json(res, 404, { ok: false, description: 'Not Found: method not found' });
    }

    return json(res, 404, { message: `fake-stores: no route for ${req.method} ${p}` });
  }

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      requests.push({ method: req.method, path: new URL(req.url, 'http://x').pathname, headers: req.headers, size: body.length });
      if (req.headers['content-length'] && Number(req.headers['content-length']) !== body.length) {
        res.writeHead(400);
        return res.end('content-length mismatch');
      }
      handle(req, res, body).catch((error) => {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: `fake-stores crashed: ${error.message}` }));
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    state,
    requests,
    uploads,
    dir,
    /** Make the next `times` matching requests fail with this status. */
    fail(method, match, status, body = { message: 'injected failure' }, times = 1, headers = {}) {
      failures.push({ method, match, status, body, times, headers });
    },
    reset() {
      Object.assign(state, defaultState());
      requests.length = 0;
      uploads.length = 0;
      failures.length = 0;
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
