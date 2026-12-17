# Store setup

Each store needs its own key. You only set up the stores you want: storecaster skips a store that has no settings.

**Where keys go.** Every setting can be written in `storecaster.json`, or left out so storecaster reads the environment variable named below. For secrets, use the environment (or GitHub secrets) and write `"env:NAME"` in the file. `"file:path/to/key.pem"` reads a file, relative to `storecaster.json`.

After you set up a store, run `storecaster doctor`. It signs in and reads the live version without changing anything, and tells you exactly what is wrong if a key or permission is missing.

Template values you can use in text settings: `{appName}`, `{packageName}`, `{versionName}`, `{versionCode}`.

- [Google Play](#google-play)
- [Amazon Appstore](#amazon-appstore)
- [Samsung Galaxy Store](#samsung-galaxy-store)
- [Huawei AppGallery](#huawei-appgallery)
- [Indus Appstore](#indus-appstore)
- [GitHub Releases](#github-releases)
- [Telegram](#telegram)

---

## Google Play

Config key: `googlePlay` · short name: `play` · takes AAB (preferred) or APK.

### Get the key

1. In [Google Cloud Console](https://console.cloud.google.com/), pick or create a project and enable the **Google Play Android Developer API**.
2. Go to **IAM & Admin → Service accounts**, create a service account, then **Keys → Add key → JSON**. A `.json` file downloads.
3. In [Play Console](https://play.google.com/console), open **Users and permissions → Invite new users**, paste the service account's email, and give it access to your app with at least **Release apps to testing tracks** and **Release to production** (or Admin for that app).
4. It can take a few hours before Google lets a new service account in. If `doctor` says "permission denied" right after setup, try again later.

Google's guide: [Getting started with the Play Developer API](https://developers.google.com/android-publisher/getting_started).

The first version of a new app must be uploaded by hand in Play Console. After that, storecaster can publish every update.

### Settings

| Setting | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `serviceAccount` | `PLAY_SERVICE_ACCOUNT_JSON` | required | The JSON key: its text, base64 of it, or a file path |
| `track` | | `production` | `production`, `beta`, `alpha`, `internal`, or a closed track name |
| `rollout` | | `1` | Staged rollout, `0.01` to `1`. `--rollout 10` means 10% |
| `draft` | | `false` | Save a draft release instead of releasing |
| `releaseName` | | `{versionName} ({versionCode})` | Name shown in Play Console |
| `defaultLanguage` | | `en-US` | Language for notes from `default.txt` |

If your app uses **Managed publishing** or Google needs a manual review, storecaster saves the release with "changes not sent for review" and tells you to press **Send for review** in Play Console.

---

## Amazon Appstore

Config key: `amazon` · takes APK only (an AAB is converted if you set up [bundletool](how-it-works.md#aab-to-apk)).

### Get the key

1. In the [Amazon Developer Console](https://developer.amazon.com/), open **Settings → Identity & Access** (Security Profiles) and create a security profile.
2. On the **App Submission API** tab, connect the security profile and copy its **Client ID** and **Client Secret**.
3. Find your **App ID** (`amzn1.devportal.mobileapp.…`) on your app's page in the console.

Amazon's guide: [App Submission API authentication](https://developer.amazon.com/docs/app-submission-api/auth.html).

### Settings

| Setting | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `appId` | `AMAZON_APP_ID` | required | App ID |
| `clientId` | `AMAZON_CLIENT_ID` | required | Security profile client ID |
| `clientSecret` | `AMAZON_CLIENT_SECRET` | required | Security profile client secret |
| `submit` | | `true` | Submit for review. `false` leaves the update ready in the console |
| `discardOpenEdit` | | `false` | Delete an unfinished update someone left open in the console |
| `defaultNotes` | | `Bug fixes and improvements.` | Used when you give no release notes (Amazon requires them) |

Amazon allows only one open update at a time. If a version is still in review, Amazon refuses a new one, and storecaster says so instead of failing with a cryptic error.

---

## Samsung Galaxy Store

Config key: `samsung` · short names: `galaxy` · takes APK or AAB.

### Get the key

1. In [Seller Portal](https://seller.samsungapps.com/), open **Assistance → API Service** and create a **service account**. Download its private key and copy the **service account ID**.
2. Copy your app's 12-digit **content ID** from the app's page in Seller Portal.

Samsung's guide: [Galaxy Store Developer API](https://developer.samsung.com/galaxy-store/galaxy-store-developer-api.html).

### Settings

| Setting | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `contentId` | `SAMSUNG_CONTENT_ID` | required | 12-digit content ID |
| `serviceAccountId` | `SAMSUNG_SERVICE_ACCOUNT_ID` | required | Service account ID |
| `privateKey` | `SAMSUNG_PRIVATE_KEY` | one of these two | The private key: PEM text, base64, or `file:samsung.pem` |
| `accessToken` | `SAMSUNG_ACCESS_TOKEN` | | Or an access token you made yourself |
| `gms` | | `true` | Your app uses Google Mobile Services |
| `submit` | | `true` | Submit for review. `false` saves the update only |
| `defaultLanguage` | | `en-US` | Language of the "What's new" text |

If submitting fails after the file was uploaded, `storecaster retry` reuses the uploaded file instead of uploading it again.

---

## Huawei AppGallery

Config key: `huawei` · short name: `appgallery` · takes AAB or APK.

### Get the key

1. In [AppGallery Connect](https://developer.huawei.com/consumer/en/service/josp/agc/index.html), open **Users and permissions → API key → Connect API** and create an API client. Leave the project as **N/A** and give it the **App administrator** role.
2. Copy the **Client ID** and **Key** (client secret).
3. The **App ID** is optional: storecaster finds it from your package name.

Huawei's guide: [AppGallery Connect API getting started](https://developer.huawei.com/consumer/en/doc/AppGallery-connect-Guides/agcapi-getstarted-0000001111845114).

### Settings

| Setting | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `clientId` | `HUAWEI_CLIENT_ID` | required | API client ID |
| `clientSecret` | `HUAWEI_CLIENT_SECRET` | required | API client key |
| `appId` | `HUAWEI_APP_ID` | found automatically | App ID |
| `submit` | | `true` | Submit for review. `false` uploads only |
| `defaultLanguage` | | `en-US` | Language for notes from `default.txt` |
| `compileTimeoutMinutes` | | `30` | How long to wait while Huawei processes an AAB |

After an AAB upload, Huawei processes the file for a few minutes before it can be submitted. storecaster waits and retries for you.

---

## Indus Appstore

Config key: `indus` · takes APK, or AAB when you give your signing keystore.

### Get the key

1. Sign in to the [Indus Appstore Developer Console](https://developer.indusappstore.com/) and open the developer tools (API) page.
2. Generate an **API key** and copy it. If you copy a whole header like `Authorization: O-Bearer …`, that works too: storecaster keeps only the key.

### Settings

| Setting | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `apiKey` | `INDUS_API_KEY` | required | API key |
| `keystore` | `INDUS_KEYSTORE` | | Your upload keystore (`.jks`). Needed only to upload an AAB |
| `keystorePassword` | `INDUS_KEYSTORE_PASSWORD` | | Keystore password |
| `keyAlias` | `INDUS_KEY_ALIAS` | | Key alias |
| `keyPassword` | `INDUS_KEY_PASSWORD` | | Key password |

Without a keystore, Indus gets your APK. With one, it gets your AAB plus the keystore, because Indus signs the APKs it makes from a bundle with your key.

---

## GitHub Releases

Config key: `github` · takes APK.

This store is used only when it is in `storecaster.json` or named with `--stores github`, so a stray `GITHUB_TOKEN` in CI never creates releases by surprise.

### Get the key

- In GitHub Actions, the built-in token works: give the job `permissions: contents: write` and set `GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}`. `GITHUB_REPOSITORY` is already set.
- Anywhere else, make a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with **Contents: Read and write** on the repository.

### Settings

| Setting | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `repo` | `GITHUB_REPOSITORY` | required | `owner/name` |
| `token` | `GITHUB_TOKEN` | required | Token with contents write access |
| `tag` | | `v{versionName}` | Tag to create or reuse |
| `name` | | `{appName} {versionName}` | Release title |
| `prerelease` | | `false` | Mark as a pre-release |
| `draft` | | `false` | Create a draft release |
| `assetName` | | `{appName}-{versionName}.apk` | File name on the release |

The release text has your notes, plus the APK's SHA-256 and signing certificate fingerprint, so users can check the file is really yours.

---

## Telegram

Config key: `telegram` · short name: `tg` · takes APK.

### Get the key

1. Talk to [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token.
2. Add the bot to your channel or group as an **admin** that can post messages (and pin, if you use `pin`).
3. `chatId` is `@yourchannel` for a public channel, or the numeric ID (like `-1001234567890`) for a private one.

### Settings

| Setting | Environment variable | Default | Meaning |
| --- | --- | --- | --- |
| `botToken` | `TELEGRAM_BOT_TOKEN` | required | Bot token |
| `chatId` | `TELEGRAM_CHAT_ID` | required | Channel or group |
| `caption` | | `{appName} {versionName} is out` | First line of the post. Release notes follow it |
| `silent` | | `false` | Post without a notification sound |
| `pin` | | `false` | Pin the post |
| `maxFileMb` | | `50` | Telegram bots can send 50 MB. With a [local Bot API server](https://github.com/tdlib/telegram-bot-api), set `apiUrl` and up to `2000` |

Telegram has no version history, so `status` doesn't show one, and storecaster relies on its run report to avoid posting the same release twice.
