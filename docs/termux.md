# Publish from your Android phone with Termux

storecaster has no dependencies, so the same command works in Termux. You can build your app on GitHub Actions or in AndroidIDE, download the release file to your phone, and send it to every store from there.

## Install

Install [Termux from F-Droid](https://f-droid.org/packages/com.termux/) (the Play Store version is outdated), then:

```bash
pkg update
pkg install nodejs-lts git
npm install -g github:ISHANX007/storecaster
storecaster --version
```

## Set up once

```bash
termux-setup-storage            # lets Termux read your Downloads folder
mkdir -p ~/myapp && cd ~/myapp
storecaster init --stores play,samsung,indus,telegram
```

Put your keys in a file that only Termux can read, for example `~/myapp/.env`:

```bash
PLAY_SERVICE_ACCOUNT_JSON=/data/data/com.termux/files/home/myapp/play-key.json
SAMSUNG_CONTENT_ID=000000000000
SAMSUNG_SERVICE_ACCOUNT_ID=...
SAMSUNG_PRIVATE_KEY=file:samsung.pem
INDUS_API_KEY=...
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=@yourchannel
```

```bash
chmod 600 .env
set -a; . ./.env; set +a
storecaster doctor
```

`doctor` signs in to each store and shows the live version, so you know every key works before release day.

## Publish

```bash
cd ~/myapp && set -a && . ./.env && set +a
storecaster publish ~/storage/downloads/app-release.aab ~/storage/downloads/app-release.apk
```

Give both the AAB and the APK if you have them: Google Play, Huawei and Samsung get the AAB, and the stores that only take APKs get the APK. bundletool needs Java, so on a phone it is easier to have your build make both files.

If a store fails (no signal, a store is busy), run:

```bash
storecaster retry
```

It sends only to the stores that failed, and never posts twice to the ones that worked.

## Tips

- Add `--dry-run` the first time. It checks everything and uploads nothing.
- Big files on mobile data: storecaster retries a failed upload a few times on its own.
- Keep the screen on or run `termux-wake-lock` during a long upload so Android doesn't pause Termux.

## Update

```bash
npm install -g github:ISHANX007/storecaster
```
