# Changelog

## 0.1.0 (2026-12-17)

First release.

- Publish one APK/AAB to Google Play, Amazon Appstore, Samsung Galaxy Store, Huawei AppGallery, Indus Appstore, GitHub Releases and Telegram in one run, in parallel.
- Built-in APK/AAB reader: package, versions, ABIs, signing scheme, certificate fingerprint, debug build checks.
- Live versionCode check per store before upload; never posts the same release twice; `retry` for failed stores only.
- Release notes per language with each store's language codes and length limits.
- Optional AAB to universal APK with your own bundletool.
- `publish`, `retry`, `status`, `doctor`, `inspect`, `init`, `stores` commands; `--dry-run`, `--draft`, `--json`.
- GitHub Action with job summary and outputs.
- Zero runtime dependencies; Node.js 20.10+, Termux, Linux, macOS, Windows.
