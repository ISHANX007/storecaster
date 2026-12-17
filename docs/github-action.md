# GitHub Action

Use storecaster in a workflow to publish every time you push a version tag.

## Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `aab` | | Path to the `.aab` |
| `apk` | | Path to the `.apk` |
| `stores` | every store that is set up | Comma separated: `play,amazon,samsung,huawei,indus,github,telegram` |
| `notes` | `releaseNotes` from the config | Release notes folder, file or text |
| `track` | | Google Play track |
| `rollout` | | Google Play staged rollout, `0.1` or `10` |
| `draft` | `false` | Save drafts, submit nothing for review |
| `dry-run` | `false` | Check and sign in, upload nothing |
| `force` | `false` | Publish even when checks fail |
| `config` | `storecaster.json` | Config file |
| `working-directory` | `.` | Folder to run in |

Without `aab` and `apk`, storecaster uses `artifacts` from `storecaster.json`, then Gradle's default output folders.

## Outputs

| Output | Meaning |
| --- | --- |
| `ok` | `true` when no store failed |
| `published` | Stores that took the release |
| `failed` | Stores that failed |
| `skipped` | Stores skipped on purpose |
| `report` | Path to the JSON report |

The job summary page shows a table with every store's result. The step fails when any store fails, so you see a red cross. Add `continue-on-error: true` to the step if you would rather read the outputs and decide yourself.

## Secrets

Add each store key as a repository secret (**Settings → Secrets and variables → Actions**) and pass them as `env`. Multi-line keys like a Samsung private key or a Google JSON key can be pasted as they are.

## Full example

See [examples/release.yml](../examples/release.yml). It builds a signed AAB and APK, then publishes to every store when you push a tag like `v1.4.0`.

## Retry a failed run

The report is saved as `storecaster-report.json`. Upload it as an artifact if you want to keep it. Running the workflow again with the same build is safe: stores whose live version is already this versionCode are skipped.
