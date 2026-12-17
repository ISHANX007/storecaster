#!/usr/bin/env node
// Writes a tiny, fake but well-formed signed release APK plus a storecaster.json into a folder,
// so the GitHub Action and the docs can be tried without a real app. Usage: node scripts/make-sample.js <dir>

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { writeApk } from '../test/helpers/fixtures.js';

const dir = path.resolve(process.argv[2] || 'sample');
mkdirSync(path.join(dir, 'release-notes'), { recursive: true });
writeApk(path.join(dir, 'app-release.apk'), { versionCode: 1, versionName: '1.0.0', packageName: 'com.example.hello' });
writeFileSync(path.join(dir, 'release-notes', 'default.txt'), 'First release.\n');
writeFileSync(
  path.join(dir, 'storecaster.json'),
  `${JSON.stringify(
    {
      app: { name: 'Hello', packageName: 'com.example.hello' },
      artifacts: { apk: 'app-release.apk' },
      releaseNotes: 'release-notes',
      stores: { telegram: { botToken: 'env:TELEGRAM_BOT_TOKEN', chatId: 'env:TELEGRAM_CHAT_ID' } },
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`sample release written to ${dir}\n`);
