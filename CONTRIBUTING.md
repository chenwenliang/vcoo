# Contributing to VCO

Thank you for helping improve VCO. Bug fixes, new features, translations and documentation are all welcome.

## How changes get in

- Every change goes through a **pull request** to `main`. The maintainer reviews each pull request, and nothing is merged without the maintainer's approval.
- For anything larger than a small fix, please **open an issue first** to describe what you want to change and why, so we can agree on the approach before you spend time on it.
- Security problems are the exception: do **not** open a public issue — follow [SECURITY.md](SECURITY.md).

## License of your contribution

VCO is released under the [MIT License](LICENSE). By submitting a pull request, you agree that your contribution is licensed under the same MIT License (as in GitHub's Terms of Service, "inbound = outbound"). There is no contributor license agreement to sign.

Only submit work you have the right to contribute. Do not add secrets, personal data, or media (videos, audio, images) that you do not have permission to publish.

## How this repository is maintained

VCO is developed in the author's private repository, and this public repository receives exported snapshots of it. Pull requests merged here are carried back into the private repository and are included in later exports, so your commit stays in this repository's history.

## Setting up

Follow **Run it locally** in the [README](README.md): Node.js 24 (24.15 or later; Node.js 25 and newer are not supported yet), Python 3.11 or later, PostgreSQL 17, Chrome and ffmpeg.

## Before you open a pull request

Run the checks that cover your change:

```sh
npm run typecheck                                       # type checks
npx vitest run                                          # unit tests (extension, website, admin console, scripts)
cd services/backend && .venv/bin/python -m pytest -q    # backend tests
sh scripts/e2e.sh                                       # browser end-to-end tests (macOS; some tests use the `say` command)
```

GitHub runs the type checks, unit tests and backend tests on every pull request. If you cannot run the browser tests (for example, you are not on macOS), say so in the pull request.

Please also:

- **Keep the change focused.** Change what the pull request is about and nothing else; avoid unrelated refactoring or reformatting.
- **Add or update tests** when behaviour changes, and cover error cases, not only the happy path.
- **Keep the API contract in sync.** If you change the backend API, regenerate the shared types with `npm run contracts` and commit the result in `packages/contracts/src/`.
- **Update the interface texts in all three languages** (`packages/i18n/src/zh.json`, `en.json`, `ja.json`; the admin console uses `apps/admin/src/i18n/`). If you cannot write one of the languages, say so and the maintainer will help.
- **Describe what you tested** in the pull request, and which parts are untested.

## About the existing code

- Code comments and the technical reference in `docs/reference/` are mostly written in Chinese. You may write new comments in English or Chinese.
- IDs such as `PLAN-…`, `ISS-…`, `CHG-…`, `DEC-…` or `R-P…` in comments refer to the author's private development records. You can ignore them, and you do not need to add new ones.
- The scripts under `tests/real/` call real model services and real websites and need your own accounts and keys; they are not required for a pull request.

## Questions

Open an issue if something is unclear — including if these instructions do not work for you.

