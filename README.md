# 🎮 AIO-Games — Game Update Tracker

A self-hosted game update tracker for your NAS. It watches SkidRow and CS.RIN.RU for new releases, matches them to Steam and IGDB, checks the games in your local library, and pings you on Telegram when one of your tracked games gets an update.

`main` is the **NAS edition**: one container, no accounts, built to sit on your home network next to your game library.

**[🌐 Live Demo](https://aiogames.iforgor.cc)**

> The demo runs the public build, not this NAS edition, and is for testing only — self-host for reliable long-term use.

## 🖼️ Screenshots

> These were taken before the "polished glass" redesign, so the current look is different.

| Platform | Home | Tracking | Downloads |
|----------|------|----------|-----------|
| **PC** | ![PC Home](docs/images/pc-home-with-posts.png) | ![PC Tracking](docs/images/pc-tracking-page.png) | ![PC Downloads](docs/images/pc-tracking-page-dl-options.png) |
| **Mobile** | ![Mobile Home](docs/images/moble-home-with-posts.png) | ![Mobile Tracking](docs/images/mobile-tracking-page.png) | ![Mobile Downloads](docs/images/mobile-tracking-page-dl-options.png) |

---

## ✨ Features

### Discovery
- **Home feed** — Recent SkidRow PC uploads from the last 24 hours plus the newest CS.RIN.RU releases, with search across both sources
- **Site filter** — Pick SkidRow, CS.RIN.RU or both (`?site=skidrow,csrin`). If a filtered search comes back empty it widens to every site and tells you why
- **CS.RIN.RU poster filter** — A dropdown under the CS.RIN chip lists the uploaders in the current feed with their post counts; pick some to see only their posts. Your choice survives reloads
- **Release preferences** — Avoid online fixes, prefer 0xdeadcode releases for online fixes, avoid repacks, or show repacks only (Settings → Discovery)
- **Smart version detection** — Semantic versions, build numbers, date-based versions, scene group tags and 50+ release name formats, plus version numbers read from CS.RIN.RU patch posts

### Library & Tracking
- **Library page** — Your tracked games with their update status, a **Check Updates** button and a **Scan Library** button
- **NAS library scan** — Point `LIBRARY_ROOT` (and optionally `LIBRARY_DOWNLOAD_ROOT`) at your game folders, and tracked games you already have get marked as installed. A watcher rescans when files change
- **Keep-latest cleanup** — Opt in with `LIBRARY_STALE_DELETE_ENABLED=true` to delete older archives of a game and keep only the newest (`LIBRARY_STALE_KEEP_COUNT`, default 1). Patch archives, extracted folders and multi-part sets are never touched
- **Updates page** — Shows the 2 newest updates per game
- **Automatic update checks** — A built-in background scheduler checks tracked games every hour, no cron needed
- **Per-game alerts** — Turn notifications on or off for each tracked game

### Game Pages
- **Steam game pages** — `/appid/{id}` with the game's art, version history, installed vs latest version, and a Sources and alerts panel
- **Ratings** — Metacritic critic score, IGDB user rating (with the critic aggregate) and Steam's review summary, with SteamSpy as a fallback
- **Non-Steam games** — Games with no Steam app (recomps, console ports) get an IGDB-based page at `/appid/igdb-<id>` and can be tracked too

### Matching
- **Steam auto-verification** — Resolves Steam app IDs with a confidence threshold
- **SteamDB monitoring** — Reads SteamDB build history through the Python backend to compare build numbers
- **IGDB integration** — Cover art, genres, platforms, companies, release dates and ratings
- **Roman numeral search** — Searches both "Schedule 1" and "Schedule I"
- **Sequel & DLC detection** — Spots numbered sequels, expansions, remasters and definitive editions
- **Title cleaning** — Strips scene tags, platform tags and release group names for clean display

### Notifications
- **Telegram** — Update alerts with game art through a shared bot. Uses `getUpdates` long-polling, so no public URL or webhook is needed
- **RSS feeds** — Personal update feeds you can manage from Settings → Feeds

### Maintenance
- **Maintenance page** — Library stats, title editing for tracked games, and the trusted CS.RIN.RU poster list (posts from trusted posters rank first)

---

## 🏗️ How It Fits Together

One container runs two processes:

| Part | What it does |
|------|--------------|
| **Next.js frontend** (port 3000) | The UI, most API routes, the scheduler and the Telegram bot |
| **FastAPI backend** (`127.0.0.1:8000`, never published) | SkidRow and CS.RIN.RU scraping, Cloudflare solving, SteamDB build history and tracking reads |

The Next.js middleware forwards the ported `/api` routes to the backend and signs them with an internal key that's generated fresh on every start. If either process dies, the container exits so Docker's restart policy brings both back.

---

## 🚀 Quick Start (NAS)

### Prerequisites
- Docker with Compose
- A FlareSolverr container reachable as `flaresolverr` on the same Docker network (Byparr optional), for SkidRow's Cloudflare check

### Run it

```bash
git clone https://github.com/LukeWarmSodas/AIOgames.git
cd AIOgames

# Put your secrets in stack.env (see below), then:
docker compose -f docker-compose.nas.yml up -d --build
```

The app is then on **http://your-nas:3001**. Edit the volume paths in `docker-compose.nas.yml` to match your NAS before the first start.

To use the published image instead of building it, set `AIOGAMES_IMAGE=ghcr.io/lukewarmsodas/aiogames:main` and drop `--build`.

> ⚠️ **There's no login.** Anyone who can reach the port controls the app. Keep it on your LAN or behind a VPN, and don't put it on the public internet.

### Local Development

```bash
npm install
cp .env.development.example .env.local
# Edit .env.local with your settings
npm run dev
```

The Python backend lives in `backend/` (`pip install -r backend/requirements.txt`, then `uvicorn app.main:app` from that folder). Both use the SQLite file at `data/db/aiogames.db`, which the frontend creates on first start; set `SQLITE_PATH` for both to move it. `npm run test:db` tests the database layer.

---

## ⚙️ Configuration

Secrets go in `stack.env`; `docker-compose.nas.yml` already sets the container paths and defaults. The main ones:

```env
# AIOGAMES_URL=http://your-nas:3001   # the address you open in a browser, used in notification and RSS links

# Recommended — IGDB (art, ratings, non-Steam game pages)
# Create an app at https://dev.twitch.tv/console
IGDB_CLIENT_ID=your-twitch-client-id
IGDB_CLIENT_SECRET=your-twitch-client-secret

# Optional — fallback game images when IGDB has none
RAWG_API_KEY=your-rawg-api-key

# Optional — Telegram (long-polling, no public URL needed)
TELEGRAM_BOT_TOKEN=your-bot-token-from-botfather

# Optional — CS.RIN.RU source
# Without these, CS.RIN.RU is hidden from the site filter.
# Use a dedicated bot account; it's shared by the whole app.
CSRIN_USERNAME=your-csrin-bot-username
CSRIN_PASSWORD=your-csrin-bot-password
# Comma-separated posters whose releases rank first, e.g. Owla
# CSRIN_RELIABLE_POSTERS=

# Optional — Byparr, tried when FlareSolverr can't get past SkidRow's Cloudflare check
# (FLARESOLVERR_URL is set in the compose file to http://flaresolverr:8191/v1)
# BYPARR_URL=http://byparr:8191/v1

# Optional — library cleanup (see Library & Tracking above)
# LIBRARY_STALE_DELETE_ENABLED=false
# LIBRARY_STALE_KEEP_COUNT=1
```

See [`.env.example`](.env.example) and the comments in [`docker-compose.nas.yml`](docker-compose.nas.yml) for every other setting, including timeouts, solver limits and the library watcher.

### Your data

Tracked games, settings and history live in one SQLite file in the `db` volume, so there's no database server or account to set up. Keep that volume on a disk of the NAS itself, not on a network share. To back it up, stop the container and copy the file.

Updating from a version that used MongoDB? [Follow these steps](docs/SQLITE.md) first: the app won't start until your library is imported.

---

## 📡 Sources

| Site | How it's read | Search | Recent | Notes |
|------|---------------|--------|--------|-------|
| SkidRow Reloaded | WordPress API, listing pages as a fallback | ✅ | ✅ | Recent feed is the `/pc/` list from the last 24 hours. Cloudflare-gated, so it goes through FlareSolverr, then Byparr |
| CS.RIN.RU | phpBB forum, bot login | ✅ | ✅ | Needs `CSRIN_USERNAME`/`CSRIN_PASSWORD`. Only posts with a build or version label count as releases; Online-Fix releases are flagged, and Titeuf's Forum 22 releases are skipped |

SteamRip, SteamUnderground, FreeGOG, ReloadedSteam, Online-Fix, DODI and FitGirl are no longer live sources. They were retired while the scrapers moved to the Python backend.

---

## 📲 Telegram Setup

1. Create a bot with [@BotFather](https://t.me/botfather) and set `TELEGRAM_BOT_TOKEN`
2. Send `/start` to your bot to get your chat ID
3. Enter the chat ID (or your `@username`) in **Settings → Notifications**, save, and hit **Test Telegram**

Bot commands: `/update`, `/track <title>`, `/untrack <title>`, `/search <query>`, `/list`, `/id`, `/settings`, `/help`

---

## 🛠️ Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | Next.js 15, React 19, TypeScript, Tailwind CSS |
| Backend | Next.js API routes, FastAPI (Python 3.12), SQLite (through Mongoose models) |
| External | SkidRow WordPress API, CS.RIN.RU forum, SteamDB, Steam store, SteamSpy, IGDB/Twitch, RAWG |
| Infrastructure | Docker (single NAS image), GitHub Actions publishing to GHCR |

---

## 📊 API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /api/games/search` | Search games. Params: `search`, `site` (comma-separated, e.g. `?site=skidrow,csrin`). Falls back to all sites if a filtered search returns nothing |
| `GET /api/games/recent` | Recent uploads. Same `site` filter as search; `refresh=true` rescans |
| `GET /api/games/{appid}` | Game details by Steam app ID |
| `GET /api/sites` | Which sites are unavailable on this server (e.g. CS.RIN.RU without a login) |
| `GET /api/tracking` | List tracked games |
| `POST /api/tracking` | Track a game |
| `POST /api/tracking/custom` | Track a game by hand |
| `POST /api/updates/check` | Check all tracked games for updates |
| `POST /api/updates/check-single` | Check a single game |
| `GET /api/updates/recent` | Recent updates |
| `POST /api/library/scan` | Scan the NAS library |
| `GET /api/user/preferences` | UI preferences (layout, sort, etc.) |
| `PATCH /api/user/preferences` | Update UI preferences |
| `GET /api/rss/feed` | RSS update feed |
| `GET /api/steam` | Steam search and data proxy |
| `GET /api/steamdb` | SteamDB build data |
| `GET /api/scheduler` | Background scheduler status |
| `GET /api/health` | Health check |

---

## 📖 Documentation

See [docs/README.md](docs/README.md) for the older detailed guides (game tracking internals, sequel detection, IGDB, Steam API). Some of them describe the multi-user build and haven't been updated for the NAS edition yet.

---

## ❓ FAQ

**Do I need accounts?**
No. The NAS edition has no sign-in; everything is one shared library profile.

**How often does it check for updates?**
Every hour, automatically. You can also hit **Check Updates** on the Library page or send `/update` to the bot.

**Do I need a Steam API key?**
No. Steam matching uses the public store, SteamSpy and SteamDB.

**Do I need my own gameapi instance?**
No. The old gameapi service is built in.

---

## ☑️ To-Do

- [x] Search across all sites from the home page
- [x] Per-game detail pages (`/appid/{id}`)
- [x] SteamDB build monitoring
- [x] Sequel and DLC detection
- [x] Multi-site search filter with auto-fallback
- [x] CS.RIN.RU search and recent releases
- [x] Telegram bot via `getUpdates` long-poll (no webhook)
- [x] Merge GameAPI into AIOGames
- [x] Python backend for scraping
- [x] Single-container NAS edition
- [x] Polished glass UI redesign
- [x] Ratings and IGDB pages for non-Steam games
- [ ] Bring more sources back on the Python backend
- [ ] Email notifications
- [ ] Custom themes

---

## 🔗 Related Projects

- **[Pixeldrain Limit Bypass](https://pdbypass.iforgor.cc)** — Cloudflare Workers proxy to bypass Pixeldrain limits
- **[Game Search](https://github.com/darkmaster420/gamesearch)** — The original prototype that evolved into AIOgames

---

## 🤝 Contributing

1. Fork the repo
2. Create a feature branch
3. Test with both Steam-verified and non-verified games
4. Open a Pull Request

---

## 📄 License

MIT

---

*AIOgames NAS edition — Built for the gaming community*
