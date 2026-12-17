// Telegram: post the APK to a channel or group with a caption (what's new, version,
// SHA-256). The public Bot API takes files up to 50 MB; a local Bot API server takes 2 GB.

import { statSync } from 'node:fs';
import { registerSecret } from '../log.js';
import { fit, notesFor } from '../notes.js';
import { explainAuth, fillTemplate, StoreError, templateVars } from './common.js';

const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

export function caption(ctx, release) {
  const vars = templateVars(release);
  const head = `<b>${esc(fillTemplate(ctx.values.caption, vars))}</b>`;
  const tail = `\n\n<code>SHA-256 ${esc(release.info.sha256)}</code>`;
  const notes = notesFor(release.notes, 'en-US');
  const room = 1024 - head.length - tail.length - 4;
  const body = notes ? `\n\n${esc(fit(notes, Math.max(room, 0)).text)}` : '';
  return `${head}${body}${tail}`;
}

async function call(ctx, method, opts = {}) {
  registerSecret(ctx.values.botToken);
  try {
    const res = await ctx.http(`${ctx.values.apiUrl}/bot${ctx.values.botToken}/${method}`, { method: 'POST', ...opts });
    if (res.data && res.data.ok === false) throw new StoreError(`Telegram: ${res.data.description}`);
    return res.data?.result;
  } catch (error) {
    throw explainAuth(error, 'Telegram', 'bot token');
  }
}

export default {
  id: 'telegram',
  name: 'Telegram',
  accepts: ['apk'],
  docs: 'docs/stores.md#telegram',
  fields: {
    botToken: { env: 'TELEGRAM_BOT_TOKEN', secret: true, required: true, description: 'Token from @BotFather' },
    chatId: { env: 'TELEGRAM_CHAT_ID', required: true, description: '@channelname or a numeric chat ID; the bot must be an admin' },
    caption: { default: '{appName} {versionName} is out' },
    silent: { type: 'boolean', default: false, description: 'Post without a notification sound' },
    pin: { type: 'boolean', default: false, description: 'Pin the post' },
    maxFileMb: { type: 'number', default: 50, description: 'Raise to 2000 with a local Bot API server' },
    apiUrl: { default: 'https://api.telegram.org' },
  },

  async check(ctx) {
    const me = await call(ctx, 'getMe');
    const chat = await call(ctx, 'getChat', { json: { chat_id: ctx.values.chatId } });
    return `bot @${me?.username} can see "${chat?.title || chat?.username || ctx.values.chatId}"`;
  },

  async status() {
    return { note: 'Telegram posts are not version tracked' };
  },

  describe(ctx) {
    return `post the APK to ${ctx.values.chatId}${ctx.values.pin ? ' and pin it' : ''}`;
  },

  async publish(ctx, release) {
    const v = ctx.values;
    const size = statSync(release.file).size;
    if (size > v.maxFileMb * 1024 * 1024) {
      throw new StoreError(`Telegram bots can send files up to ${v.maxFileMb} MB; this APK is ${(size / 1048576).toFixed(1)} MB.`, {
        hint: 'Use a local Bot API server (set apiUrl and maxFileMb: 2000), or post the GitHub release link instead.',
      });
    }
    ctx.log.info(`posting ${release.fileName} to Telegram`);
    const vars = templateVars(release);
    const msg = await call(ctx, 'sendDocument', {
      multipart: [
        { name: 'chat_id', value: v.chatId },
        { name: 'document', file: release.file, filename: `${vars.appName}-${vars.versionName}.apk`.replace(/[^\w.@+-]+/g, '-') },
        { name: 'caption', value: caption(ctx, release) },
        { name: 'parse_mode', value: 'HTML' },
        { name: 'disable_notification', value: v.silent ? 'true' : 'false' },
      ],
      retries: 2,
    });
    if (v.pin && msg?.message_id) {
      await call(ctx, 'pinChatMessage', { json: { chat_id: v.chatId, message_id: msg.message_id, disable_notification: true } }).catch((e) =>
        ctx.log.warn(`posted, but could not pin: ${e.message}`),
      );
    }
    const username = msg?.chat?.username;
    return {
      state: 'published',
      versionCode: release.info.versionCode,
      url: username && msg?.message_id ? `https://t.me/${username}/${msg.message_id}` : undefined,
      message: `posted to ${username ? `@${username}` : v.chatId}`,
    };
  },
};
