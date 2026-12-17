import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { loadNotes, notesFor, notesLanguages, normalizeLang, fit, hasNotes } from '../../src/notes.js';
import { loadConfig, parseJsonc, ConfigError, resolveRef } from '../../src/config.js';
import { request, safeUrl, errorMessageFrom, HttpError } from '../../src/http.js';
import { redact, registerSecret, createLogger } from '../../src/log.js';
import { normalizePrivateKey, signJwt, decodeJwt } from '../../src/jwt.js';
import { fillTemplate, collectVersionCodes } from '../../src/stores/common.js';
import { cleanIndusKey } from '../../src/stores/indus.js';
import { toLang3 } from '../../src/stores/samsung.js';
import { storeId } from '../../src/stores/index.js';
import { parseStoreList, planFormats, applyOverrides } from '../../src/publish.js';
import { STORES } from '../../src/stores/index.js';
import { tmpDir } from '../helpers/fixtures.js';

// ---------- notes ----------
test('notes: folder with default and language files', () => {
  const d = tmpDir();
  writeFileSync(path.join(d, 'default.txt'), '\uFEFFFixes\r\n');
  writeFileSync(path.join(d, 'hi_in.txt'), 'सुधार');
  writeFileSync(path.join(d, 'pt-BR.md'), 'Correções');
  writeFileSync(path.join(d, 'README'), 'ignored');
  const n = loadNotes(d);
  assert.equal(n.default, 'Fixes');
  assert.deepEqual(Object.keys(n.byLang).sort(), ['hi-IN', 'pt-BR']);
  assert.equal(notesFor(n, 'hi'), 'सुधार');
  assert.equal(notesFor(n, 'pt-PT'), 'Correções');
  assert.equal(notesFor(n, 'de-DE'), 'Fixes');
  assert.deepEqual(notesLanguages(n, 'en-US'), ['en-US', 'hi-IN', 'pt-BR']);
});

test('notes: plain text, escaped newlines, files, and missing files', () => {
  assert.equal(loadNotes('Line one\\nLine two').default, 'Line one\nLine two');
  assert.equal(hasNotes(loadNotes(undefined)), false);
  assert.throws(() => loadNotes('notes/missing.txt'), /not found/);
  assert.equal(normalizeLang('zh_hans_cn'), 'zh-Hans-CN');
  const { text, cut } = fit('word '.repeat(200), 50);
  assert.equal(cut, true);
  assert.ok(text.length <= 50 && text.endsWith('…'));
});

// ---------- config ----------
test('config: JSON with comments and trailing commas', () => {
  assert.deepEqual(parseJsonc('// c\n{ "a": "http://x//y", /* b */ "b": [1,2,], }'), { a: 'http://x//y', b: [1, 2] });
  assert.throws(() => parseJsonc('{ "a": }', 'x.json'), ConfigError);
});

test('config: env and file references, secrets registered', () => {
  const d = tmpDir();
  writeFileSync(path.join(d, 'k.txt'), 'file-secret-value-123');
  assert.equal(resolveRef('env:FOO', { env: { FOO: 'bar' } }), 'bar');
  assert.equal(resolveRef('env:NOPE', { env: {} }), undefined);
  assert.equal(resolveRef('file:k.txt', { baseDir: d, secret: true }), 'file-secret-value-123');
  assert.equal(redact('x file-secret-value-123 y'), 'x <secret> y');
  assert.equal(resolveRef('a-${X}-b', { env: { X: '1' } }), 'a-1-b');
  assert.throws(() => resolveRef('file:nope', { baseDir: d }), /file not found/);
});

test('config: file mode uses only listed stores, checks keys and types', () => {
  const d = tmpDir();
  writeFileSync(path.join(d, 'storecaster.json'), JSON.stringify({ app: { packageName: 'a.b' }, stores: { telegram: { botToken: 'env:TG', chatId: '@x', pin: 'yes' }, indus: { enabled: false } } }));
  const c = loadConfig({ cwd: d, env: { TG: '1:abcdefghijklmnop' } });
  assert.deepEqual(Object.keys(c.stores), ['telegram']);
  assert.equal(c.stores.telegram.values.pin, true);
  assert.equal(c.stores.telegram.values.maxFileMb, 50);
  writeFileSync(path.join(d, 'storecaster.json'), JSON.stringify({ stores: { telegram: { botTokn: 'x' } } }));
  assert.throws(() => loadConfig({ cwd: d, env: {} }), /botTokn is not a known setting/);
  writeFileSync(path.join(d, 'storecaster.json'), JSON.stringify({ stores: { rustore: {} } }));
  assert.throws(() => loadConfig({ cwd: d, env: {} }), /not a supported store/);
  writeFileSync(path.join(d, 'storecaster.json'), JSON.stringify({ stores: { googlePlay: { serviceAccount: '{}', rollout: 2 } } }));
  assert.throws(() => loadConfig({ cwd: d, env: {} }), /rollout/);
  writeFileSync(path.join(d, 'storecaster.json'), JSON.stringify({ stores: { telegram: { botToken: 'x', chatId: '1', silent: 'maybe' } } }));
  assert.throws(() => loadConfig({ cwd: d, env: {} }), /true or false/);
});

test('config: without a file, stores come from environment variables', () => {
  const d = tmpDir();
  const env = { PLAY_SERVICE_ACCOUNT_JSON: '{}', SAMSUNG_CONTENT_ID: '1', SAMSUNG_SERVICE_ACCOUNT_ID: '2', GITHUB_TOKEN: 'ghs_x', GITHUB_REPOSITORY: 'a/b', AMAZON_APP_ID: 'x' };
  let c = loadConfig({ cwd: d, env });
  assert.deepEqual(Object.keys(c.stores), ['googlePlay']); // samsung needs a key, github is opt-in, amazon incomplete
  c = loadConfig({ cwd: d, env: { ...env, SAMSUNG_ACCESS_TOKEN: 't' }, only: ['github'] });
  assert.deepEqual(Object.keys(c.stores), ['googlePlay', 'samsung', 'github']);
  assert.equal(c.bundletool, null);
  c = loadConfig({ cwd: d, env: { STORECASTER_BUNDLETOOL: 'bundletool', STORECASTER_KEYSTORE: 'k.jks' } });
  assert.equal(c.bundletool.command, 'bundletool');
});

// ---------- http ----------
function server(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${s.address().port}`, close: () => new Promise((r) => s.close(r)) }));
  });
}

test('http: retries 503 and honours Retry-After, does not retry 400', async () => {
  let hits = 0;
  const s = await server((req, res) => {
    hits += 1;
    if (req.url === '/flaky' && hits < 3) {
      res.writeHead(503, { 'retry-after': '0' });
      return res.end('busy');
    }
    if (req.url === '/bad') {
      res.writeHead(400, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'nope' } }));
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  try {
    const r = await request(`${s.url}/flaky`, { retryBaseMs: 1 });
    assert.equal(r.data.ok, true);
    assert.equal(hits, 3);
    hits = 0;
    await assert.rejects(request(`${s.url}/bad`, { retryBaseMs: 1 }), (e) => e instanceof HttpError && e.status === 400 && /nope/.test(e.message));
    assert.equal(hits, 1);
  } finally {
    await s.close();
  }
});

test('http: streamed multipart and file bodies have exact lengths', async () => {
  const d = tmpDir();
  const f = path.join(d, 'big.apk');
  writeFileSync(f, Buffer.alloc(3 * 1024 * 1024 + 17, 5));
  const s = await server((req, res) => {
    let n = 0;
    req.on('data', (c) => (n += c.length));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ declared: Number(req.headers['content-length']), got: n, type: req.headers['content-type'] }));
    });
  });
  try {
    let r = await request(`${s.url}/m`, { method: 'POST', multipart: [{ name: 'file', file: f }, { name: 'note', value: 'ह' }, { name: 'skip', value: undefined }] });
    assert.equal(r.data.declared, r.data.got);
    assert.match(r.data.type, /^multipart\/form-data; boundary=/);
    r = await request(`${s.url}/f`, { method: 'PUT', file: f });
    assert.equal(r.data.got, 3 * 1024 * 1024 + 17);
    assert.equal(r.data.type, 'application/vnd.android.package-archive');
  } finally {
    await s.close();
  }
});

test('http: network errors are retried then reported without URL secrets', async () => {
  await assert.rejects(request('http://127.0.0.1:1/bot123:SECRET/sendDocument?token=x', { retries: 1, retryBaseMs: 1 }), (e) => {
    assert.doesNotMatch(e.message, /SECRET|token=x/);
    return true;
  });
  assert.equal(safeUrl('https://api.telegram.org/bot1:abc/getMe?x=1'), 'https://api.telegram.org/bot<token>/getMe');
  assert.equal(errorMessageFrom({ ret: { code: 1, msg: 'huawei says no' } }), 'huawei says no');
  assert.equal(errorMessageFrom({ errorMsg: 'samsung says no' }), 'samsung says no');
});

// ---------- log ----------
test('log: secrets and token shapes are masked', () => {
  registerSecret('my-registered-secret-value');
  const text = redact('a my-registered-secret-value b 123456789:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA ya29.abc.def ghp_abcdefghijklmnopqrstuvwxyz O-Bearer xyz123 {"client_secret":"s3cr3t"}');
  assert.doesNotMatch(text, /my-registered|AAAAAAAA|ya29\.abc|ghp_abc|xyz123|s3cr3t/);
  const lines = [];
  const log = createLogger({ stream: { write: (s) => lines.push(s), isTTY: false }, level: 'info' });
  log.debug('hidden');
  log.child('play').warn('careful my-registered-secret-value');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[play\] careful <secret>/);
});

// ---------- jwt ----------
test('jwt: private keys in every pasted form, RS256 signatures verify', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s/g, '');
  for (const form of [pem, pem.replace(/\n/g, '\\n'), Buffer.from(pem).toString('base64'), body]) {
    const token = signJwt({ iss: 'x', iat: 1 }, normalizePrivateKey(form), { kid: 'k' });
    const [h, p, s] = token.split('.');
    const v = createVerify('RSA-SHA256');
    v.update(`${h}.${p}`);
    assert.ok(v.verify(publicKey, Buffer.from(s, 'base64url')));
    assert.equal(decodeJwt(token).claims.iss, 'x');
  }
  assert.throws(() => normalizePrivateKey('not a key'));
});

// ---------- small helpers ----------
test('helpers: templates, version codes, keys, languages, store names', () => {
  assert.equal(fillTemplate('{appName} {versionName} {nope}', { appName: 'A', versionName: '1.0' }), 'A 1.0 {nope}');
  assert.deepEqual(collectVersionCodes({ a: [{ versionCode: '5' }, { version_code: 9 }], b: { versionCode: 'x' } }).sort(), [5, 9]);
  assert.equal(cleanIndusKey(' Authorization: O-Bearer abc '), 'abc');
  assert.equal(cleanIndusKey('Bearer abc'), 'abc');
  assert.equal(toLang3('hi-IN'), 'HIN');
  assert.equal(toLang3('xx'), 'ENG');
  assert.equal(storeId('galaxy'), 'samsung');
  assert.deepEqual(parseStoreList('play, tg'), ['googlePlay', 'telegram']);
  assert.throws(() => parseStoreList('rustore'), /unknown store/);
});

test('planning: each store gets a format it accepts, or a clear skip reason', () => {
  const entry = (id, values = {}) => ({ store: STORES[id], values, missing: [] });
  const aabOnly = { aab: { kind: 'aab' } };
  const plan = planFormats([entry('googlePlay'), entry('amazon'), entry('indus'), entry('indus', { keystore: 'k' })], aabOnly);
  assert.equal(plan[0].kind, 'aab');
  assert.equal(plan[1].kind, null);
  assert.match(plan[1].skipReason, /needs APK/);
  assert.equal(plan[2].kind, null);
  assert.equal(plan[3].kind, 'aab');
  const converted = planFormats([entry('amazon')], aabOnly, { bundletool: { command: 'bundletool' } });
  assert.equal(converted[0].source, 'converted');
  const o = applyOverrides([entry('googlePlay', { track: 'production', rollout: 1 }), entry('amazon', { submit: true })], { track: 'beta', rollout: '20', draft: true });
  assert.equal(o[0].values.track, 'beta');
  assert.equal(o[0].values.rollout, 0.2);
  assert.equal(o[0].values.draft, true);
  assert.equal(o[1].values.submit, false);
  assert.throws(() => applyOverrides([entry('googlePlay', {})], { rollout: '0' }), /rollout/);
});

test('init: writes a config that loads, and refuses to overwrite', async () => {
  const { init } = await import('../../src/init.js');
  const d = tmpDir();
  mkdirSync(path.join(d, 'sub'));
  init({ cwd: d, stores: ['googlePlay', 'samsung', 'telegram'] });
  const c = loadConfig({ cwd: d, env: { PLAY_SERVICE_ACCOUNT_JSON: '{}', TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: '1' } });
  assert.deepEqual(Object.keys(c.stores), ['googlePlay', 'samsung', 'telegram']);
  assert.deepEqual(c.stores.googlePlay.missing, []);
  assert.ok(c.stores.samsung.missing.length);
  assert.throws(() => init({ cwd: d }), /already exists/);
});
