// Release notes ("What's new"): write them once, storecaster gives each store what it accepts.
//
// Source can be:
//   - a folder with default.txt and/or one file per language: en-US.txt, hi-IN.txt, ...
//   - a single .txt / .md file (used for every language)
//   - plain text passed with --notes "Fixed login on Android 15"

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const LANG_FILE = /^([a-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*)\.(txt|md)$/;

export function loadNotes(source, { cwd = process.cwd() } = {}) {
  const notes = { default: null, byLang: {} };
  if (source === undefined || source === null || source === '') return notes;
  const candidate = path.resolve(cwd, String(source));
  if (existsSync(candidate) && statSync(candidate).isDirectory()) {
    for (const name of readdirSync(candidate).sort()) {
      const full = path.join(candidate, name);
      if (!statSync(full).isFile()) continue;
      const text = clean(readFileSync(full, 'utf8'));
      if (!text) continue;
      if (/^default\.(txt|md)$/.test(name)) notes.default = text;
      else {
        const m = name.match(LANG_FILE);
        if (m) notes.byLang[normalizeLang(m[1])] = text;
      }
    }
    return notes;
  }
  if (existsSync(candidate) && statSync(candidate).isFile()) {
    notes.default = clean(readFileSync(candidate, 'utf8'));
    return notes;
  }
  if (/[\\/]/.test(String(source)) && /\.(txt|md)$/.test(String(source))) {
    throw new Error(`release notes file not found: ${source}`);
  }
  notes.default = clean(String(source).replace(/\\n/g, '\n'));
  return notes;
}

function clean(text) {
  return text.replace(/\r\n/g, '\n').replace(/^\uFEFF/, '').trim();
}

/** en_us, en-us, EN-US -> en-US ; zh-hans -> zh-Hans */
export function normalizeLang(code) {
  const parts = String(code).replace(/_/g, '-').split('-');
  return parts
    .map((p, i) => {
      if (i === 0) return p.toLowerCase();
      if (p.length === 2) return p.toUpperCase();
      if (p.length === 4) return p[0].toUpperCase() + p.slice(1).toLowerCase();
      return p;
    })
    .join('-');
}

export const hasNotes = (notes) => Boolean(notes.default) || Object.keys(notes.byLang).length > 0;

/** Text for one language: exact match, then same base language, then default. */
export function notesFor(notes, lang) {
  if (!lang) return notes.default ?? firstValue(notes.byLang);
  const want = normalizeLang(lang);
  if (notes.byLang[want]) return notes.byLang[want];
  const base = want.split('-')[0];
  const sameBase = Object.keys(notes.byLang).find((k) => k.split('-')[0] === base);
  if (sameBase) return notes.byLang[sameBase];
  return notes.default ?? null;
}

const firstValue = (o) => {
  const k = Object.keys(o)[0];
  return k ? o[k] : null;
};

/** Languages to send to a store that takes a list: every language file, or one default language. */
export function notesLanguages(notes, defaultLang) {
  const langs = Object.keys(notes.byLang);
  if (notes.default && !langs.some((l) => l.split('-')[0] === normalizeLang(defaultLang).split('-')[0])) {
    langs.unshift(normalizeLang(defaultLang));
  }
  return langs;
}

/** Cut text to a store's limit on a line or word boundary, and say if it was cut. */
export function fit(text, max) {
  if (!text || text.length <= max) return { text, cut: false };
  const slice = text.slice(0, max - 1);
  const at = Math.max(slice.lastIndexOf('\n'), slice.lastIndexOf(' '));
  return { text: `${(at > max * 0.6 ? slice.slice(0, at) : slice).trimEnd()}…`, cut: true };
}
