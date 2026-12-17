// "storecaster init": write a starter storecaster.json and release-notes folder.
// Secrets are never written into the file; it points at environment variables instead.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { STORES } from './stores/index.js';

/** The config text for the chosen stores, with comments explaining each setting. */
export function configTemplate(ids = Object.keys(STORES), { packageName = 'com.example.app', appName = 'My App' } = {}) {
  const lines = [];
  lines.push('// storecaster config. Comments are allowed. Secrets stay in environment variables:');
  lines.push('// "env:NAME" reads $NAME, "file:path" reads a file. See docs/stores.md for how to get each key.');
  lines.push('{');
  lines.push(`  "app": { "name": ${JSON.stringify(appName)}, "packageName": ${JSON.stringify(packageName)} },`);
  lines.push('  "artifacts": {');
  lines.push('    "aab": "app/build/outputs/bundle/release/app-release.aab",');
  lines.push('    "apk": "app/build/outputs/apk/release/app-release.apk"');
  lines.push('  },');
  lines.push('  "releaseNotes": "release-notes",');
  lines.push('  "stores": {');
  const blocks = ids.map((id) => {
    const store = STORES[id];
    const out = [`    // ${store.name}`];
    out.push(`    "${id}": {`);
    const fields = Object.entries(store.fields).filter(([key, f]) => !key.endsWith('Url') && (f.required || f.env || f.default !== undefined));
    const rows = fields.map(([key, f]) => {
      const value = f.env ? `"env:${f.env}"` : JSON.stringify(f.default);
      const note = f.description ? `  // ${f.description}` : '';
      return { text: `      "${key}": ${value}`, note, optional: !f.required && !f.suggest && f.env && f.default === undefined };
    });
    const kept = rows.filter((r) => !r.optional);
    const optional = rows.filter((r) => r.optional);
    kept.forEach((r, i) => out.push(`${r.text}${i < kept.length - 1 ? ',' : ''}${r.note}`));
    for (const r of optional) out.push(`      // ${r.text.trim()}${r.note.replace('  //', ' —')}`);
    out.push('    }');
    return out.join('\n');
  });
  lines.push(blocks.join(',\n'));
  lines.push('  }');
  lines.push('}');
  return `${lines.join('\n')}\n`;
}

export const NOTES_TEMPLATE = '- Describe what changed in this version.\n- One line per change works well in every store.\n';

/** Write the files. Never overwrites unless force is true. Returns the paths written. */
export function init({ cwd = process.cwd(), stores, force = false, packageName, appName } = {}) {
  const written = [];
  const configPath = path.join(cwd, 'storecaster.json');
  if (existsSync(configPath) && !force) throw new Error('storecaster.json already exists (use --force to replace it)');
  writeFileSync(configPath, configTemplate(stores, { packageName, appName }));
  written.push(configPath);
  const notesDir = path.join(cwd, 'release-notes');
  const notesFile = path.join(notesDir, 'default.txt');
  if (!existsSync(notesFile)) {
    mkdirSync(notesDir, { recursive: true });
    writeFileSync(notesFile, NOTES_TEMPLATE);
    written.push(notesFile);
  }
  return written;
}
