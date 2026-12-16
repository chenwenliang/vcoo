# Deploying VCO

This guide is for running VCO for other people on your own server. For a local development setup, see **Run it locally** in the [README](README.md).

VCO has not been tested in a public production deployment yet. The numbers below come from load tests on a single development machine with simulated model services. Measure on your own hardware before opening it to users.

## 1. What you deploy

| Part | How it runs |
| --- | --- |
| API service | `uvicorn vco.api.main:app` (Python 3.11+), from `services/backend` |
| Worker | `python -m vco.worker.main`, from `services/backend`, with **the same environment variables** as the API |
| Database | PostgreSQL 17 |
| Website | Static files built from `apps/web` |
| Admin console | Static files built from `apps/admin`, on its own address |
| Chrome extension | A package you build with your website's address and publish from the admin console |

Both the website and the admin console call the API at `/api/` **on their own address**. Put a reverse proxy with HTTPS in front: serve each site's built files and forward `/api/` to the API service. Different addresses for a site and its API break sign-in (cookies and CSRF checks).

Requirements: Linux server, Python 3.11 or later, PostgreSQL 17, a reverse proxy with HTTPS; Node.js 24 (24.15 or later; Node.js 25 and newer are not supported yet) to build the sites and the extension.

## 2. Backend configuration

Copy `services/backend/.env.example` and set the following. Keep the file only on the server and never commit it.

| Setting | What to do | If you don't |
| --- | --- | --- |
| `VCO_ENV=production` | Set it for both the API and the worker | Development-only endpoints stay on: anyone can read emails from the local outbox and read captcha answers. With an `https` address and no production setting, the services refuse to start |
| `VCO_WEB_ORIGIN`, `VCO_ADMIN_ORIGIN` | Your `https://` website and admin console addresses | Sign-in, cookies and origin checks fail; a non-https address in production refuses to start |
| `VCO_TOKEN_SECRET`, `VCO_MASTER_KEYS`, `VCO_CURRENT_KEY_VERSION` | **Generate new values** (commands in `.env.example`); never reuse development values | Missing or short values refuse to start. Leaked values let others forge sign-ins and decrypt the model keys users saved |
| `VCO_DATABASE_URL` | Your database with a **new password** (the example contains the development password `vco-dev-only`) | Easy to break into |
| `VCO_EXTENSION_IDS` | The ID(s) of the extension you publish, comma-separated (see section 5) | Requests from the extension are rejected |
| `VCO_EMAIL_MODE` | `smtp` with `VCO_SMTP_HOST`, `VCO_SMTP_PORT`, `VCO_SMTP_USER`, `VCO_SMTP_PASSWORD`, `VCO_SMTP_FROM` (STARTTLS); or `off` | The development outbox refuses to start in production. With `off`, no sign-up notifications are sent and password reset says it is not supported |
| `VCO_ADMIN_INITIAL_PASSWORD` | A strong initial password for the built-in `admin` account (not `admin`, at least 8 characters); give it only to the operator, and change it at first sign-in | Refuses to start in production |
| `VCO_AUDIO_DIR` | An **absolute path**; the API and the worker must read and write **the same folder** (same machine or shared storage). Temporary files, no backup needed | Refuses to start if not absolute. If the two see different folders, subtitles for videos without captions come out empty |
| `VCO_PUBLIC_INSTANCE` | Keep the default (`true`) and leave `VCO_MODEL_ENDPOINT_ALLOWLIST` empty | Users could point "model addresses" at your internal network |
| `VCO_GOOGLE_CLIENT_ID`, `VCO_GOOGLE_CLIENT_SECRET` | Optional. Register `https://<your site>/api/v1/auth/google/callback` with Google | The Google button says it is not available |

The other settings in `.env.example` have working defaults.

## 3. Database

- Before every start of a new version, upgrade the schema: `alembic upgrade head` (from `services/backend`).
- The first time the schema is created, the extension version in `infra/extension-release.json` and its package in `infra/releases/` are imported as the current version. Those are **local test builds** that only connect to `http://127.0.0.1:8710` — publish your own build (section 5) before opening the site.
- `max_connections` must cover: API processes × (pool + overflow) + workers × (pool + overflow) + one listener per API process + room for maintenance. With 2 API processes, 2 workers and default settings: 2×20 + 2×20 + 2 = 82; set 200.
- Single server: connect directly. Several servers: you can put PgBouncer (transaction mode, 1.21 or later with `max_prepared_statements`, e.g. 200) in front, point `VCO_DATABASE_URL` at PgBouncer, but point `VCO_LISTEN_DATABASE_URL` and `alembic upgrade head` **directly at the database** (live notifications cannot go through transaction pooling).
- If the database runs on a different machine from the API, keep the clocks in sync (NTP); push timing in the admin console compares the two.

## 4. Processes and reverse proxy

- API: `uvicorn vco.api.main:app --workers N`. On a single 4-core server (application and database together), 2 API processes and 2 workers did best in our simulated load tests; more did not help. Re-check on your machine.
- If the reverse proxy runs on another machine, start the API with `--forwarded-allow-ips=<your proxy's address>` (only your proxy; never `*`). Otherwise all users appear to come from the proxy and per-address limits (sign-up, sign-in failures, password reset) are shared by everyone.
- Limit request bodies on the proxy: `/api/` at most 8 MB; `/api/v1/admin/release/upload` slightly above `VCO_RELEASE_UPLOAD_MAX_MB` (default 20 MB). Also set a body read timeout (for nginx: `client_max_body_size`, `client_body_timeout`) against very slow uploads.
- Send `Referrer-Policy: no-referrer` for `/reset-password` and don't log its query string (it contains a one-time token).
- Subtitles are pushed with Server-Sent Events (`/api/v1/jobs/{id}/events`). The API sends `X-Accel-Buffering: no`, which nginx honours; with other proxies make sure `text/event-stream` responses are not buffered.
- Building the website: `VITE_VCO_EXTENSION_IDS=<your extension IDs> VITE_VCO_INSTANCE=self npm run -w @vco/web build`, then `npm run -w @vco/admin build`. Do **not** set `VITE_VCO_DEV_OUTBOX`, and never serve the sites with the Vite development server.

## 5. The Chrome extension

1. Build it for your site: `VCO_SERVER_ORIGIN=https://<your site> npm run -w @vco/extension package`. The result is written to `infra/releases/`.
2. Raise `version` in `apps/extension/package.json` for every release, and update `notes` in `infra/extension-release.json`.
3. Check the package against the current code: `node scripts/release-check.mjs --expect-origin https://<your site>`.
4. Upload and publish it in the admin console under **Releases**; then check what users download: `node scripts/release-check.mjs --site https://<your site>`.
5. **Extension ID**: the direct-download package carries the development public key `apps/extension/dev-key.pub.b64` in its manifest, so its ID is the same as the development build's (`apps/extension/dev-extension-id.txt`). For an ID of your own, replace that file with the public key of your own key pair before packaging; decide this before your first release, because changing the ID later means users must reinstall. If you publish in the Chrome Web Store, add the store's ID to `VCO_EXTENSION_IDS` and `VITE_VCO_EXTENSION_IDS`.
6. Upgrade the backend and the extension together when a release changes the API they share.

## 6. Admin accounts

- Keep **at least two** working super-admin accounts.
- If no super admin can sign in, run the recovery command on the server, from `services/backend`, with the same environment variables as the API, **interactively** in a terminal:

  ```sh
  .venv/bin/python -m vco.cli.recover_admin reset-password <account>   # sets a temporary password; must be changed at next sign-in
  .venv/bin/python -m vco.cli.recover_admin enable <account>           # re-enables a disabled account
  ```

  It shows which database it is connected to and asks you to type the account again before changing anything; each change is written to the audit log. It only works for accounts that hold the super-admin role. Don't use `--batch` (for tests only) and don't pipe a password into it (it would stay in your shell history).
- Grant the **Permissions** menu only to admins you fully trust. An admin with it can create admin accounts and edit roles within their own menus, so taking the menu away later does not remove accounts or roles they prepared. When you revoke it, review the accounts they created and the roles they changed (audit log entries `admin_create` and `role_save`).

## 7. Terms of Service and Privacy Policy

The Terms and Privacy Policy shipped with VCO are written for "the operator of this website" and describe how this code behaves. **Replace them with your own**, reviewed for your jurisdiction, before you open the site:

- The texts are in `packages/i18n/src/zh.json`, `en.json` and `ja.json` (keys starting with `legal.`).
- When you change them, update `LEGAL_VERSION` and `LEGAL_EFFECTIVE_DATE` in `services/backend/vco/domain/legal.py`; users who agreed to an older version are asked to agree again.

## 8. Optional: country statistics

`scripts/update-geoip.sh` downloads the free DB-IP country database (licensed CC BY 4.0) to `services/backend/var/geoip/`; run it monthly and restart the API. Without it, every user's country is recorded as unknown and everything else works. The admin dashboard shows the required attribution "IP Geolocation by DB-IP"; keep it.

## 9. Before you open the site

- [ ] Everything in sections 2–7 is set.
- [ ] `https://<your site>/api/v1/dev/outbox?email=a@b.c` and `https://<your site>/api/v1/dev/captcha-answer?captcha_id=x` both return 404.
- [ ] Your own extension build is published, and `release-check.mjs --site` reports a match.
- [ ] In "Settings", a model address like `http://127.0.0.1:1` is rejected by "Test connection".
- [ ] On a computer that never had VCO: open your site, download and verify the extension (SHA-256 shown on the install page), sign up, and get subtitles once on YouTube and once on X.
- [ ] Load-test on your machine if you expect many users (`tests/load/`, with your own audio samples).
