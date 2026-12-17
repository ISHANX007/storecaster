# How it works

One `storecaster publish` runs these steps.

## 1. Read the files

storecaster opens your APK and AAB itself, with no Android SDK. It reads:

- package name, versionCode, versionName, minSdk, targetSdk, the `debuggable` flag (from the binary manifest in an APK, or the protobuf manifest in an AAB)
- native ABIs and feature modules
- the signing scheme (v1 JAR, v2, v3) and the signing certificate, with its SHA-256 fingerprint
- the SHA-256 of the whole file

Then it checks the release. It stops (unless you pass `--force`) when the file is unsigned, signed with the Android debug key, `debuggable`, or when the APK and AAB disagree on package or versionCode. `storecaster inspect app.aab` shows all of this without publishing.

## 2. Plan

For each store it picks a format the store accepts:

| Store | Takes | Prefers |
| --- | --- | --- |
| Google Play | AAB, APK | AAB |
| Amazon Appstore | APK | APK |
| Samsung Galaxy Store | APK, AAB | APK |
| Huawei AppGallery | AAB, APK | AAB |
| Indus Appstore | APK, AAB (with keystore) | APK |
| GitHub Releases | APK | APK |
| Telegram | APK | APK |

If a store needs an APK and you only gave an AAB, it uses bundletool (see below) or skips that store with a clear message.

## 3. Check each store's live version

Before uploading anything, storecaster asks each store what it already has. Same versionCode: skipped. A higher versionCode in the store: that store fails with "bump versionCode", and nothing is uploaded. This is also how a second run of the same release does nothing.

## 4. Upload, in parallel

Three stores at a time by default (`"concurrency": 3` in the config). Each store follows its own API:

- **Google Play** (Play Developer API v3): sign a JWT with the service account, open an edit, upload the bundle or APK, set the track release with notes and rollout, commit. If Google says the change needs review, it commits with `changesNotSentForReview` and tells you.
- **Amazon Appstore** (App Submission API): get a token, open an edit, replace the APK (using the edit's ETag), write "What's new" for each listing language, commit. An open edit or a version still in review is explained, not just reported as an error.
- **Samsung Galaxy Store** (Galaxy Store Developer API): sign a JWT with the service account key, get an access token, create an update, open an upload session, upload the binary, register it, write "What's new" with Samsung's 3-letter language codes, submit.
- **Huawei AppGallery** (AppGallery Connect Publishing API): get a token, find the app ID from the package name, get an upload URL, upload the file, attach it, wait while Huawei processes an AAB, write "What's new" per language, submit (and retry while Huawei says it is still busy).
- **Indus Appstore** (Developer API): one multipart upload of the APK (or AAB plus keystore) with release notes.
- **GitHub Releases**: create or reuse the tag's release and upload the APK, with SHA-256 and certificate fingerprint in the release text.
- **Telegram** (Bot API): `sendDocument` to your channel with a caption made of the title, the notes and the SHA-256, then pin it if you want.

Every request retries on network errors, HTTP 429 and 5xx, with backoff. Tokens and keys are masked in all output and never written to the report.

## 5. Report

The result of each store is printed, saved to `storecaster-report.json`, written to the GitHub job summary when running in Actions, and set as action outputs. `storecaster retry` reads the report and runs only the stores that failed, with the same files.

States: `published` (live now), `in-review` (sent, the store reviews it), `draft` (saved, not submitted), `skipped`, `failed`, `dry-run`.

## AAB to APK

Amazon, GitHub Releases and Telegram need an APK. The simplest way is to build both (`./gradlew bundleRelease assembleRelease`) and give both files. If you only want to build an AAB, install [bundletool](https://github.com/google/bundletool) and Java yourself, then tell storecaster where it is:

```jsonc
"bundletool": {
  "command": "java -jar /path/to/bundletool.jar",
  "keystore": "upload.jks",
  "keyAlias": "upload",
  "storePassword": "env:KEYSTORE_PASSWORD",
  "keyPassword": "env:KEY_PASSWORD"
}
```

Or set `STORECASTER_BUNDLETOOL`, `STORECASTER_KEYSTORE`, `STORECASTER_KEY_ALIAS`, `STORECASTER_KEYSTORE_PASSWORD` and `STORECASTER_KEY_PASSWORD`. storecaster runs `bundletool build-apks --mode=universal`, signs with your key, and passes passwords through environment variables so they never appear in the process list. It never downloads bundletool for you.

## Safety

- Asks before publishing in a terminal. In CI, `--yes` is required, so a misconfigured script can't publish by accident.
- `--dry-run` signs in and reads every store, uploads nothing.
- `--draft` saves drafts everywhere and submits nothing for review.
- Errors from stores are rewritten into plain sentences with a hint, for example "Amazon refused the new version because a version is still in review."
