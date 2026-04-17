# Tabber

workspace and tab sync browser extension.

## Project Structure

```
tabber/
├── apps/
│   ├── extension/           # Browser extension (Chrome + Firefox)
│   └── server/              # Sync server (HTTP + WebSocket)
├── packages/
│   └── shared/              # Shared types, protocol, and helpers
├── package.json             # Root workspace scripts
├── pnpm-workspace.yaml      # Workspace definition
└── tsconfig.base.json       # Shared TS config
```

## Prerequisites

- Node.js 22 LTS (or 20+)
- pnpm (installed globally via `npm install -g pnpm`)

## Development

### Install dependencies

```bash
pnpm install
```

### Initialize a worktree

Run this in every fresh checkout or Git worktree:

```bash
pnpm worktree:init
```

This creates a local `.worktree.env` file at the repo root with worktree-specific values for:

- `TABBER_WORKTREE_NAME`
- `TABBER_WORKTREE_SLOT`
- `PORT`
- `WXT_DEV_PORT`
- `WXT_DEV_ORIGIN`
- `TABBER_SYNC_TOKEN`
- `TABBER_SERVER_URL`
- `VITE_TABBER_DEFAULT_SELF_HOST_MODE`
- `VITE_TABBER_DEFAULT_SELF_HOST_SERVER_URL`
- `VITE_TABBER_DEFAULT_SELF_HOST_AUTH_TOKEN`

`slot 0` keeps the default `3000/3001` pair for the primary checkout. Linked worktrees derive a stable non-zero slot and get their own `PORT` and `WXT_DEV_PORT`, which avoids collisions when multiple worktrees are running at once.

### Monorepo orchestration (Turbo)

This repo uses **Turborepo** to orchestrate `dev`, `build`, and `typecheck` across workspaces with a local cache in `.turbo/` (remote caching is not configured).

### Run worktree-safe dev commands

```bash
pnpm dev:worktree
```

Use these worktree-aware entrypoints instead of raw `pnpm dev` when you want each checkout to keep its own ports and token:

```bash
pnpm dev:server
pnpm dev:extension
pnpm dev:pair
pnpm dev:pair:pw
pnpm dev:worktree
pnpm dev:worktree:pw
pnpm worktree:env
pnpm worktree:doctor
```

### Load extension in Chrome

1. Open `chrome://extensions`
2. Enable Developer mode
3. Click "Load unpacked"
4. Select `apps/extension/.output/chrome-mv3`

### Build

```bash
pnpm build
```

### Typecheck

```bash
pnpm typecheck
```

## Server Configuration

Create `apps/server/.env`:

```
HOST=0.0.0.0
PORT=3000
TABBER_SYNC_TOKEN=change-me-to-a-long-random-string
```

When you use the worktree scripts, values from `.worktree.env` are injected into the process and override the default port/token values for that worktree. You can inspect them with:

```bash
pnpm worktree:env
pnpm worktree:doctor
```

## Worktree Workflow

### Two worktrees side by side

Example:

```bash
# Primary checkout
cd /path/to/tabber
pnpm worktree:init
pnpm dev:worktree

# Second linked worktree
git worktree add ../tabber-feature feature/my-branch
cd ../tabber-feature
pnpm install
pnpm worktree:init
pnpm dev:worktree
```

The second worktree gets its own derived port pair, so both server and WXT dev processes can run at the same time without clashing on `localhost`.

When Google Chrome is installed, `pnpm dev:extension` will auto-launch a Chrome profile with the extension loaded through WXT. The profile data is kept under `apps/extension/.wxt/chrome-data` so repeated runs stay isolated to the current worktree. If you prefer manual loading instead, you can still use the unpacked output in `apps/extension/.output/chrome-mv3-dev`.

For sync testing on one machine, use:

```bash
pnpm dev:pair
```

That starts two paired WXT browser sessions from the same checkout and opens two isolated Chrome profiles, each with the extension loaded from the current worktree. Each session uses its own Chrome profile dir and its own WXT output dir, which keeps refreshes from clobbering the other profile’s dev build. Pair mode resets those two Chrome profile dirs at startup so you get a clean two-browser sync test instead of accumulated unpacked extensions from older runs. The pair launcher does not force `http://localhost:3001/dashboard.html`, so each profile starts as a clean browser window with the extension available and you can drive the workflow from the extension itself. This is the easiest way to simulate two separate devices or browser profiles locally.

Fresh dev profiles also default to self-host mode using the current worktree server URL and generated token from `.worktree.env`, so `pnpm dev:pair` comes up ready to talk to the local sync server. Hosted sync is not wired up yet, so non-self-host mode will not sync across browsers.

If you want an automation-friendly browser owner instead of WXT opening Chrome itself, use:

```bash
pnpm dev:pair:pw
pnpm dev:worktree:pw
```

These commands still run the normal WXT dev build, but they disable WXT's browser startup and launch Playwright-owned persistent Chromium profiles with the unpacked MV3 extension loaded from the current worktree output. That gives local automation a higher-fidelity control surface than CDP-reattaching to a browser WXT already opened, while keeping isolated profile dirs and worktree-safe ports/token injection. The commands print each profile's dashboard URL once the MV3 service worker comes up.

If you need to confirm the token and URL being used, run:

```bash
pnpm worktree:doctor
```

### Codex app local environments

This repo includes a project-local Codex configuration in `.codex/environments/environment.toml`, based on OpenAI Codex app Local Environments. New Codex-created worktrees can use it to:

- install dependencies
- initialize `.worktree.env`
- show the current worktree URLs and token

The same setup also exposes project actions for:

- `Init Worktree`
- `Show Worktree Env`
- `Doctor`
- `Start Server`
- `Start Extension`
- `Start Sync Pair`
- `Start Sync Pair (Playwright)`
- `Start Dev`
- `Start Dev (Playwright)`
- `Typecheck`

### VS Code tasks

The committed `.vscode/tasks.json` exposes the same workflow through tasks:

- `Worktree: Init`
- `Worktree: Env`
- `Worktree: Doctor`
- `Dev: Server`
- `Dev: Extension`
- `Dev: Pair`
- `Dev: Pair (Playwright)`
- `Dev: Both`
- `Dev: Both (Playwright)`
- `Typecheck`

The committed `.vscode/launch.json` also includes Playwright-backed launch entries for the pair and server+pair flows.

### Ralph-style Codex review/fix loop

If you want a fresh-context review/fix loop on the current branch, use:

```bash
pnpm codex:review-fix
```

This script creates or reuses a draft PR for the current branch, reviews the current PR changeset against `origin/main`, re-validates the findings in a second fresh Codex CLI pass, posts inline GitHub PR review comments for the confirmed bugs, fixes those findings in another fresh Codex CLI pass, runs `pnpm typecheck` plus `pnpm test:sync-baselines`, creates one new commit per successful iteration, and stops only when review returns no actionable bugs. Runtime state is stored in `.ralph-loop/` and ignored by git.

## License

MIT
