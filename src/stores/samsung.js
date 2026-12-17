// Samsung Galaxy Store, through the Galaxy Store Developer API (Content Publish API):
// access token from a service account JWT -> create an update -> upload the binary ->
// register it -> set "What's new" -> submit.

import { HttpError, sleep } from '../http.js';
import { normalizePrivateKey, signJwt } from '../jwt.js';
import { registerSecret } from '../log.js';
import { fit, notesFor } from '../notes.js';
import { explainAuth, maxOf, StoreError } from './common.js';

// Galaxy Store wants 3-letter language codes.
const LANG3 = {
  en: 'ENG', hi: 'HIN', ko: 'KOR', ja: 'JPN', zh: 'CHI', de: 'GER', fr: 'FRE', es: 'SPA', it: 'ITA', pt: 'POR', ru: 'RUS',
  ar: 'ARA', bn: 'BEN', ta: 'TAM', te: 'TEL', mr: 'MAR', gu: 'GUJ', kn: 'KAN', ml: 'MAL', pa: 'PAN', or: 'ORI', ur: 'URD',
  id: 'IND', ms: 'MAY', th: 'THA', vi: 'VIE', tr: 'TUR', nl: 'DUT', pl: 'POL', sv: 'SWE', uk: 'UKR',
};
export const toLang3 = (lang) => (String(lang).length === 3 ? String(lang).toUpperCase() : LANG3[String(lang).slice(0, 2).toLowerCase()] || 'ENG');

async function token(ctx) {
  if (ctx.cache.token) return ctx.cache.token;
  const v = ctx.values;
  if (v.accessToken) {
    ctx.cache.token = v.accessToken;
    return v.accessToken;
  }
  const now = Math.floor(Date.now() / 1000);
  const jwt = signJwt({ iss: v.serviceAccountId, scopes: ['publishing'], iat: now, exp: now + 15 * 60 }, normalizePrivateKey(v.privateKey));
  try {
    const res = await ctx.http(`${v.apiUrl}/auth/accessToken`, { method: 'POST', headers: { authorization: `Bearer ${jwt}` }, json: {} });
    const t = res.data?.createdItem?.accessToken;
    if (!res.data?.ok || !t) throw new StoreError(`Samsung did not give an access token: ${res.data?.errorMsg || res.text?.slice(0, 200)}`);
    registerSecret(t);
    ctx.cache.token = t;
    return t;
  } catch (error) {
    throw explainAuth(error, 'Samsung', 'service account ID and private key');
  }
}

/** Throw on Samsung's "200 but failed" answers. */
function checkBody(data, what) {
  if (!data || typeof data !== 'object') return data;
  const code = data.resultCode ?? data.errorCode;
  if (data.ok === false || (code !== undefined && String(code) !== '0000' && String(code) !== '0')) {
    throw new StoreError(`Samsung: ${what} failed: ${data.resultMessage || data.errorMsg || code}`);
  }
  return data;
}

async function call(ctx, pathOrUrl, opts = {}, what = 'request') {
  const v = ctx.values;
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${v.apiUrl}${pathOrUrl}`;
  const headers = { authorization: `Bearer ${await token(ctx)}`, 'service-account-id': v.serviceAccountId, ...(opts.headers || {}) };
  let res;
  try {
    res = await ctx.http(url, { ...opts, headers, okStatus: [200, 201, 202, 204, 303] });
  } catch (error) {
    throw explainAuth(error, 'Samsung', 'service account');
  }
  // Long jobs answer 303 with a Location to poll until it is done.
  let polls = 0;
  while (res.status === 303 && res.headers.location) {
    if (++polls > (ctx.maxPolls ?? 90)) throw new StoreError(`Samsung: ${what} did not finish in time.`);
    await sleep(ctx.pollMs ?? 10_000);
    const loc = new URL(res.headers.location, url).toString();
    if (new URL(loc).host !== new URL(url).host) throw new StoreError('Samsung sent an unexpected redirect; stopping.');
    res = await ctx.http(loc, { headers, okStatus: [200, 201, 202, 204, 303] });
  }
  checkBody(res.data, what);
  return res;
}

async function contentInfo(ctx) {
  const { data } = await call(ctx, '/seller/contentInfo', { query: { contentId: ctx.values.contentId } }, 'reading the app');
  const list = Array.isArray(data) ? data : data ? [data] : [];
  if (!list.length) throw new StoreError(`Samsung has no app with content ID ${ctx.values.contentId} for this service account.`);
  return list;
}

const binaryCodes = (item) => (item.binaryList || []).map((b) => Number(b.versionCode)).filter((n) => Number.isFinite(n));
const EDITABLE = new Set(['REGISTERING', 'UPDATING']);

async function uploadBinary(ctx, release) {
  const v = ctx.values;
    ctx.log.info(`uploading ${release.fileName} to Galaxy Store`);
    const session = await call(ctx, '/seller/createUploadSessionId', { method: 'POST' }, 'starting the upload');
    const sessionId = session.data?.sessionId;
    if (!sessionId) throw new StoreError('Samsung did not return an upload session.');
    const up = await call(
      ctx,
      v.uploadUrl,
      { method: 'POST', multipart: [{ name: 'file', file: release.file }, { name: 'sessionId', value: sessionId }] },
      'uploading the file',
    );
    const fileKey = up.data?.fileKey;
    if (!fileKey) throw new StoreError('Samsung did not return a file key for the upload.');

    await call(
      ctx,
      '/seller/v2/content/binary',
      { method: 'POST', json: { contentId: v.contentId, gms: v.gms ? 'Y' : 'N', filekey: fileKey } },
      'adding the binary',
    );
}

export default {
  id: 'samsung',
  name: 'Samsung Galaxy Store',
  accepts: ['apk', 'aab'],
  docs: 'docs/stores.md#samsung-galaxy-store',
  fields: {
    contentId: { env: 'SAMSUNG_CONTENT_ID', required: true, description: 'Content ID of the app (12 digits, from Seller Portal)' },
    serviceAccountId: { env: 'SAMSUNG_SERVICE_ACCOUNT_ID', required: true, description: 'Service account ID from Seller Portal > Assistance > API Service' },
    privateKey: { env: 'SAMSUNG_PRIVATE_KEY', secret: true, suggest: true, description: 'Private key of the service account (PEM text or file:path)' },
    accessToken: { env: 'SAMSUNG_ACCESS_TOKEN', secret: true, description: 'Or an access token you already made' },
    gms: { type: 'boolean', default: true, description: 'The app uses Google Mobile Services' },
    submit: { type: 'boolean', default: true, description: 'Submit for review (false = save the update only)' },
    defaultLanguage: { default: 'en-US', description: 'Language used for the "What\'s new" text' },
    apiUrl: { default: 'https://devapi.samsungapps.com' },
    uploadUrl: { default: 'https://seller.samsungapps.com/galaxyapi/fileUpload' },
  },
  validate(v) {
    if (!v.privateKey && !v.accessToken) return 'set privateKey (SAMSUNG_PRIVATE_KEY) or accessToken (SAMSUNG_ACCESS_TOKEN)';
    return null;
  },
  envReady: (env) => Boolean(env.SAMSUNG_PRIVATE_KEY || env.SAMSUNG_ACCESS_TOKEN),

  async check(ctx) {
    await token(ctx);
    const list = await contentInfo(ctx);
    return `signed in; app "${list[0].appTitle || ctx.values.contentId}" is ${list.map((i) => i.contentStatus).join(', ')}`;
  },

  async status(ctx) {
    const list = await contentInfo(ctx);
    const live = list.find((i) => i.contentStatus === 'FOR_SALE');
    const other = list.find((i) => i.contentStatus !== 'FOR_SALE');
    // Binaries in an update still being edited don't count: a run that failed at "submit"
    // must be able to try again with the same file.
    const all = list.filter((i) => !EDITABLE.has(i.contentStatus)).flatMap(binaryCodes);
    const liveVc = live ? maxOf(binaryCodes(live)) : undefined;
    return {
      live: liveVc ? { versionCode: liveVc, versionName: live.binaryList?.find((b) => Number(b.versionCode) === liveVc)?.versionName } : undefined,
      pending: other ? { versionCode: maxOf(binaryCodes(other)), state: String(other.contentStatus).toLowerCase() } : undefined,
      highestVersionCode: maxOf(all),
      note: list.map((i) => i.contentStatus).join(', '),
    };
  },

  describe(ctx, release) {
    return `create an update, upload the ${release.kind.toUpperCase()}${ctx.values.submit ? ' and submit it for review' : ' and save it'}`;
  },

  async publish(ctx, release) {
    const v = ctx.values;
    let list = await contentInfo(ctx);
    const all = list.filter((i) => !EDITABLE.has(i.contentStatus)).flatMap(binaryCodes);
    const highest = maxOf(all);
    if (!ctx.force && highest !== undefined && release.info.versionCode <= highest) {
      throw new StoreError(`Galaxy Store already has versionCode ${highest}; this file is ${release.info.versionCode}.`, {
        hint: 'Bump versionCode, or pass --force.',
      });
    }
    const inReview = list.find((i) => /REVIEW|SUBMITTED|PRE_REVIEW/.test(String(i.contentStatus)));
    if (inReview) {
      throw new StoreError(`Galaxy Store: a version is ${inReview.contentStatus}, so a new update can't start yet.`, {
        hint: 'Wait for the review to end (or cancel it in Seller Portal), then run again.',
      });
    }
    if (!list.some((i) => EDITABLE.has(i.contentStatus))) {
      ctx.log.info('creating a new Galaxy Store update');
      await call(ctx, '/seller/contentUpdate', { method: 'POST', json: { contentId: v.contentId } }, 'creating the update');
      list = await contentInfo(ctx);
    }

    const editing = list.find((i) => EDITABLE.has(i.contentStatus));
    if (editing && binaryCodes(editing).includes(release.info.versionCode)) {
      ctx.log.info(`versionCode ${release.info.versionCode} is already in this update; going on to submit`);
    } else {
      await uploadBinary(ctx, release);
    }

    const text = notesFor(release.notes, v.defaultLanguage);
    if (text) {
      const { text: newFeature } = fit(text, 4000);
      await call(
        ctx,
        '/seller/contentUpdate',
        { method: 'POST', json: { contentId: v.contentId, defaultLanguageCode: toLang3(v.defaultLanguage), newFeature } },
        'saving "What\'s new"',
      );
    }

    const url = 'https://seller.samsungapps.com/content/common/summaryContentList.as';
    if (!v.submit) return { state: 'draft', versionCode: release.info.versionCode, url, message: 'update saved in Seller Portal, not submitted' };
    try {
      await call(ctx, '/seller/contentSubmit', { method: 'POST', json: { contentId: v.contentId } }, 'submitting');
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new StoreError(`${error.message}`, {
        hint: 'The file is uploaded. Open Seller Portal to see what is missing (often a required field), then submit there.',
        cause: error,
      });
    }
    return { state: 'in-review', versionCode: release.info.versionCode, url, message: 'submitted for review' };
  },
};
