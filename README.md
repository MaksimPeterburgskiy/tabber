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

### Monorepo orchestration (Turbo)

This repo uses **Turborepo** to orchestrate `dev`, `build`, and `typecheck` across workspaces with a local cache in `.turbo/` (remote caching is not configured).

### Run everything in dev mode

```bash
pnpm dev
```

### Run a single task with Turbo filters

```bash
pnpm turbo dev --filter @tabber/extension
pnpm turbo dev --filter @tabber/server
pnpm turbo run build --filter @tabber/extension
pnpm turbo run typecheck --filter @tabber/server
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

## License

MIT
