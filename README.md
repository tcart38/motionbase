<div align="center">

<img src="frontend/public/icon.png" width="72" alt="">

# MotionBase

**A self-hosted library for motion and graphic design inspiration.**

Point it at a folder of clips. Browse, tag, search and study them in one place.

[Install](#install) · [AI tagging](#ai-tagging) · [Settings](#settings) · [Docs](#docs) · [Changelog](CHANGELOG.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/library-dark.webp">
  <img src="docs/images/library-light.webp" alt="The MotionBase library: a grid of animated clips with names, tags and filters">
</picture>

## What it does

- **Finds your clips.** Watches a folder and adds new videos and images, with thumbnails and details.
- **Brings in new ones.** Upload files, or paste a link from sites such as LinkedIn, YouTube or Vimeo.
- **Keeps them organized.** Tags, folders, favorites, notes and groups. Folders exist only in MotionBase, so your files stay where they are.
- **Finds them again.** Search names, notes, descriptions and what is said, or filter by any tag.
- **Helps you study them.** Step frame by frame, loop a section, change speed and save the best parts as Moments.
- **Tags them for you, if you want.** Use an AI subscription, an API key or your own AI server. Off until you set it up.
- **Works for a team.** Optional accounts show who uploaded and changed what.

<table>
  <tr>
    <td width="50%"><img src="docs/images/player.webp" alt="The player: a clip with Moments under the seek bar and its tags beside it"></td>
    <td width="50%"><img src="docs/images/review.webp" alt="The Review page: a list of clips with tags suggested by AI and an Accept button"></td>
  </tr>
  <tr>
    <td><b>Player.</b> Scrub, loop and save Moments, with tags, transcript and notes beside the clip.</td>
    <td><b>Review.</b> Check what AI suggested, then accept it with one key.</td>
  </tr>
</table>

<sub>The clips and brands in these pictures were made up for the demo.</sub>

## Install

| | Best for |
| --- | --- |
| [Docker Compose](#docker-compose) | Most people |
| [Docker, without Compose](#docker-without-compose) | One command |
| [Unraid](#unraid) | Unraid's Docker tab |
| [Without Docker](#without-docker) | Running it straight on your computer |

The ready-made images are for Intel and AMD (x86-64) computers. On anything else, [build from source](#build-the-image-yourself).

> [!IMPORTANT]
> Login is off at first, so anyone who can reach the address has full access. Keep MotionBase on a network you trust, or [turn on accounts](docs/ACCOUNTS.md) and put it behind HTTPS.

### Docker Compose

1. Save this as `docker-compose.yml`, and change `/path/to/your/videos`:

   ```yaml
   services:
     motionbase:
       image: ghcr.io/tcart38/motionbase:latest
       ports:
         - "3001:3001"
       volumes:
         - /path/to/your/videos:/media
         - motionbase-data:/data
       restart: unless-stopped

     # Optional: AI tagging with a Codex, Claude or Gemini subscription. See "AI tagging" below.
     worker:
       image: ghcr.io/tcart38/motionbase-worker:latest
       profiles: [worker]
       environment:
         MOTIONBASE_URL: http://motionbase:3001
         MOTIONBASE_TOKEN: ${MOTIONBASE_TOKEN:-}
       volumes:
         - motionbase-worker:/config
       restart: unless-stopped

   volumes:
     motionbase-data:
     motionbase-worker:
   ```

2. Start it:

   ```bash
   docker compose up -d
   ```

3. Open <http://localhost:3001>. Your clips appear as they are scanned.

**Update:** `docker compose pull && docker compose up -d`

### Docker, without Compose

Change `/path/to/your/videos`, then run:

```bash
docker run -d --name motionbase --restart unless-stopped \
  -p 3001:3001 \
  -v /path/to/your/videos:/media \
  -v motionbase-data:/data \
  ghcr.io/tcart38/motionbase:latest
```

Open <http://localhost:3001>.

**Update:** run `docker pull ghcr.io/tcart38/motionbase:latest` and `docker rm -f motionbase`, then the command above again. Your library is kept in the `motionbase-data` volume.

### Unraid

In the **Docker** tab, choose **Add Container** and fill in:

| Field | Value |
| --- | --- |
| Repository | `ghcr.io/tcart38/motionbase:latest` |
| Network Type | `Bridge` |
| Port | Host port of your choice, such as `3006` → container port `3001` |
| Path | Your clips, such as `/mnt/user/swipe` → `/media` |
| Path | `/mnt/user/appdata/motionbase` → `/data` |
| Icon URL (Advanced View) | `https://raw.githubusercontent.com/tcart38/motionbase/main/frontend/public/icon.png` |

Apply, then open `http://<your-unraid-ip>:3006`.

**Update:** click the MotionBase icon and choose **Force Update**.

### Without Docker

You need [Node.js 22](https://nodejs.org), [ffmpeg](https://ffmpeg.org) and Git. To add videos from links, also install [yt-dlp](https://github.com/yt-dlp/yt-dlp).

1. Download and build (macOS, Linux, or WSL on Windows):

   ```bash
   git clone https://github.com/tcart38/motionbase.git
   cd motionbase
   (cd mcp && npm ci --omit=dev)
   (cd backend && npm ci --omit=dev)
   (cd frontend && npm ci && npm run build)
   rm -rf backend/public && cp -r frontend/dist backend/public
   ```

2. Create a file named `backend/.env`, with your own folders:

   ```ini
   NODE_ENV=production
   PORT=3001
   MEDIA_DIR=/path/to/your/videos
   DATA_DIR=/path/to/motionbase-data
   ```

3. Start it, then open <http://localhost:3001>:

   ```bash
   cd backend && npm start
   ```

It runs until you close the terminal. **Update:** run `git pull`, repeat the build commands from step 1, and start it again.

Transcripts are included in the Docker image. Without Docker they need [a local speech-to-text tool](docs/MCP.md).

## AI tagging

AI can add tags, a description, Moments and a clear file name. Nothing is sent anywhere until you choose a way under **Settings → AI**:

| You have | What to do |
| --- | --- |
| An API key for Gemini, OpenAI or Claude | Choose **API key or your own AI server** and paste the key. |
| Your own AI server, such as Ollama or LM Studio | Same choice, with your server's address. Videos stay on your network. |
| A Codex, Claude or Gemini subscription | Add the worker, a small second container. Steps below. |

**Add the worker** (with the Compose file above):

1. In **Settings → AI → Connected apps**, create a **Tagging only (worker)** token.
2. Put it in a file named `.env` next to `docker-compose.yml`: `MOTIONBASE_TOKEN=mb_...`
3. Run `docker compose --profile worker up -d`
4. In **Settings → AI**, choose **Worker container** and sign in to Codex or Claude.

Then use **Tag with AI** on any video, or turn on **Tag new videos automatically**. Everything can be undone from **Review**. For Unraid, Gemini and other options, see [Tagging videos](docs/CATALOG_WORKER.md).

## Settings

Most things are set inside the app. These environment variables are all optional.

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `3001` | Port the app listens on. |
| `MEDIA_DIR` | `/media` | Folder with your clips. |
| `DATA_DIR` | `/data` | Folder for the database and thumbnails. Keep it on permanent storage. |
| `SCAN_INTERVAL` | `30` | Minutes between scans on a new install. After that, change it in the app. `0` turns scans off. |
| `PUBLIC_URL` | | Address people use to reach MotionBase, such as `https://motionbase.example.com`. |
| `TRUST_PROXY` | `0` | Number of reverse proxies in front of MotionBase. See [proxy setup](docs/ACCOUNTS.md#security-notes). |

<details>
<summary>More variables</summary>

| Variable | Default | What it does |
| --- | --- | --- |
| `MAX_UPLOAD_BYTES` | `2147483648` | Largest single upload, in bytes (2 GB). |
| `IMPORT_DIR` | `/import` | Folder that connected AI apps may import from. Add more with `IMPORT_ALLOWED_DIRS`, separated by commas. |
| `EXPORT_DIR` | `DATA_DIR/exports` | Where exports made on the server go. Must not be inside `MEDIA_DIR`. |
| `ALLOW_PRIVATE_IMPORTS` | | `1` lets link imports reach addresses on your own network. Off for safety. |
| `AGENT_API_TOKEN` | | A fixed token for the [agent API](docs/AGENT_API.md), besides those made in the app. |
| `FRAME_CONCURRENCY` | `2` | How many frame extractions run at once. |
| `CATALOG_AUTO_DRAFT_MIN` | `0` | For connected agents: prepare a paused tagging run once this many videos are waiting. |

</details>

### Your files and backups

- **Back up the data folder** (`/data`). It holds your tags, notes, folders and thumbnails. The database is copied automatically before an upgrade changes it.
- **MotionBase changes your media folder only when you use a feature that does:** uploading, importing, renaming, AI file names, or deleting forever from the Trash. Add `:ro` after `/media` to make it read-only.
- **Export everything** under **Settings → Data**: your videos, plus a file that can restore tags and notes. See [Export](docs/EXPORT.md).
- **Sites that need a login:** paste a `cookies.txt` under **Settings → General**. Treat it like a password.

## Docs

| | |
| --- | --- |
| [Tagging videos](docs/CATALOG_WORKER.md) | AI choices, the worker container and its options |
| [Accounts](docs/ACCOUNTS.md) | Login, roles, sign-up, HTTPS and lost passwords |
| [Moments](docs/MOMENTS.md) | Saving and searching parts of a video |
| [Export](docs/EXPORT.md) | Backups, moving and restoring |
| [Connect an AI app](docs/MCP.md) | Use MotionBase from Claude, Cursor, VS Code and others (MCP) |
| [Agent API](docs/AGENT_API.md) | For scripts and agents, with an [OpenAPI file](docs/openapi.json) |

Press `?` in the app to see every keyboard shortcut, or `Ctrl/Cmd+K` to jump anywhere.

## Development

Built with Node.js, Express and SQLite, and React, Vite, Tailwind CSS and shadcn/ui.

```bash
(cd mcp && npm ci)
(cd backend && npm ci && cp .env.example .env)   # then set MEDIA_DIR and DATA_DIR in backend/.env
(cd frontend && npm ci)

(cd backend && npm run dev)    # API on http://localhost:3001
(cd frontend && npm run dev)   # app on http://localhost:5173, in a second terminal
```

Tests, layout and rules for changes are in [AGENTS.md](AGENTS.md). Every merge to `main` publishes new images.

### Build the image yourself

```bash
git clone https://github.com/tcart38/motionbase.git
cd motionbase
docker compose up -d --build
```

This uses the `docker-compose.yml` in the repo, which reads clips from `./test-media`. Change that line to your own folder.
