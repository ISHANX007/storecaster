// GitHub Releases: a release with the APK attached, its SHA-256 and signing certificate
// in the notes, so people who sideload can check they got the real file.

import { HttpError } from '../http.js';
import { registerSecret } from '../log.js';
import { notesFor } from '../notes.js';
import { explainAuth, fillTemplate, maxOf, StoreError, templateVars } from './common.js';

const MARKER = /<!-- storecaster:versionCode=(\d+) -->/;

function headers(ctx) {
  registerSecret(ctx.values.token);
  return { authorization: `Bearer ${ctx.values.token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
}

async function call(ctx, path, opts = {}) {
  const url = path.startsWith('http') ? path : `${ctx.values.apiUrl}/repos/${ctx.values.repo}${path}`;
  try {
    return await ctx.http(url, { ...opts, headers: { ...headers(ctx), ...(opts.headers || {}) } });
  } catch (error) {
    if (error instanceof HttpError && error.status === 404 && !opts.allow404) {
      throw new StoreError(`GitHub: repository ${ctx.values.repo} not found, or the token can't see it.`, {
        hint: 'In Actions give the job "permissions: contents: write"; a personal token needs the repo (or Contents: write) permission.',
        cause: error,
      });
    }
    throw explainAuth(error, 'GitHub', 'token');
  }
}

export function releaseBody(release, extra) {
  const i = release.info;
  const lines = [];
  const text = notesFor(release.notes, 'en-US');
  if (text) lines.push(text, '');
  lines.push('| | |', '|---|---|');
  lines.push(`| Package | \`${i.packageName}\` |`);
  lines.push(`| Version | ${i.versionName ?? ''} (versionCode ${i.versionCode}) |`);
  if (i.minSdk) lines.push(`| Android | ${i.minSdk}+ (API level) |`);
  lines.push(`| SHA-256 | \`${i.sha256}\` |`);
  if (i.signing?.certificate) lines.push(`| Signing certificate SHA-256 | \`${i.signing.certificate.sha256}\` |`);
  if (extra) lines.push('', extra);
  lines.push('', `<!-- storecaster:versionCode=${i.versionCode} -->`);
  return lines.join('\n');
}

export default {
  id: 'github',
  name: 'GitHub Releases',
  accepts: ['apk'],
  docs: 'docs/stores.md#github-releases',
  optIn: true,
  fields: {
    repo: { env: 'GITHUB_REPOSITORY', required: true, description: 'owner/name' },
    token: { env: 'GITHUB_TOKEN', secret: true, required: true, description: 'Token with contents: write' },
    tag: { default: 'v{versionName}' },
    name: { default: '{appName} {versionName}' },
    prerelease: { type: 'boolean', default: false },
    draft: { type: 'boolean', default: false },
    assetName: { default: '{appName}-{versionName}.apk', description: 'File name shown on the release' },
    apiUrl: { default: 'https://api.github.com' },
  },
  validate(v) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(v.repo)) return `repo must look like owner/name, got "${v.repo}"`;
    return null;
  },

  async check(ctx) {
    const { data } = await call(ctx, '');
    if (data?.permissions && !data.permissions.push) throw new StoreError(`GitHub: the token can read ${ctx.values.repo} but can't publish releases.`);
    return `repository ${data?.full_name || ctx.values.repo} found`;
  },

  async status(ctx) {
    const { data } = await call(ctx, '/releases', { query: { per_page: 30 } });
    const list = Array.isArray(data) ? data : [];
    const codes = list.map((r) => Number((r.body || '').match(MARKER)?.[1])).filter(Number.isFinite);
    const latest = list.find((r) => !r.draft && !r.prerelease);
    return {
      live: latest ? { versionName: latest.tag_name, versionCode: Number((latest.body || '').match(MARKER)?.[1]) || undefined } : undefined,
      highestVersionCode: maxOf(codes),
      note: latest ? `latest release ${latest.tag_name}` : 'no releases yet',
    };
  },

  describe(ctx, release) {
    const vars = templateVars(release);
    return `create release ${fillTemplate(ctx.values.tag, vars)} with ${fillTemplate(ctx.values.assetName, vars)}`;
  },

  async publish(ctx, release) {
    const v = ctx.values;
    const vars = templateVars(release);
    const tag = fillTemplate(v.tag, vars);
    const assetName = fillTemplate(v.assetName, vars).replace(/[^\w.@+-]+/g, '-');
    let rel = (await call(ctx, `/releases/tags/${encodeURIComponent(tag)}`, { allow404: true, okStatus: [200, 404] })).data;
    if (!rel || !rel.id) {
      const body = {
        tag_name: tag,
        name: fillTemplate(v.name, vars),
        body: releaseBody(release),
        draft: v.draft,
        prerelease: v.prerelease,
      };
      if (process.env.GITHUB_SHA && process.env.GITHUB_REPOSITORY === v.repo) body.target_commitish = process.env.GITHUB_SHA;
      ctx.log.info(`creating GitHub release ${tag}`);
      rel = (await call(ctx, '/releases', { method: 'POST', json: body })).data;
    } else {
      const same = (rel.assets || []).find((a) => a.name === assetName);
      if (same) {
        if (!ctx.force) {
          return { state: 'skipped', versionCode: release.info.versionCode, url: rel.html_url, message: `release ${tag} already has ${assetName}` };
        }
        await call(ctx, `/releases/assets/${same.id}`, { method: 'DELETE' });
      }
    }
    const uploadUrl = String(rel.upload_url || '').replace(/\{.*\}$/, '');
    if (!uploadUrl) throw new StoreError('GitHub did not return an upload URL for the release.');
    ctx.log.info(`uploading ${assetName} to GitHub`);
    await call(ctx, uploadUrl, {
      method: 'POST',
      query: { name: assetName },
      file: release.file,
      headers: { 'content-type': 'application/vnd.android.package-archive' },
    });
    return {
      state: v.draft ? 'draft' : 'published',
      versionCode: release.info.versionCode,
      url: rel.html_url,
      message: v.draft ? `draft release ${tag}` : `release ${tag} is live`,
    };
  },
};
