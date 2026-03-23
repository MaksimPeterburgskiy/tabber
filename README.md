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
pnpm dev:worktree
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

The WXT runner is configured not to auto-open a browser during development. Start `pnpm dev:extension`, then load the unpacked extension from `apps/extension/.output/chrome-mv3` or `apps/extension/.output/chrome-mv3-dev` in the browser profile you want to test.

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
- `Start Dev`
- `Typecheck`

### VS Code tasks

The committed `.vscode/tasks.json` exposes the same workflow through tasks:

- `Worktree: Init`
- `Worktree: Env`
- `Worktree: Doctor`
- `Dev: Server`
- `Dev: Extension`
- `Dev: Both`
- `Typecheck`

## License

MIT
