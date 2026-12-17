# MotionBase: agent instructions

Shared by every coding agent working in this repo: Codex reads this file and Claude Code reads it through `CLAUDE.md`. Product overview, features and deployment are in `README.md`. Keep this file short and current.

## Layout

- `backend/`: Node 22 (ESM) + Express + SQLite (`better-sqlite3`). The entry point is `src/index.js` and the app is `src/app.js`. HTTP handlers live in `src/routes/` (the agent API is split by resource in `routes/agent/`), logic in `src/services/` (grouped in `catalog/`, `import/` and `export/`), the agent API in `src/agent/`, and the schema and migrations in `src/db/`.
- `frontend/`: React 19 + Vite + Tailwind v4 + shadcn/ui (Base UI, not Radix). Plain JavaScript, no TypeScript, and `@` = `frontend/src`. Read `frontend/DESIGN_NOTES.md` before UI work.
- `mcp/`: the MCP server (stdio, also mounted by the backend at `/mcp`).
- `worker/`: the Python catalog worker and telemetry (stdlib, Python 3.10+).
- `docs/`: feature docs and `openapi.json`.
- `.agents/skills/`: the repo's skills (`motionbase-catalog`).

## Commands

Run each from the repo root, in a subshell or with the right working directory:

```bash
(cd mcp && npm ci && npm test)                  # MCP tests; run npm ci here before backend tests (backend loads ../mcp)
(cd backend && npm ci && npm test)              # backend tests (node:test, ~30 s; some need ffmpeg)
python3 -B -m unittest discover -s worker      # catalog worker tests
(cd frontend && npm ci && npm run build)        # frontend build
(cd frontend && npx playwright install chromium && npm run test:e2e)  # browser tests; build first
(cd backend && npm run openapi)                 # regenerate docs/openapi.json after API changes
(cd backend && npm run dev)                     # API on :3001 (needs backend/.env: copy .env.example)
(cd frontend && npm run dev)                    # UI on :5173, proxies to :3001
```

CI (`.github/workflows/docker-publish.yml`) runs the MCP, worker, backend and e2e tests on every PR, and publishes `ghcr.io/tcart38/motionbase:latest` on every push to `main`. **A merge to `main` ships.**

## Rules

- **Work on a branch and open a PR.** Never push to `main`. Use a `claude/` or `codex/` prefix depending on which agent does the work. Keep one topic per PR.
- **Tests:** add or update tests in `backend/test/*.test.js` (or `mcp/test`, `worker/test_*.py`) for every behaviour change. Run the suites you touched before saying the work is done, and report failures honestly.
- **Database changes** go in a new numbered file in `backend/src/db/migrations/` (next after the highest existing number), registered in `migrations.js`. Migrations must be additive and safe on existing data, because startup runs them against users' real libraries. Never edit a migration that has shipped.
- **API changes:** keep the agent API, the MCP tools (`mcp/server.js`) and the docs (`docs/AGENT_API.md`, `docs/MCP.md`) in step, and regenerate `docs/openapi.json`.
- **Cataloging:** when the user asks to analyze videos or do a run, that request is the approval. Start it with `motionbase_catalog_start`; never send them to approve it in the UI.
- **Changelog:** add a line under `## [Unreleased]` in `CHANGELOG.md` for any user-visible change (Keep a Changelog, semver, pre-1.0).
- **UI:** use the existing shadcn components in `frontend/src/components/ui` and Remix icons. Keep it keyboard-accessible and working in light and dark themes and at phone widths. Use the `impeccable` skill for design critique and polish.
- **Keep changes small:** prefer the simplest change that fully solves the task, with no unrequested abstractions or dependencies (Ponytail's rule). Never cut validation, error handling or security to get there.
- **Never commit** `.env`, `cookies.txt`, databases, media, tokens or the contents of `DATA_DIR`. The repo is public.
- Commit messages are one imperative sentence describing the outcome (see `git log`). PR titles follow the same style.
