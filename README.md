# Tabber

Tabber is a local-first browser extension for workspace and tab sync. The
extension keeps the local IndexedDB state as the source of truth; the optional
server acts as a sync relay for self-hosted development and testing.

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

`slot 0` keeps the default `3000/3001` pair for the primary checkout. Linked worktrees derive a stable non-zero slot and get their own `PORT` and `WXT_DEV_PORT`, which avoids collisions when multiple worktrees are running at once. Each worktree gets a random sync token that is preserved in its ignored `.worktree.env` file across restarts.

The worktree launchers inline this disposable token into local WXT development bundles so fresh profiles can connect without setup. Keep those development outputs local; do not reuse their token for a shared server or release build.

### Monorepo orchestration (Turbo)

This repo uses **Turborepo** to orchestrate `dev`, `build`, and `typecheck` across workspaces with a local cache in `.turbo/`.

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

Copy `apps/server/.env.example` to `apps/server/.env` if you want to run the
server directly without the worktree scripts:

```
HOST=127.0.0.1
PORT=3000
TABBER_SYNC_TOKEN=change-me-to-a-long-random-string
```

When you use the worktree scripts, values from `.worktree.env` are injected into the process and override the default port/token values for that worktree. You can inspect them with:

```bash
pnpm worktree:env
pnpm worktree:doctor
```

The server binds to loopback by default. If another machine must connect to a self-hosted development server, set `HOST=0.0.0.0` explicitly and use a strong token.

## License

MIT. See [LICENSE](./LICENSE).
