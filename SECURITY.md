# Security policy

storecaster holds keys that can publish apps to many stores, so security reports are taken seriously.

## Reporting a vulnerability

Please do **not** open a public issue. Use GitHub's private reporting instead:
[Report a vulnerability](https://github.com/ISHANX007/storecaster/security/advisories/new).

You will get an answer within a few days. Please include steps to reproduce and the version you used.

## Keeping your keys safe

- Keep keys out of `storecaster.json`. Write `"env:NAME"` and put the key in an environment variable or a CI secret. The `.gitignore` already ignores key files and keystores.
- Give each store key only the permissions it needs (for example, a Play service account with access to one app).
- storecaster masks every key and token in its output and never writes them to the report. If you see one printed, please report it.
- If a key leaks, revoke it in that store's console right away (Google Cloud service account keys, Amazon security profile, Samsung service account, Huawei API client, Indus API key, GitHub token, and `/revoke` in @BotFather).
