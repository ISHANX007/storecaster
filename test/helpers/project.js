// A throwaway project folder wired to the fake stores: keys, config, files, release notes.
// run() calls the real CLI in-process and captures what it prints.

import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { main } from '../../src/cli.js';
import { startFakeStores } from './fake-stores.js';
import { tmpDir, writeAab, writeApk, makeCert } from './fixtures.js';

export const SECRETS = {
  amazonSecret: 'amzn-client-secret-SHOULD-NOT-LEAK-1',
  samsungServiceAccount: 'sa-0f1e2d3c4b5a',
  huaweiSecret: 'huawei-secret-SHOULD-NOT-LEAK-2',
  indusKey: 'indus-key-SHOULD-NOT-LEAK-3',
  githubToken: 'ghp_FakeGithubTokenShouldNotLeak1234567890',
  telegramToken: '123456789:AAFakeTelegramBotTokenForTests_abcdefghij',
  keystorePassword: 'keystore-pass-SHOULD-NOT-LEAK-4',
};

export async function makeProject({ stores, config: extra = {}, versionCode = 42, notes = true } = {}) {
  const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const samsung = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const fake = await startFakeStores({ googlePublicKey: google.publicKey, samsungPublicKey: samsung.publicKey, secrets: SECRETS });
  const dir = tmpDir('storecaster-project-');
  const googlePem = google.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const sa = {
    type: 'service_account',
    project_id: 'hello',
    private_key_id: 'kid1',
    private_key: googlePem,
    client_email: 'publisher@hello.iam.gserviceaccount.com',
    token_uri: `${fake.base}/google/token`,
  };
  writeFileSync(path.join(dir, 'play-sa.json'), JSON.stringify(sa));
  writeFileSync(path.join(dir, 'samsung.pem'), samsung.privateKey.export({ type: 'pkcs8', format: 'pem' }));
  writeFileSync(path.join(dir, 'upload.jks'), Buffer.alloc(300, 9));

  const cert = makeCert();
  writeAab(path.join(dir, 'app-release.aab'), { versionCode, cert });
  writeApk(path.join(dir, 'app-release.apk'), { versionCode, cert, abis: ['arm64-v8a'] });

  if (notes) {
    mkdirSync(path.join(dir, 'release-notes'));
    writeFileSync(path.join(dir, 'release-notes', 'default.txt'), '- Faster startup\n- Fixed login on Android 15');
    writeFileSync(path.join(dir, 'release-notes', 'hi-IN.txt'), '- तेज़ शुरुआत');
  }

  const all = {
    googlePlay: { serviceAccount: 'file:play-sa.json', apiUrl: `${fake.base}/google` },
    amazon: { appId: fake.state.amazon.appId, clientId: 'amzn1.application-oa2-client.x', clientSecret: 'env:AMAZON_CLIENT_SECRET', apiUrl: `${fake.base}/amazon`, authUrl: `${fake.base}/amazon/auth` },
    samsung: { contentId: fake.state.samsung.contentId, serviceAccountId: SECRETS.samsungServiceAccount, privateKey: 'file:samsung.pem', apiUrl: `${fake.base}/samsung`, uploadUrl: `${fake.base}/samsung-upload/galaxyapi/fileUpload` },
    huawei: { clientId: '1234', clientSecret: 'env:HUAWEI_CLIENT_SECRET', apiUrl: `${fake.base}/huawei` },
    indus: { apiKey: 'env:INDUS_API_KEY', apiUrl: `${fake.base}/indus` },
    github: { repo: fake.state.github.repo, token: 'env:GH_RELEASE_TOKEN', apiUrl: `${fake.base}/github` },
    telegram: { botToken: 'env:TELEGRAM_BOT_TOKEN', chatId: '@hellonews', apiUrl: `${fake.base}/telegram`, pin: true },
  };
  const chosen = stores || Object.keys(all);
  const config = {
    app: { name: 'Hello', packageName: 'com.example.hello' },
    artifacts: { aab: 'app-release.aab', apk: 'app-release.apk' },
    releaseNotes: notes ? 'release-notes' : undefined,
    ...extra,
    stores: Object.fromEntries(chosen.map((id) => [id, { ...all[id], ...(extra.stores?.[id] || {}) }])),
  };
  writeFileSync(path.join(dir, 'storecaster.json'), `// test config\n${JSON.stringify(config, null, 2)}\n`);

  const env = {
    AMAZON_CLIENT_SECRET: SECRETS.amazonSecret,
    HUAWEI_CLIENT_SECRET: SECRETS.huaweiSecret,
    INDUS_API_KEY: `Authorization: O-Bearer ${SECRETS.indusKey}`,
    GH_RELEASE_TOKEN: SECRETS.githubToken,
    TELEGRAM_BOT_TOKEN: SECRETS.telegramToken,
    STORECASTER_POLL_MS: '5',
    STORECASTER_RETRY_BASE_MS: '5',
    NO_COLOR: '1',
  };

  async function run(args, { input = '', tty = false, envExtra = {} } = {}) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdin = new PassThrough();
    stdin.isTTY = tty;
    let out = '';
    let err = '';
    stdout.on('data', (c) => (out += c));
    stderr.on('data', (c) => (err += c));
    if (input) setTimeout(() => stdin.write(input), 20);
    const code = await main(args, { stdout, stderr, stdin, env: { ...env, ...envExtra }, cwd: dir });
    return { code, out, err, all: out + err };
  }

  return { dir, fake, env, run, cert, config, close: () => fake.close() };
}
