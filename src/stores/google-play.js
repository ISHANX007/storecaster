// Google Play, through the Google Play Developer API (androidpublisher v3) and an "edit":
// insert edit -> upload bundle/APK -> set the track release (notes, rollout) -> commit.

import { existsSync, readFileSync } from 'node:fs';
import { HttpError } from '../http.js';
import { normalizePrivateKey, signJwt } from '../jwt.js';
import { registerSecret } from '../log.js';
import { fit, notesFor, notesLanguages } from '../notes.js';
import { explainAuth, fillTemplate, maxOf, pct, StoreError, templateVars } from './common.js';

const SCOPE = 'https://www.googleapis.com/auth/androidpublisher';

function serviceAccount(values) {
  let text = String(values.serviceAccount).trim();
  if (!text.startsWith('{') && existsSync(text)) text = readFileSync(text, 'utf8');
  if (!text.startsWith('{')) {
    const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
    if (decoded.startsWith('{')) text = decoded;
  }
  let sa;
  try {
    sa = JSON.parse(text);
  } catch {
    throw new StoreError('Google Play: serviceAccount is not a service account JSON key (or a path to one).');
  }
  if (!sa.client_email || !sa.private_key) throw new StoreError('Google Play: the service account JSON has no client_email or private_key.');
  registerSecret(sa.private_key);
  return sa;
}

async function token(ctx) {
  if (ctx.cache.token) return ctx.cache.token;
  const sa = serviceAccount(ctx.values);
  const tokenUrl = ctx.values.tokenUrl || sa.token_uri || 'https://oauth2.googleapis.com/token';
  const now = Math.floor(Date.now() / 1000);
  const assertion = signJwt(
    { iss: sa.client_email, scope: SCOPE, aud: tokenUrl, iat: now, exp: now + 3600 },
    normalizePrivateKey(sa.private_key),
    { kid: sa.private_key_id },
  );
  try {
    const res = await ctx.http(tokenUrl, { method: 'POST', form: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion } });
    if (!res.data?.access_token) throw new StoreError('Google did not return an access token.');
    registerSecret(res.data.access_token);
    ctx.cache.token = res.data.access_token;
    ctx.cache.email = sa.client_email;
    return ctx.cache.token;
  } catch (error) {
    throw explainAuth(error, 'Google', 'service account');
  }
}

const base = (ctx) => `${ctx.values.apiUrl}/androidpublisher/v3/applications/${encodeURIComponent(ctx.app.packageName)}`;
const uploadBase = (ctx) => `${ctx.values.apiUrl}/upload/androidpublisher/v3/applications/${encodeURIComponent(ctx.app.packageName)}`;

async function call(ctx, url, opts = {}) {
  const auth = { authorization: `Bearer ${await token(ctx)}` };
  try {
    return await ctx.http(url, { ...opts, headers: { ...auth, ...(opts.headers || {}) } });
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) {
      throw new StoreError(`Google Play has no app ${ctx.app.packageName} for this service account.`, {
        hint: 'Create the app in Play Console first (the very first upload must be done there), and invite the service account under Users and permissions.',
        cause: error,
      });
    }
    throw explainAuth(error, 'Google Play', 'service account');
  }
}

async function withEdit(ctx, fn) {
  const edit = (await call(ctx, `${base(ctx)}/edits`, { method: 'POST', json: {} })).data;
  let committed = false;
  try {
    const result = await fn(edit.id, () => {
      committed = true;
    });
    return result;
  } finally {
    if (!committed) {
      await call(ctx, `${base(ctx)}/edits/${edit.id}`, { method: 'DELETE', retries: 0 }).catch(() => {});
    }
  }
}

export default {
  id: 'googlePlay',
  name: 'Google Play',
  accepts: ['aab', 'apk'],
  docs: 'docs/stores.md#google-play',
  fields: {
    serviceAccount: { env: 'PLAY_SERVICE_ACCOUNT_JSON', secret: true, required: true, description: 'Service account JSON key (the JSON text, base64, or a file path)' },
    track: { default: 'production', description: 'production, beta, alpha, internal, or a custom closed track' },
    rollout: { type: 'number', default: 1, description: 'Staged rollout fraction, 0.01 to 1 (1 = everyone)' },
    draft: { type: 'boolean', default: false, description: 'Save as a draft release instead of releasing' },
    releaseName: { default: '{versionName} ({versionCode})' },
    defaultLanguage: { default: 'en-US', description: 'Language for notes from default.txt' },
    apiUrl: { default: 'https://androidpublisher.googleapis.com' },
    tokenUrl: {},
  },
  validate(v) {
    if (!(v.rollout > 0 && v.rollout <= 1)) return 'rollout must be more than 0 and at most 1 (for example 0.1 for 10%)';
    return null;
  },

  async check(ctx) {
    await token(ctx);
    await withEdit(ctx, async () => {});
    return `signed in as ${ctx.cache.email}, app ${ctx.app.packageName} found`;
  },

  async status(ctx) {
    return withEdit(ctx, async (editId) => {
      const { data } = await call(ctx, `${base(ctx)}/edits/${editId}/tracks`);
      const tracks = data?.tracks || [];
      const all = [];
      const lines = [];
      let live;
      for (const t of tracks) {
        for (const r of t.releases || []) {
          const codes = (r.versionCodes || []).map(Number);
          all.push(...codes);
          if (r.status === 'completed' || r.status === 'inProgress' || r.status === 'halted') {
            const label = r.status === 'inProgress' ? `${pct(r.userFraction ?? 0)} rollout` : r.status;
            lines.push(`${t.track}: ${r.name || codes.join(',')} (${label})`);
            if (t.track === 'production' && r.status !== 'halted') {
              const vc = maxOf(codes);
              if (!live || vc > live.versionCode) live = { versionCode: vc, versionName: r.name };
            }
          }
        }
      }
      return { live, highestVersionCode: maxOf(all), note: lines.join(' · ') || 'no releases yet' };
    });
  },

  describe(ctx, release) {
    const v = ctx.values;
    const how = v.draft ? 'save a draft release' : v.rollout < 1 ? `start a ${pct(v.rollout)} staged rollout` : 'release to 100%';
    return `upload the ${release.kind.toUpperCase()} to the ${v.track} track and ${how}`;
  },

  async publish(ctx, release) {
    const v = ctx.values;
    return withEdit(ctx, async (editId, markCommitted) => {
      const kind = release.kind === 'aab' ? 'bundles' : 'apks';
      ctx.log.info(`uploading ${release.fileName} to Google Play`);
      const up = await call(ctx, `${uploadBase(ctx)}/edits/${editId}/${kind}`, {
        method: 'POST',
        query: { uploadType: 'media' },
        file: release.file,
        headers: { 'content-type': 'application/octet-stream' },
      });
      const versionCode = Number(up.data?.versionCode ?? release.info.versionCode);
      const releaseNotes = [];
      for (const lang of notesLanguages(release.notes, v.defaultLanguage)) {
        const { text, cut } = fit(notesFor(release.notes, lang), 500);
        if (!text) continue;
        if (cut) ctx.log.warn(`release notes for ${lang} cut to Google Play's 500 characters`);
        releaseNotes.push({ language: lang, text });
      }
      const body = {
        name: fillTemplate(v.releaseName, templateVars(release)).slice(0, 50),
        versionCodes: [String(versionCode)],
        status: v.draft ? 'draft' : v.rollout < 1 ? 'inProgress' : 'completed',
      };
      if (!v.draft && v.rollout < 1) body.userFraction = v.rollout;
      if (releaseNotes.length) body.releaseNotes = releaseNotes;
      ctx.log.info(`setting the ${v.track} track: ${body.status}${body.userFraction ? ` ${pct(body.userFraction)}` : ''}`);
      await call(ctx, `${base(ctx)}/edits/${editId}/tracks/${encodeURIComponent(v.track)}`, {
        method: 'PUT',
        json: { track: v.track, releases: [body] },
      });
      let sentForReview = true;
      try {
        await call(ctx, `${base(ctx)}/edits/${editId}:commit`, { method: 'POST', retries: 1 });
      } catch (error) {
        const msg = String(error?.cause?.message || error?.message || '');
        if (!/changesNotSentForReview/i.test(msg)) throw error;
        // Apps with managed publishing (or recent rejections) must send changes for review by hand.
        await call(ctx, `${base(ctx)}/edits/${editId}:commit`, { method: 'POST', query: { changesNotSentForReview: 'true' }, retries: 1 });
        sentForReview = false;
      }
      markCommitted();
      const url = 'https://play.google.com/console/developers';
      if (v.draft) return { state: 'draft', versionCode, url, message: `draft release saved on ${v.track}` };
      if (!sentForReview) return { state: 'draft', versionCode, url, message: 'saved; press "Send for review" in Play Console (this app needs it)' };
      return {
        state: 'in-review',
        versionCode,
        url,
        message: v.rollout < 1 ? `${pct(v.rollout)} staged rollout on ${v.track} after review` : `released on ${v.track} after review`,
      };
    });
  },
};
