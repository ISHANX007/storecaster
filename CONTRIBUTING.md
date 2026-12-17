# Contributing to storecaster

Thanks for helping! Bug reports, store quirks you ran into, docs fixes and code are all welcome.

## Ground rules

- **No runtime dependencies.** storecaster must install on a phone with `npm install` and nothing else. Use what Node.js ships with.
- **Safe by default.** Anything that publishes must respect `--dry-run`, check the live versionCode first, and never post the same release twice.
- **Never log secrets.** Use the logger in `src/log.js` and call `registerSecret()` for every token or key; it masks them everywhere.
- **Tests for behaviour.** If you change what a store adapter sends, update the fake store in `test/helpers/fake-stores.js` and add an end-to-end test in `test/e2e/`.

## Getting started

```bash
git clone https://github.com/ISHANX007/storecaster
cd storecaster
npm test
npm run lint
```

Node.js 20.10 or newer is all you need.

## How the code is laid out

| Path | What it is |
| --- | --- |
| `bin/storecaster.js` | Command line entry |
| `src/cli.js` | Commands, options, prompts, output |
| `src/publish.js` | Planning, version checks, parallel publishing, retry |
| `src/artifact/` | APK/AAB reader: ZIP, binary XML, protobuf manifest, signing block, bundletool |
| `src/stores/` | One file per store. Each exports `fields`, `check`, `status`, `describe` and `publish` |
| `src/config.js` | `storecaster.json` (comments allowed), `env:` and `file:` references |
| `src/notes.js` | Release notes per language, length limits |
| `src/report.js` | Run report, job summary, action outputs |
| `test/helpers/fixtures.js` | Builds real-format signed APKs and AABs for tests |
| `test/helpers/fake-stores.js` | One local server that behaves like all seven store APIs |

## Adding a store

1. Copy the smallest adapter (`src/stores/indus.js`) to `src/stores/<store>.js`.
2. Fill in `id`, `name`, `accepts`, `fields` (with `env` names), and the five functions.
3. Register it and its short names in `src/stores/index.js`.
4. Teach `test/helpers/fake-stores.js` the store's API, following the store's official docs, and add tests.
5. Add a section to `docs/stores.md` with how to get the key.

## Pull requests

1. Fork and create a branch.
2. Make your change with tests.
3. Run `npm test` and `npm run lint`.
4. Open a pull request and say what changed and how you tested it. If you tested against a real store account, say which.

By contributing you agree that your work is released under the MIT license and that you follow the [Code of Conduct](CODE_OF_CONDUCT.md).
