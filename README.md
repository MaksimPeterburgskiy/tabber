<p align="center">
  <img src="./docs/assets/tabber-mark.svg" width="104" alt="Tabber logo" />
</p>

<h1 align="center">Tabber</h1>

<p align="center">
  <strong>Browser windows that remember where you left off.</strong>
  <br />
  Save tabs as live workspaces, restore them later, and optionally sync through a server you control.
</p>

<p align="center">
  <a href="https://github.com/MaksimPeterburgskiy/tabber/actions/workflows/ci.yml"><img src="https://github.com/MaksimPeterburgskiy/tabber/actions/workflows/ci.yml/badge.svg" alt="CI status" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb" alt="MIT license" /></a>
  <img src="https://img.shields.io/badge/status-early%20preview-f59e0b" alt="Early preview" />
  <img src="https://img.shields.io/badge/data-local--first-22c55e" alt="Local-first" />
</p>

<p align="center">
  <a href="#what-tabber-does">Features</a> ·
  <a href="#try-it-from-source">Try it</a> ·
  <a href="#self-hosted-sync">Self-host</a> ·
  <a href="#how-it-works">Architecture</a>
</p>

![Tabber dashboard showing a workspace, saved tab group, restore points, and visit history](./docs/assets/tabber-dashboard.png)

Tabber turns a browser window into a reusable workspace. Save a session once, keep the window linked, and the saved group follows along as tabs open, close, move, navigate, or become pinned. The extension keeps its own local data in IndexedDB; self-hosted sync is optional.

> [!NOTE]
> Tabber is an early source preview. There are no browser-store packages or hosted sync service yet, and automated browser coverage currently targets Chromium.

## What Tabber does

- **Workspaces and tab groups.** Organize projects, save the current window, reopen one group, or launch an entire workspace.
- **Live linked windows.** Link a saved group to a browser window and let Tabber reconcile changes as you work.
- **Restore points.** Create snapshots manually, on save, or at a configurable interval, then restore any snapshot into a new group.
- **Workspace history.** Search recently visited pages inside each workspace and choose how long history is retained.
- **Local-first storage.** Yjs documents and the dashboard's query model live in the extension's IndexedDB, so the core workflow does not depend on a server.
- **Optional self-hosted sync.** Sync workspaces between browser profiles through the included Fastify and WebSocket server.

### A typical workflow

1. Create a workspace for a project or area of your life.
2. Open the tabs you need and choose **Save Session**.
3. Leave **Link this window** enabled. Tabber now keeps that group aligned with the live window.
4. Open the group or the whole workspace later. If you need an older state, restore one of its snapshots.

Linking a group into a non-empty window replaces the window's current tabs after a confirmation prompt. Tabber leaves its own dashboard tab open.

## Try it from source

You need Node.js 20 or newer and Corepack. The repository pins pnpm `10.26.2`.

```bash
git clone https://github.com/MaksimPeterburgskiy/tabber.git
cd tabber
corepack enable
pnpm install
pnpm worktree:init
pnpm build
```

To load the Chromium build:

1. Open `chrome://extensions`.
2. Enable **Developer mode**.
3. Choose **Load unpacked**.
4. Select `apps/extension/.output/chrome-mv3`.

Install Playwright's matching Chromium build once, then start a local development session with the extension already loaded:

```bash
pnpm exec playwright install chromium
pnpm dev:worktree:pw
```

Tabber also has a Firefox build target:

```bash
pnpm --filter @tabber/extension build:firefox
```

Firefox builds are not part of the current end-to-end test matrix.

## Self-hosted sync

The extension works without a server. Run the included server when you want the same workspaces in multiple browser profiles.

```bash
cp apps/server/.env.example apps/server/.env
# Replace TABBER_SYNC_TOKEN with a long random value, then:
pnpm --filter @tabber/server dev
```

The default server listens on `http://localhost:3000`. In Tabber, open **Settings**, enable **Self-host mode**, enter the server URL and the same token, then use **Test connection** to check that the server is reachable. This check does not validate the token; authenticated bootstrap and sync requests use it when sync starts.

For remote use:

- put the server behind HTTPS so WebSocket traffic uses WSS;
- always set `TABBER_SYNC_TOKEN` (authentication is disabled when it is absent);
- back up the server's Yjs data directory; and
- treat the relay as sensitive infrastructure because synced tab titles, URLs, history, and workspace names are not end-to-end encrypted.

The server exposes a health check at `GET /healthz`, a state-vector bootstrap endpoint at `GET /bootstrap`, and live Yjs sync at `/sync/:docName`.

## How it works

```mermaid
flowchart LR
  subgraph A[Browser profile A]
    A1[Tab and window events] --> A2[Yjs workspace documents]
    A2 <--> A3[(IndexedDB)]
    A2 --> A4[Dexie materializer]
    A4 --> A5[Dashboard]
  end

  subgraph S[Optional self-hosted server]
    S1[HTTP bootstrap]
    S2[WebSocket relay]
    S3[(Yjs checkpoints and update logs)]
    S1 <--> S3
    S2 <--> S3
  end

  subgraph B[Browser profile B]
    B1[Yjs workspace documents] <--> B2[(IndexedDB)]
    B1 --> B3[Dashboard and linked windows]
  end

  A2 <--> S1
  A2 <--> S2
  S1 <--> B1
  S2 <--> B1
```

The extension is authoritative for its local state. Sync exchanges Yjs updates and the server persists relay state so another profile can bootstrap or reconnect; the dashboard continues to read and write locally.

### Repository layout

```text
tabber/
├── apps/
│   ├── extension/   # WXT, React, Dexie, Yjs
│   └── server/      # Fastify, WebSocket, Yjs persistence
├── packages/
│   └── shared/      # Shared entities, protocol helpers, diagnostics
├── tests/
│   ├── unit/        # Local state and reconciliation coverage
│   └── e2e/         # Two-profile sync baselines
└── scripts/         # Worktree-safe development runtime
```

The main stack is TypeScript, React 19, WXT, Tailwind CSS, Dexie, Yjs, Fastify, WebSocket, Vitest, and Playwright. Turborepo orchestrates workspace builds and type checks.

## Development

Initialize every fresh checkout or Git worktree before starting app processes:

```bash
pnpm install
pnpm worktree:init
pnpm worktree:doctor
pnpm dev:worktree
```

Useful checks:

```bash
pnpm typecheck
pnpm build
pnpm test:unit
pnpm test:e2e
pnpm test:sync-baselines
```

The Playwright-owned development and end-to-end commands require the one-time Chromium install shown in [Try it from source](#try-it-from-source).

Use `pnpm dev:pair:pw` to run two isolated Chromium profiles against the same worktree server. Each worktree receives its own stable ports and development token, which makes parallel checkouts safe to run.

## Permissions and data

Tabber requests `tabs`, `storage`, `unlimitedStorage`, `contextMenus`, `alarms`, and access to page URLs. Those permissions support session capture, linked-window reconciliation, local persistence, the dashboard shortcut, and background retries.

By default, workspace data, tab URLs, titles, favicons, snapshots, and workspace history stay inside the extension's local storage. When self-host mode is enabled, that data is represented in Yjs updates and sent to the server you configured. Tabber does not currently provide end-to-end encryption.

## Project status

The core local workflow, linked-window reconciliation, snapshots, history, self-hosted sync, and two-profile convergence tests are implemented. The next public-facing milestones are packaged releases, browser-store distribution, broader browser coverage, and production deployment documentation for the sync server.

Bug reports and focused pull requests are welcome.

## License

[MIT](./LICENSE) © Maksim Peterburgskiy
