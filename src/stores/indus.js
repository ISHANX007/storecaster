// Indus Appstore (PhonePe), through its Developer API:
// one multipart upload of the APK/AAB with release notes; Indus then reviews it.

import { existsSync } from 'node:fs';
import { registerSecret } from '../log.js';
import { fit, notesFor } from '../notes.js';
import { collectVersionCodes, explainAuth, maxOf, StoreError } from './common.js';

/** People paste "Authorization: O-Bearer xyz" or "Bearer xyz"; keep only the key. */
export function cleanIndusKey(key) {
  return String(key || '')
    .trim()
    .replace(/^authorization:\s*/i, '')
    .replace(/^(o-)?bearer\s+/i, '')
    .trim();
}

async function call(ctx, path, opts = {}) {
  const key = cleanIndusKey(ctx.values.apiKey);
  registerSecret(key);
  try {
    return await ctx.http(`${ctx.values.apiUrl}${path}`, { ...opts, headers: { authorization: `O-Bearer ${key}`, ...(opts.headers || {}) } });
  } catch (error) {
    throw explainAuth(error, 'Indus Appstore', 'API key');
  }
}

export default {
  id: 'indus',
  name: 'Indus Appstore',
  accepts: ['apk', 'aab'],
  docs: 'docs/stores.md#indus-appstore',
  fields: {
    apiKey: { env: 'INDUS_API_KEY', secret: true, required: true, description: 'API key from the Indus Developer Console' },
    keystore: { env: 'INDUS_KEYSTORE', type: 'path', description: 'Keystore file, needed to upload an AAB' },
    keystorePassword: { env: 'INDUS_KEYSTORE_PASSWORD', secret: true },
    keyAlias: { env: 'INDUS_KEY_ALIAS' },
    keyPassword: { env: 'INDUS_KEY_PASSWORD', secret: true },
    apiUrl: { default: 'https://developer-api.phonepeappstore.com/devtools' },
  },
  validate(v) {
    if (v.keystore && !(v.keystorePassword && v.keyAlias && v.keyPassword)) return 'with a keystore, also set keystorePassword, keyAlias and keyPassword';
    return null;
  },
  /** Indus can only take an AAB when it can sign the APKs itself. */
  canTake(values, kind) {
    return kind !== 'aab' || Boolean(values.keystore);
  },

  async check(ctx) {
    const { data } = await call(ctx, `/app/details/${encodeURIComponent(ctx.app.packageName)}`);
    return `signed in; app ${data?.appName || data?.packageName || ctx.app.packageName} found`;
  },

  async status(ctx) {
    const pkg = encodeURIComponent(ctx.app.packageName);
    const { data } = await call(ctx, `/app/details/${pkg}`);
    let codes = collectVersionCodes(data);
    if (!codes.length) {
      const versions = await call(ctx, `/app/versions/${pkg}`).catch(() => null);
      codes = collectVersionCodes(versions?.data);
    }
    const status = data?.status || data?.appStatus || data?.releaseStatus;
    return { highestVersionCode: maxOf(codes), note: [status && `status ${status}`, codes.length && `versionCode ${maxOf(codes)}`].filter(Boolean).join(', ') || 'app found' };
  },

  describe(ctx, release) {
    return `upload the ${release.kind.toUpperCase()} as a new version for review`;
  },

  async publish(ctx, release) {
    const v = ctx.values;
    const parts = [{ name: 'file', file: release.file }];
    if (release.kind === 'aab') {
      if (!v.keystore) throw new StoreError('Indus needs your keystore to accept an AAB.', { hint: 'Set keystore, keystorePassword, keyAlias and keyPassword, or give an APK.' });
      if (!existsSync(v.keystore)) throw new StoreError(`Indus keystore not found: ${v.keystore}`);
      parts.push(
        { name: 'file', file: v.keystore, contentType: 'application/octet-stream' },
        { name: 'keyPassword', value: v.keyPassword },
        { name: 'keystoreAlias', value: v.keyAlias },
        { name: 'keystorePassword', value: v.keystorePassword },
      );
    }
    const text = notesFor(release.notes, 'en-IN');
    if (text) parts.push({ name: 'releaseNotes', value: fit(text, 500).text });
    ctx.log.info(`uploading ${release.fileName} to Indus Appstore`);
    const { data } = await call(ctx, `/${release.kind}/upgrade/${encodeURIComponent(ctx.app.packageName)}`, { method: 'POST', multipart: parts, retries: 1 });
    const message = typeof data === 'object' && data ? data.message || data.status || 'uploaded; Indus will review it' : 'uploaded; Indus will review it';
    return { state: 'in-review', versionCode: release.info.versionCode, url: 'https://developer.indusappstore.com/', message: String(message) };
  },
};
