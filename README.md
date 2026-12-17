<div align="left">
  <a href="https://github.com/chenwenliang/vcoo">
    <img src="apps/extension/public/icons/128.png" alt="VCO" width="80" height="80">
  </a>

  <h3>VCO</h3>
  <p>
    <img src="https://img.shields.io/badge/Chrome-extension-369eff?labelColor=black&logo=googlechrome&logoColor=white" alt="Chrome extension" />
    <img src="https://img.shields.io/badge/YouTube-supported-ff0033?labelColor=black&logo=youtube" alt="YouTube supported" />
    <img src="https://img.shields.io/badge/X-supported-1d9bf0?labelColor=black&logo=x" alt="X supported" />
    <img src="https://img.shields.io/badge/UI-中文%20%7C%20English%20%7C%20日本語-ffcb47?labelColor=black" alt="Three interface languages" />
    <img src="https://img.shields.io/badge/models-bring%20your%20own%20key-black?labelColor=black" alt="Bring your own key" />
    <img src="https://img.shields.io/badge/license-MIT-green?labelColor=black" alt="MIT license" />
    <br />
    <br />
    <img src="apps/web/public/site/shots/en/yt-overlay.webp" alt="Bilingual subtitles below a YouTube video" width="46%" />
    <img src="apps/web/public/site/shots/en/library.webp" alt="Subtitle library" width="46%" />
    <br />
    <br />
  </p>
</div>

**English** · [中文](README.zh-CN.md) · [日本語](README.ja.md)

VCO is a Chrome extension that shows bilingual subtitles right below videos on the original site, and saves every subtitle to your library so you can read, edit and export it later.

Translation and speech recognition run on **your own model accounts**; the model provider bills you directly.

This repository contains everything needed to run VCO yourself: the Chrome extension, the product website, the admin console and the backend service. See [DEPLOYMENT.md](DEPLOYMENT.md) before running it for other people.

## 💡 Why VCO

### For viewers

- **Understand foreign-language videos where they are**: no downloading, no other player. Watch with bilingual subtitles directly on YouTube and X, listening to the original audio.
- **Accurate, readable translation**: sentences are translated whole, with context and the domain you pick (news, education, technology, finance, …); terms stay consistent within a video.
- **Subtitles as you watch**: videos without captions work too. Subtitles are prepared ahead, so the translation is there when someone starts speaking.
- **Know what you spend**: your own model account; every subtitle shows its usage and estimated cost. Watching again or reopening a saved subtitle costs nothing.
- **Keep what you watched**: subtitles go to your library automatically. Search, review, fix translations, export TXT and bilingual SRT.
- **Reuse what others made**: if someone has shared a subtitle for the same video, load it for free.

### For operators

- **No model costs**: VCO does not sell or advance model usage. Recognition and translation are billed to each user by their own provider, so more users do not mean higher model bills for you.
- **Subtitles accumulate**: subtitles users share, and the content of deleted subtitles (anonymized into public subtitles), can be offered to other users, avoiding repeated spending on the same video.
- **International from day one**: the website, extension panel and subtitle overlay are available in Chinese, English and Japanese.
- **Operable and manageable**: a separate admin console with a dashboard, service health and alerts, user and content management, usage and cost, extension releases, permissions and an audit log.

## 🚀 How it works for a viewer

1. **Install and pin the extension**: download the package from the website following the illustrated guide and load it into Chrome (the checksum is shown so you can verify it; both the website and the extension panel tell you when a new version is out). Pin it to the toolbar, then sign up and sign in with your email.
2. **Connect your model services**: under **Settings** on the website, add a translation service and a speech-recognition service. You can test the connection before saving.
3. **Translate on the original site**: open a YouTube video or an X post, click VCO in the toolbar, confirm the video, languages and domain, and click **Start translating**. Subtitles appear below the video; closing the panel does not stop the job.
4. **Review in your library**: open the library on the website to read sentence by sentence, edit translations, export or share.

> [!NOTE]
>
> **Bring your own key.** VCO does not sell models and has no paid fallback model. Every recognition and translation uses the services you configured, and the panel tells you which way a subtitle is produced and whether it will cost anything.

## 🧭 Architecture

VCO has four parts; viewers only touch the first two:

| Part | Used by | What it does |
| --- | --- | --- |
| Chrome extension | Viewers | Recognizes videos on YouTube / X, starts and stops translation, shows the subtitle overlay below the video. When there are no captions, it records only the video's own audio, finds the parts where someone is speaking in the browser, compresses them and uploads only those parts |
| Product website | Viewers | Product pages, install guide, sign-up and sign-in, model service settings, subtitle library (read, edit, export, share, usage) |
| Admin console | Operators | Dashboard, service health and alerts, users, content, models, usage and cost, email settings, extension releases, permissions, audit log |
| Backend service | — | Accounts and sign-in, encrypted key storage, job scheduling, calls to the user's model services, subtitle storage, live push of new subtitles to the extension |

```mermaid
flowchart LR
  subgraph Browser
    EXT[Chrome extension<br/>panel · overlay · video audio · speech segments]
    WEB[Product website<br/>settings · library]
  end
  ADMIN[Admin console]
  subgraph Backend
    API[API service<br/>sign-in · jobs · subtitles · live push]
    WK[Worker<br/>recognition · translation · scheduling]
    DB[(PostgreSQL)]
  end
  MODEL[User's own model services<br/>translation · speech recognition]
  SITE[YouTube / X]

  SITE -. plays on the original site .- EXT
  EXT -- video info / captions / audio segments --> API
  API -- live subtitles --> EXT
  WEB --> API
  ADMIN --> API
  API <--> DB
  WK <--> DB
  WK -- user's key --> MODEL
```

## ✨ Features

### 🎬 Bilingual subtitles on the original site

Open a video, click VCO in the toolbar, choose the target language and a domain (general, news, education, technology, finance, …) and start.

- YouTube videos and Shorts, and videos in X posts.
- The overlay can be dragged (or nudged with the arrow keys); font size, width and background opacity are adjustable.
- Show both languages or the translation only; focus mode dims the page and highlights the video (Esc to leave).
- Adjusting the overlay only changes the display, never the subtitle's original timing.

![Bilingual subtitles below a video in an X post](apps/web/public/site/shots/en/x-overlay.webp)

### 📝 Where subtitles come from

VCO looks for existing captions first and only recognizes audio when there are none; the panel says which one is used.

- **Captions uploaded by the author come first**: translated directly, with accurate timing, using only the translation service.
- **On X, when there are no author captions**, X's automatic captions are used.
- **When there are none**, the extension records only the video's own audio (not other sounds on the page), finds the speech in your browser, compresses it and uploads just those segments; the text and timing are recognized, then translated. Uploaded audio is a temporary file and is deleted after processing.
- **If someone shared the same subtitle**, you can load it for free.

### ⏱️ Subtitles while you watch, no paying twice

- When the subtitle is not ready yet, the video pauses for a few seconds like buffering (the overlay says it is preparing). You can turn "subtitle buffering" off in settings; subtitles then appear slightly after the speech.
- Seeking back to a part you have watched shows its subtitles at once, without recognizing or translating again.
- Seeking to a new position continues from there.

![Extension panel](apps/web/public/site/shots/en/panel.webp)

### 📚 Review and edit in the library

Every subtitle goes to the library and follows your account to any computer.

- One card per video showing how complete its subtitle is; search, filter by target language, and resume where you left off.
- Read sentence by sentence; click a timestamp to jump to that point of the original video. Parts without subtitles are marked, and you can go back to the site to fill them in.
- Edit translations sentence by sentence, or correct the source language.
- See each subtitle's usage and estimated cost (CNY in the Chinese interface, USD in English, JPY in Japanese).
- For a video you only partly watched, choose "use this one and fill in the missing parts" to process only what is missing. A different language or domain creates a separate subtitle and keeps the existing one.

![Subtitle details](apps/web/public/site/shots/en/detail.webp)

### 📤 Export TXT and bilingual SRT

- Timestamped TXT for reading, bilingual SRT for players; exports always use the original timing.
- Partial subtitles can be exported too: SRT contains only sentences with subtitles, TXT marks the gaps.

![Export subtitles](apps/web/public/site/shots/en/export.webp)

### 🤝 Share a subtitle

- Once shared, other VCO users opening the same video with the same languages and domain get it recommended in the panel and load it for free.
- A shared subtitle includes the source text, the translation (with your edits), timing and basic video information. It never includes your key, the video's audio or your account details; it is not published anywhere and does not show who you are.
- You can withdraw it at any time: it is no longer offered to new people, while those who already have it can still view and export it.
- When a shared subtitle is partial, others can copy it and fill in the rest with their own model, paying only for that part.

### 🌐 Three interface languages

The website, the extension panel and the overlay are available in Chinese, English and Japanese, following the browser by default. When signed in, the website and the extension share the same language setting.

### 🛠️ Admin console

The admin console is a separate website (Chinese and English) with accounts completely separate from user accounts.

- Ten menus: dashboard, service health, users, content, models, usage and cost, configuration (email), releases (new extension versions), permissions, audit log.
- Service health: how long users wait in the queue, how fast the API answers and subtitles are pushed, how many model calls are in flight, whether each worker is alive, plus trends for the last hour, 24 hours and 7 days. When a threshold is crossed, admins with access to this menu see a yellow (warning) or red (alert) bar at the top of every page; alerts are emailed to the alert recipients set under configuration, at most one email per item per 30 minutes, and one more when it recovers.
- Permissions per menu: an admin can have several roles; menus without permission are hidden and their APIs refuse access.
- Super admins have every menu. Only a super admin can change other admins' roles, reset their passwords, or disable and enable them; a super admin cannot remove their own super-admin role.
- Sign-in needs a verification code; repeated wrong passwords lock the account; 30 minutes of inactivity signs you out. Sign-ins, changes and refused attempts are logged; the log is read-only.

## 🧠 Supported model services

Translation and speech recognition each connect to your own service:

| Connection | Used for | Notes |
| --- | --- | --- |
| OpenAI-compatible API | Translation, recognition | OpenAI and services compatible with its API. For recognition, Groq's whisper-large-v3-turbo is recommended (fastest in our tests, about 0.5 s per segment); OpenAI's whisper-1 also works |
| Gemini native | Translation | Google Gemini's native API |
| Anthropic native | Translation | Anthropic Claude's native API |
| WhisperX (self-hosted) | Recognition | The address and key of your own WhisperX service |

## 🔐 Cost and privacy

| | |
| --- | --- |
| Cost | The extension is free and VCO charges nothing for models. Your provider bills recognition and translation; watching a saved subtitle again costs nothing |
| Keys | Stored encrypted in the backend; pages only show the last four characters; used only for the service you configured |
| Audio | Only speech segments are uploaded (cut in your browser). Nothing is kept long-term: uploaded audio is a temporary file deleted after processing, and deletion is logged |
| Subtitles | Visible only to you by default; sharing does not reveal who you are and can be withdrawn at any time |
| Deletion | A deleted subtitle leaves your library; its content is anonymized into a public subtitle that other users can keep using |
| Account | Email + password with a verification code and consent to the Terms and Privacy Policy; repeated wrong passwords lock the account temporarily; passwords can be reset by email (needs email delivery configured in the backend) |
| Platforms | No video downloads on the server, no extra requests to the platform, no interference with ads. At the first sign of platform limits, preparing ahead stops, subtitles are produced as you watch, and you are told |

## 🧩 Not supported yet

- Live streams, X Spaces, dubbing, mobile browsers;
- Copy-protected (encrypted) videos: when the audio cannot be recorded, the panel says so;
- Google sign-in: the button is there but says it is not available yet.

## 🏗️ Tech stack

| Layer | Technology | Notes |
| --- | --- | --- |
| Chrome extension | Manifest V3, TypeScript, React, Vite; speech detection with Silero VAD (onnxruntime-web); compression with the browser's built-in Opus encoder (WebCodecs) | Content scripts recognize videos on YouTube / X, show the overlay and record the video element's own audio; an offscreen page detects speech, cuts segments, compresses them to OGG/Opus and uploads them; the background script handles sign-in state and messaging |
| Website, admin console | React, React Router, Vite; dashboard charts with Recharts | Three-language packs and UI components are shared under `packages/` |
| API service | Python, FastAPI, Pydantic | One `/api/v1` API; subtitles are pushed to the extension over SSE, and after a disconnect it catches up by event sequence number |
| Worker | Python | Claims work from the database, checks uploaded audio segments (without re-decoding), calls the user's recognition and translation services, saves subtitles; model calls run concurrently |
| Data | PostgreSQL 17, SQLAlchemy, Alembic | Accounts, subtitles, jobs and events live in one database; the job queue and live notifications (LISTEN / NOTIFY) also use it — no separate message queue |
| API contract | OpenAPI → TypeScript types | The backend exports the API description and the frontends generate types from it |
| Security | AES-GCM for keys, JWT sign-in tokens | Model service addresses are validated before calls; users can only access their own data |
| Scaling | Multiple API and worker processes | Connect directly to the database on a single server; with several servers, put PgBouncer (transaction mode) in front |

## 🧱 Run it locally

Requirements: Node.js 24 (24.15 or later, see `engines` in `package.json`), Python 3.11 or later, PostgreSQL 17, Chrome, and ffmpeg (used by the audio tests).

```sh
# 1. Install dependencies
npm ci
cd services/backend && python3 -m venv .venv && .venv/bin/pip install -e '.[test]' -c requirements.lock && cd ../..

# 2. Create the local development database (the password matches .env.example; local use only)
psql -d postgres -c "CREATE ROLE vco LOGIN PASSWORD 'vco-dev-only'"
createdb -O vco vco

# 3. Configure the backend. Copy the example, then fill in:
#    VCO_MASTER_KEYS:   python3 -c "import os,base64;print('1:'+base64.b64encode(os.urandom(32)).decode())"
#    VCO_TOKEN_SECRET:  python3 -c "import secrets;print(secrets.token_urlsafe(48))"
#    VCO_EXTENSION_IDS: the ID in apps/extension/dev-extension-id.txt (fixed for the development build)
#    .env stays on your machine; never commit or share it.
cp services/backend/.env.example services/backend/.env

# 4. Build the extension, then in chrome://extensions turn on Developer mode,
#    click "Load unpacked" and choose apps/extension/dist
npm run -w @vco/extension build

# 5. Start the API (8700), the worker, the website (8710) and the admin console (8720)
sh scripts/dev.sh
```

On first start the admin console creates a super admin `admin` with the initial password `admin`. To use a different initial password, set `VCO_ADMIN_INITIAL_PASSWORD` in `.env` before the first start (it is only used while no admin exists yet). You must change the password at first sign-in.

Without email delivery configured, sign-up notifications and password-reset emails go to a local outbox; the sign-in and password-reset pages link to it.

### Tests

```sh
cd services/backend && .venv/bin/python -m pytest -q   # backend (creates its own vco_test database; your user needs permission to create databases)
npm run typecheck                                       # type checks
npx vitest run                                          # unit tests
sh scripts/e2e.sh                                       # browser end-to-end tests (separate test services and simulated models; does not touch the dev services)
```

Some browser tests generate speech with the macOS `say` command, so the full browser suite runs on macOS. GitHub checks run the type checks, unit tests and backend tests on Linux.

The scripts under `tests/real/` call real model services and real websites; they need your own accounts, keys and sample files, and are not part of the regular test run. The load-test tools under `tests/load/` also need your own audio samples.

### Repository layout

```
apps/extension     Chrome extension (toolbar panel, video detection, recording and speech segments, preparing ahead, subtitle overlay)
apps/web           Product website (home, features, cost and privacy, FAQ, install guide, sign-up/sign-in, settings, library and details)
apps/admin         Admin console (dashboard, health, users, content, models, usage and cost, configuration, releases, permissions, audit log)
packages/contracts API contract shared by frontend and backend (generated from the backend's OpenAPI)
packages/i18n      Three-language packs
packages/ui        UI components
services/backend   Backend: FastAPI API + worker (recognition, translation, scheduling), PostgreSQL
infra/releases     Locally built extension packages (test builds)
tests/e2e          Browser end-to-end tests
tests/real         Real-model and real-website test scripts
tests/load         Load-test tools
docs/reference     Technical reference (in Chinese): APIs, push events, error codes, internal modules
```

## 📚 More

- [DEPLOYMENT.md](DEPLOYMENT.md) — deploying VCO for other people: required security settings and things to replace (including the Terms and Privacy Policy).
- [CONTRIBUTING.md](CONTRIBUTING.md) — how to propose changes.
- [SECURITY.md](SECURITY.md) — how to report a security issue privately.
- [NOTICE](NOTICE) — third-party components and materials.

A note on the code: comments and many internal notes are in Chinese, and IDs such as `PLAN-…`, `ISS-…`, `CHG-…` or `DEC-…` refer to the author's private development records. You can safely ignore them.

## 📄 License

[MIT](LICENSE) © 2026 chenwenliang. Third-party components and materials keep their own licenses; see [NOTICE](NOTICE).
