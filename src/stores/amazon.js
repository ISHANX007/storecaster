// Amazon Appstore, through the App Submission API (an "edit" like Google Play):
// open edit -> replace or add the APK -> set "What's new" per listing language -> commit.

import { HttpError } from '../http.js';
import { registerSecret } from '../log.js';
import { fit, normalizeLang, notesFor } from '../notes.js';
import { explainAuth, fillTemplate, maxOf, StoreError, templateVars } from './common.js';

async function token(ctx) {
  if (ctx.cache.token) return ctx.cache.token;
  const v = ctx.values;
  try {
    const res = await ctx.http(v.authUrl, {
      method: 'POST',
      form: { grant_type: 'client_credentials', client_id: v.clientId, client_secret: v.clientSecret, scope: 'appstore::apps:readwrite' },
    });
    if (!res.data?.access_token) throw new StoreError('Amazon did not return an access token.');
    registerSecret(res.data.access_token);
    ctx.cache.token = res.data.access_token;
    return ctx.cache.token;
  } catch (error) {
    throw explainAuth(error, 'Amazon', 'security profile (client ID and secret)');
  }
}

const appBase = (ctx) => `${ctx.values.apiUrl}/api/appstore/v1/applications/${encodeURIComponent(ctx.values.appId)}`;

async function call(ctx, url, opts = {}) {
  try {
    return await ctx.http(url, { ...opts, headers: { authorization: `Bearer ${await token(ctx)}`, ...(opts.headers || {}) } });
  } catch (error) {
    if (error instanceof HttpError && error.status === 404 && url.endsWith('/edits')) {
      throw new StoreError(`Amazon has no app with ID ${ctx.values.appId} for this security profile.`, {
        hint: 'Use the App ID from the app page (it starts with amzn1.devportal.mobileapp.), and attach the security profile to App Submission API access.',
        cause: error,
      });
    }
    throw explainAuth(error, 'Amazon', 'security profile (client ID and secret)');
  }
}

const etag = (res) => res.headers.etag || res.headers.ETag;

async function openEdit(ctx) {
  const res = await call(ctx, `${appBase(ctx)}/edits`);
  if (res.data && res.data.id) return { id: res.data.id, etag: etag(res), status: res.data.status };
  return null;
}

async function deleteEdit(ctx, id) {
  const res = await call(ctx, `${appBase(ctx)}/edits/${id}`);
  await call(ctx, `${appBase(ctx)}/edits/${id}`, { method: 'DELETE', headers: { 'if-match': etag(res) }, retries: 0 });
}

/** Get a fresh edit to work in. An edit someone left open is only removed with discardOpenEdit. */
async function freshEdit(ctx, { allowDiscard }) {
  const existing = await openEdit(ctx);
  if (existing) {
    if (!allowDiscard) {
      throw new StoreError('Amazon already has an open edit (an update in progress) for this app.', {
        hint: 'Finish or delete it in the Amazon Developer Console, or set "discardOpenEdit": true to let storecaster delete it.',
      });
    }
    ctx.log.warn('deleting the open Amazon edit (discardOpenEdit is on)');
    await deleteEdit(ctx, existing.id);
  }
  try {
    const res = await call(ctx, `${appBase(ctx)}/edits`, { method: 'POST' });
    return res.data.id;
  } catch (error) {
    const status = error?.cause?.status ?? error?.status;
    if (status === 412 || status === 409) {
      throw new StoreError('Amazon will not start an update right now: the last version is probably still in review.', {
        hint: 'Wait until Amazon finishes the review (or cancel it in the console), then run again.',
        cause: error,
      });
    }
    throw error;
  }
}

async function apkCodes(ctx, editId) {
  const { data } = await call(ctx, `${appBase(ctx)}/edits/${editId}/apks`);
  const apks = Array.isArray(data) ? data : [];
  return apks.map((a) => ({ id: a.id, versionCode: Number(a.versionCode) })).filter((a) => a.id);
}

export default {
  id: 'amazon',
  name: 'Amazon Appstore',
  accepts: ['apk'],
  docs: 'docs/stores.md#amazon-appstore',
  fields: {
    appId: { env: 'AMAZON_APP_ID', required: true, description: 'App ID (amzn1.devportal.mobileapp.…)' },
    clientId: { env: 'AMAZON_CLIENT_ID', required: true, description: 'Security profile client ID' },
    clientSecret: { env: 'AMAZON_CLIENT_SECRET', secret: true, required: true, description: 'Security profile client secret' },
    submit: { type: 'boolean', default: true, description: 'Submit for review (false = leave the update as a draft)' },
    discardOpenEdit: { type: 'boolean', default: false, description: 'Delete an update someone left open in the console' },
    defaultNotes: { default: 'Bug fixes and improvements.', description: 'Used when there are no release notes (Amazon requires them)' },
    apiUrl: { default: 'https://developer.amazon.com' },
    authUrl: { default: 'https://api.amazon.com/auth/o2/token' },
  },

  async check(ctx) {
    await token(ctx);
    const open = await openEdit(ctx);
    return open ? `signed in; note: an update is already open (status ${open.status || 'unknown'})` : 'signed in, app found';
  },

  async status(ctx) {
    const open = await openEdit(ctx);
    if (open) {
      const codes = await apkCodes(ctx, open.id);
      return {
        highestVersionCode: maxOf(codes.map((c) => c.versionCode)),
        pending: { versionCode: maxOf(codes.map((c) => c.versionCode)), state: String(open.status || 'open').toLowerCase() },
        note: `an update is open (${open.status || 'in progress'})`,
      };
    }
    // A new edit starts as a copy of the live version; read its APKs, then throw it away.
    let editId;
    try {
      editId = (await call(ctx, `${appBase(ctx)}/edits`, { method: 'POST' })).data.id;
    } catch (error) {
      const status = error?.cause?.status ?? error?.status;
      if (status === 412 || status === 409) return { note: 'a version is in review (Amazon shows no details until it ends)' };
      throw error;
    }
    try {
      const codes = await apkCodes(ctx, editId);
      const vc = maxOf(codes.map((c) => c.versionCode));
      return { live: vc ? { versionCode: vc } : undefined, highestVersionCode: vc, note: vc ? `live versionCode ${vc}` : 'no APK live yet' };
    } finally {
      await deleteEdit(ctx, editId).catch(() => {});
    }
  },

  describe(ctx) {
    return `replace the APK in a new update${ctx.values.submit ? ' and submit it for review' : ' and leave it as a draft'}`;
  },

  async publish(ctx, release) {
    const v = ctx.values;
    const editId = await freshEdit(ctx, { allowDiscard: v.discardOpenEdit });
    let committed = false;
    try {
      const existing = await apkCodes(ctx, editId);
      const highest = maxOf(existing.map((a) => a.versionCode));
      if (!ctx.force && highest !== undefined && release.info.versionCode <= highest) {
        throw new StoreError(`Amazon already has versionCode ${highest}; this APK is ${release.info.versionCode}.`, {
          hint: 'Bump versionCode in your app, or pass --force if you really mean it.',
        });
      }
      ctx.log.info(`uploading ${release.fileName} to Amazon`);
      if (existing.length) {
        const first = existing[0];
        const apkRes = await call(ctx, `${appBase(ctx)}/edits/${editId}/apks/${first.id}`);
        await call(ctx, `${appBase(ctx)}/edits/${editId}/apks/${first.id}/replace`, {
          method: 'PUT',
          file: release.file,
          headers: { 'content-type': 'application/vnd.android.package-archive', 'if-match': etag(apkRes) },
        });
        // Extra APKs (old device targeting) would keep serving the old version; remove them.
        for (const extra of existing.slice(1)) {
          const r = await call(ctx, `${appBase(ctx)}/edits/${editId}/apks/${extra.id}`);
          await call(ctx, `${appBase(ctx)}/edits/${editId}/apks/${extra.id}`, { method: 'DELETE', headers: { 'if-match': etag(r) } });
        }
      } else {
        await call(ctx, `${appBase(ctx)}/edits/${editId}/apks/upload`, {
          method: 'POST',
          file: release.file,
          headers: { 'content-type': 'application/vnd.android.package-archive' },
        });
      }

      const { data: listingData } = await call(ctx, `${appBase(ctx)}/edits/${editId}/listings`);
      const langs = Object.keys(listingData?.listings || {});
      for (const lang of langs) {
        const res = await call(ctx, `${appBase(ctx)}/edits/${editId}/listings/${encodeURIComponent(lang)}`);
        const text = notesFor(release.notes, normalizeLang(lang)) || fillTemplate(v.defaultNotes, templateVars(release));
        const { text: recentChanges, cut } = fit(text, 4000);
        if (cut) ctx.log.warn(`Amazon notes for ${lang} were cut`);
        await call(ctx, `${appBase(ctx)}/edits/${editId}/listings/${encodeURIComponent(lang)}`, {
          method: 'PUT',
          json: { ...res.data, recentChanges },
          headers: { 'if-match': etag(res) },
        });
      }

      if (!v.submit) {
        committed = true; // keep the draft edit for the person to finish in the console
        return { state: 'draft', versionCode: release.info.versionCode, url: 'https://developer.amazon.com/apps-and-games/console/apps/list', message: 'update saved as a draft in the console' };
      }
      const editRes = await call(ctx, `${appBase(ctx)}/edits/${editId}`);
      await call(ctx, `${appBase(ctx)}/edits/${editId}/commit`, { method: 'POST', headers: { 'if-match': etag(editRes) }, retries: 1 });
      committed = true;
      return { state: 'in-review', versionCode: release.info.versionCode, url: 'https://developer.amazon.com/apps-and-games/console/apps/list', message: 'submitted for review' };
    } finally {
      if (!committed) await deleteEdit(ctx, editId).catch(() => {});
    }
  },
};
