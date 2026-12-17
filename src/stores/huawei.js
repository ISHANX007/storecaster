// Huawei AppGallery, through the AppGallery Connect Publishing API:
// token -> upload URL -> PUT the file -> attach it to the app -> (AAB: wait for compile)
// -> set "What's new" -> submit.

import { HttpError, sleep } from '../http.js';
import { registerSecret } from '../log.js';
import { fit, notesFor, notesLanguages } from '../notes.js';
import { explainAuth, StoreError } from './common.js';

async function token(ctx) {
  if (ctx.cache.token) return ctx.cache.token;
  const v = ctx.values;
  try {
    const res = await ctx.http(`${v.apiUrl}/api/oauth2/v1/token`, {
      method: 'POST',
      json: { client_id: v.clientId, client_secret: v.clientSecret, grant_type: 'client_credentials' },
    });
    if (!res.data?.access_token) throw new StoreError(`Huawei did not give an access token: ${res.data?.ret?.msg || ''}`.trim());
    registerSecret(res.data.access_token);
    ctx.cache.token = res.data.access_token;
    return ctx.cache.token;
  } catch (error) {
    throw explainAuth(error, 'Huawei', 'API client (client ID and secret)');
  }
}

class HuaweiRet extends StoreError {}

async function call(ctx, path, opts = {}, what = 'request') {
  const v = ctx.values;
  let res;
  try {
    res = await ctx.http(`${v.apiUrl}${path}`, {
      ...opts,
      headers: { client_id: v.clientId, authorization: `Bearer ${await token(ctx)}`, ...(opts.headers || {}) },
    });
  } catch (error) {
    throw explainAuth(error, 'Huawei', 'API client');
  }
  const ret = res.data?.ret;
  if (ret && Number(ret.code) !== 0) {
    const err = new HuaweiRet(`Huawei: ${what} failed: ${ret.msg || ret.code}`);
    err.code = Number(ret.code);
    throw err;
  }
  return res;
}

async function appId(ctx) {
  if (ctx.values.appId) return ctx.values.appId;
  if (ctx.cache.appId) return ctx.cache.appId;
  const { data } = await call(ctx, '/api/publish/v2/appid-list', { query: { packageName: ctx.app.packageName } }, 'finding the app');
  const id = data?.appids?.[0]?.value;
  if (!id) throw new StoreError(`Huawei has no app ${ctx.app.packageName} for this API client.`, { hint: 'Create the app in AppGallery Connect first, or set appId.' });
  ctx.cache.appId = String(id);
  return ctx.cache.appId;
}

const RELEASE_STATES = {
  0: 'released', 1: 'release rejected', 2: 'removed', 3: 'releasing', 4: 'under review', 5: 'updating', 6: 'removed by Huawei',
  7: 'draft', 8: 'update rejected', 9: 'removed by Huawei', 10: 'removed by you', 11: 'release canceled', 12: 'scheduled',
};

export default {
  id: 'huawei',
  name: 'Huawei AppGallery',
  accepts: ['aab', 'apk'],
  docs: 'docs/stores.md#huawei-appgallery',
  fields: {
    clientId: { env: 'HUAWEI_CLIENT_ID', required: true, description: 'API client ID (AppGallery Connect > Users and permissions > API key > Connect API)' },
    clientSecret: { env: 'HUAWEI_CLIENT_SECRET', secret: true, required: true, description: 'API client secret' },
    appId: { env: 'HUAWEI_APP_ID', description: 'App ID (found from the package name when empty)' },
    submit: { type: 'boolean', default: true, description: 'Submit for review (false = upload only)' },
    defaultLanguage: { default: 'en-US' },
    compileTimeoutMinutes: { type: 'number', default: 30, description: 'How long to wait for Huawei to process an AAB' },
    apiUrl: { default: 'https://connect-api.cloud.huawei.com' },
  },

  async check(ctx) {
    await token(ctx);
    return `signed in; app ID ${await appId(ctx)}`;
  },

  async status(ctx) {
    const id = await appId(ctx);
    const { data } = await call(ctx, '/api/publish/v2/app-info', { query: { appId: id } }, 'reading the app');
    const info = data?.appInfo || {};
    const state = RELEASE_STATES[info.releaseState] ?? (info.releaseState !== undefined ? `state ${info.releaseState}` : 'unknown');
    return {
      live: info.versionNumber && info.releaseState === 0 ? { versionName: info.versionNumber } : undefined,
      note: `${info.versionNumber ? `version ${info.versionNumber}, ` : ''}${state} (Huawei does not show versionCodes here)`,
    };
  },

  describe(ctx, release) {
    return `upload the ${release.kind.toUpperCase()}${ctx.values.submit ? ' and submit it for review' : ''}`;
  },

  async publish(ctx, release) {
    const v = ctx.values;
    const id = await appId(ctx);
    const suffix = release.kind;
    const size = release.info.size;
    ctx.log.info(`uploading ${release.fileName} to AppGallery`);
    const { data: urlData } = await call(
      ctx,
      '/api/publish/v2/upload-url/for-obs',
      { query: { appId: id, fileName: release.fileName, contentLength: size, suffix } },
      'getting an upload URL',
    );
    const info = urlData?.urlInfo;
    if (!info?.url) throw new StoreError('Huawei did not return an upload URL.');
    const headers = { ...(info.headers || {}) };
    delete headers.Host;
    delete headers.host;
    await ctx.http(info.url, { method: info.method || 'PUT', file: release.file, headers, retries: 2 });

    const { data: fileData } = await call(
      ctx,
      '/api/publish/v2/app-file-info',
      {
        method: 'PUT',
        query: { appId: id },
        json: { fileType: 5, files: [{ fileName: release.fileName, fileDestUrl: info.objectId, size: String(size) }] },
      },
      'attaching the file',
    );

    if (release.kind === 'aab') {
      const pkgId = fileData?.pkgVersion?.[0];
      if (pkgId) {
        const deadline = Date.now() + v.compileTimeoutMinutes * 60_000;
        ctx.log.info('waiting for Huawei to process the AAB');
        for (;;) {
          const { data } = await call(ctx, '/api/publish/v2/aab/complile/status', { query: { appId: id, pkgIds: pkgId } }, 'checking the AAB');
          const s = Number(data?.pkgStateList?.[0]?.aabCompileStatus);
          if (s === 2) break;
          if (s !== 0 && s !== 1) throw new StoreError('Huawei could not process the AAB.', { hint: 'Check the AAB in AppGallery Connect; App Signing must be enabled for AAB uploads.' });
          if (Date.now() > deadline) throw new StoreError(`Huawei was still processing the AAB after ${v.compileTimeoutMinutes} minutes.`);
          await sleep(ctx.pollMs ?? 10_000);
        }
      }
    }

    for (const lang of notesLanguages(release.notes, v.defaultLanguage)) {
      const text = notesFor(release.notes, lang);
      if (!text) continue;
      const { text: newFeatures, cut } = fit(text, 500);
      if (cut) ctx.log.warn(`AppGallery notes for ${lang} cut to 500 characters`);
      await call(ctx, '/api/publish/v2/app-language-info', { method: 'PUT', query: { appId: id }, json: { lang, newFeatures } }, `saving notes for ${lang}`);
    }

    const url = 'https://developer.huawei.com/consumer/en/service/josp/agc/index.html';
    if (!v.submit) return { state: 'draft', versionCode: release.info.versionCode, url, message: 'uploaded, not submitted' };
    for (let attempt = 1; ; attempt++) {
      try {
        await call(ctx, '/api/publish/v2/app-submit', { method: 'POST', query: { appId: id } }, 'submitting');
        break;
      } catch (error) {
        // "The file is being processed, try again in 2-5 minutes."
        if (error instanceof HuaweiRet && error.code === 204144660 && attempt < 6) {
          ctx.log.info('Huawei is still processing the file; trying again shortly');
          await sleep(ctx.pollMs ? ctx.pollMs : 60_000);
          continue;
        }
        if (error instanceof HttpError) throw error;
        throw error;
      }
    }
    return { state: 'in-review', versionCode: release.info.versionCode, url, message: 'submitted for review' };
  },
};
