# storecaster

**Publish one Android release to every app store with one command.** Google Play, Amazon Appstore, Samsung Galaxy Store, Huawei AppGallery, Indus Appstore, GitHub Releases and a Telegram channel, all from the same APK or AAB, at the same time.

```
$ storecaster publish --notes release-notes

app-release.aab  18.4 MB
  com.example.hello  1.4.0 (versionCode 42)  minSdk 24  targetSdk 35
  signed (v1) by CN=Hello Release, O=Example, C=IN
app-release.apk  24.1 MB
  com.example.hello  1.4.0 (versionCode 42)  minSdk 24  targetSdk 35
  signed (v2) by CN=Hello Release, O=Example, C=IN

  Google Play            AAB
  Amazon Appstore        APK
  Samsung Galaxy Store   APK
  Huawei AppGallery      AAB
  Indus Appstore         APK
  GitHub Releases        APK
  Telegram               APK

Publish Hello 1.4.0 to 7 store(s)? [y/N] y

✓ Google Play           sent for review  AAB  released on production after review
✓ Amazon Appstore       sent for review  APK  submitted for review
✓ Samsung Galaxy Store  sent for review  APK  submitted for review
✓ Huawei AppGallery     sent for review  AAB  submitted for review
✓ Indus Appstore        sent for review  APK  submitted for review
✓ GitHub Releases       live             APK  release v1.4.0 is live
✓ Telegram              live             APK  posted to @hello_app

✓ 7 store(s) done in 41s. Report: storecaster-report.json
```

- **Seven stores, one step.** Each store has its own API, its own sign-in and its own rules. storecaster speaks all of them.
- **Zero dependencies.** Plain Node.js 20.10 or newer. Works on Linux, macOS, Windows, GitHub Actions and **Termux on your Android phone**.
- **Safe by default.** It reads your file first and stops on a debug build, a debuggable flag, a lower versionCode than the store already has, or an APK and AAB that don't match. It asks before publishing. `--dry-run` signs in everywhere and uploads nothing.
- **Never posts twice.** Run the same command again and stores that already took this release are skipped. `storecaster retry` sends only to the stores that failed.
- **CLI and GitHub Action.** Same tool on your laptop, your phone and in CI.

> storecaster is an independent open source project. It is not made by or affiliated with Google, Amazon, Samsung, Huawei, PhonePe (Indus Appstore), GitHub or Telegram.

## Why

In India and many other countries a big share of Android users never open Google Play. They get apps from Samsung Galaxy Store, Indus Appstore, Huawei AppGallery, Amazon Appstore, or straight from a Telegram channel. Publishing to all of them by hand means six consoles, six forms and an evening of uploads for every update. So most indie developers only ship to Google Play.

Tools exist, but each one covers one store:

| Tool | Stores | Free |
| --- | --- | --- |
| fastlane `supply`, gradle-play-publisher | Google Play | yes |
| fastlane-plugin-amazon_appstore | Amazon | yes |
| fastlane-plugin-galaxystore (Samsung) | Samsung | yes |
| fastlane-plugin-huawei_appgallery_connect | Huawei | yes |
| upload-indus-appstore | Indus | yes |
| Codemagic, Appcircle, Capawesome | several | paid service |
| **storecaster** | **all seven above, in one run** | **yes, MIT** |

Wiring five fastlane plugins together needs Ruby, a Fastfile per store, and still gives you no shared checks, no single report and no safe retry. storecaster is one small command that does it all and runs even on a phone.

## Quick start

```bash
npm install -g github:ISHANX007/storecaster
cd my-android-app
storecaster init --stores play,samsung,indus,telegram
```

`init` writes `storecaster.json` and `release-notes/default.txt`. Keys never go in the file. It points to environment variables like `env:PLAY_SERVICE_ACCOUNT_JSON`.

1. Get a key for each store you want: [docs/stores.md](docs/stores.md) explains every one, step by step.
2. Put the keys in your environment (or in GitHub secrets).
3. Check the setup. This signs in to each store and reads the live version without changing anything:

   ```bash
   storecaster doctor
   ```

4. Build your release (`./gradlew bundleRelease assembleRelease`) and publish:

   ```bash
   storecaster publish --dry-run   # check everything, upload nothing
   storecaster publish
   ```

With no files given, storecaster looks in `storecaster.json`, then in Gradle's output folders (`app/build/outputs/bundle/release/` and `app/build/outputs/apk/release/`).

## Commands

| Command | What it does |
| --- | --- |
| `storecaster publish [app.aab] [app.apk]` | Publish to every store that is set up |
| `storecaster publish --dry-run` | Run every check and sign in, but upload nothing |
| `storecaster retry` | Publish again, only to the stores that failed last time |
| `storecaster status` | Live versionCode and review state in each store |
| `storecaster doctor` | Sign in to each store and check the setup |
| `storecaster inspect <file>` | Package, versions, ABIs, signing certificate, SHA-256 |
| `storecaster init` | Write a starter `storecaster.json` |
| `storecaster stores` | Supported stores and the environment variables each needs |

Useful options: `--stores play,samsung` (only these), `--notes <folder|file|text>`, `--track beta`, `--rollout 10`, `--draft` (save drafts, submit nothing), `--yes` (no prompt, needed in CI), `--json`, `--force`. Run `storecaster help` for the full list.

## What it checks before uploading

- The file is a real APK or AAB, signed, not with the Android debug key, and not `debuggable`.
- The APK and AAB (if you give both) have the same package name and versionCode, and match `app.packageName`.
- Each store's live versionCode: same version means skip, a newer one in the store means stop with a clear message.
- Each store gets a format it accepts. Stores that only take APKs get one built from your AAB with bundletool, if you set it up ([docs/how-it-works.md](docs/how-it-works.md#aab-to-apk)).
- File size limits (Telegram bots can send 50 MB).

## Release notes

Put one file per language in a folder:

```
release-notes/
  default.txt   used for every language that has no file of its own
  en-US.txt
  hi-IN.txt
```

Each store gets the notes in the language codes it uses (Samsung's three-letter codes, Amazon's listings, Huawei's languages), cut to that store's length limit. You can also pass `--notes "Fixed a crash on start"`.

## GitHub Action

```yaml
- uses: ISHANX007/storecaster@v0.1.0
  with:
    aab: app/build/outputs/bundle/release/app-release.aab
    notes: release-notes
  env:
    PLAY_SERVICE_ACCOUNT_JSON: ${{ secrets.PLAY_SERVICE_ACCOUNT_JSON }}
    SAMSUNG_CONTENT_ID: ${{ secrets.SAMSUNG_CONTENT_ID }}
    SAMSUNG_SERVICE_ACCOUNT_ID: ${{ secrets.SAMSUNG_SERVICE_ACCOUNT_ID }}
    SAMSUNG_PRIVATE_KEY: ${{ secrets.SAMSUNG_PRIVATE_KEY }}
    INDUS_API_KEY: ${{ secrets.INDUS_API_KEY }}
```

The job summary shows a table of every store, and the action has `ok`, `published`, `failed` and `skipped` outputs. A full workflow that builds and publishes on every tag is in [examples/release.yml](examples/release.yml). More in [docs/github-action.md](docs/github-action.md).

## From your phone

storecaster runs in Termux with nothing but Node.js:

```bash
pkg install nodejs-lts
npm install -g github:ISHANX007/storecaster
storecaster publish ~/storage/downloads/app-release.aab
```

See [docs/termux.md](docs/termux.md).

## Exit codes

`0` every store took the release or was skipped on purpose, `1` at least one store failed, `2` a setup or input problem (bad config, missing file, checks failed).

## Use it as a library

```js
import { loadConfig, publish } from 'storecaster';

const config = loadConfig({ cwd: process.cwd() });
const result = await publish({ config, aab: 'app-release.aab', notes: 'release-notes' });
console.log(result.ok, result.results);
```

## Status

storecaster 0.1.0 is new. Every store adapter follows the store's published API and is tested end to end against a local fake of that API (43 tests, including uploads checked byte by byte, retries, review states and refusals). It has not yet been run against every real store account, so please try `--dry-run` and `doctor` first, and [open an issue](https://github.com/ISHANX007/storecaster/issues) if a store behaves differently.

## Contributing

Pull requests are welcome, and adding a store is a single file in `src/stores/`. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE) © Ishan Nayak
