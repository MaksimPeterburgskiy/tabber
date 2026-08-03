# Contributing to Tabber

Thanks for helping improve Tabber. The project is still an early preview, so small, well-tested changes are especially useful.

## Before you start

- Search existing issues and pull requests before opening a duplicate.
- Open an issue before a large feature, protocol change, data migration, or UI redesign so the direction can be discussed first.
- Keep pull requests focused. Unrelated cleanup is easier to review as a separate change.
- Never include real browsing data, sync tokens, or copied browser profiles in an issue or commit.

## Set up the repository

Requirements:

- Node.js 20 or newer (Node.js 22 LTS is recommended)
- Corepack
- Chromium for the current end-to-end suite

```bash
git clone https://github.com/MaksimPeterburgskiy/tabber.git
cd tabber
corepack enable
pnpm install
pnpm worktree:init
pnpm worktree:doctor
```

`pnpm worktree:init` creates an ignored `.worktree.env` with ports, a local sync token, and extension defaults unique to that checkout. Run it once in every fresh checkout or linked Git worktree.

## Run Tabber locally

```bash
pnpm dev:worktree
```

Use a Playwright-owned browser when you want reliable local automation:

```bash
pnpm dev:worktree:pw
```

For sync work, run two isolated profiles:

```bash
pnpm dev:pair:pw
```

Other useful commands:

| Command | Purpose |
| --- | --- |
| `pnpm dev:server` | Run the worktree's sync server |
| `pnpm dev:extension` | Run the extension only |
| `pnpm worktree:env` | Print the generated ports, URL, and token source |
| `pnpm worktree:doctor` | Validate the worktree runtime |
| `pnpm --filter @tabber/extension build:firefox` | Build the Firefox target |

## Project conventions

- TypeScript runs in strict mode and packages use ES modules.
- Prefer interfaces for object shapes and types for unions.
- Use `browser.*` through WXT's cross-browser polyfill.
- All entity IDs are UUID strings.
- Add shared entities and protocol types under `packages/shared/src/types/`.
- Add server routes under `apps/server/src/routes/` and register them in `apps/server/src/index.ts`.
- Add extension pages under `apps/extension/src/entrypoints/`.
- Keep IndexedDB and Yjs migrations backward-compatible. Call out data-format changes in the pull request.

## Verify a change

Run the checks that match your change, and run the full local baseline before requesting review when practical:

```bash
pnpm typecheck
pnpm build
pnpm test:unit
pnpm test:e2e
```

Changes to sync, reconciliation, persistence, browser event handling, or bootstrap behavior should also pass:

```bash
pnpm test:sync-baselines
```

The end-to-end suite downloads and launches a Playwright-managed Chromium build. Install it once if needed:

```bash
pnpm exec playwright install chromium
```

## Pull requests

A useful pull request explains:

- the user-visible problem;
- the approach and any tradeoffs;
- how it was tested; and
- whether it changes stored data, permissions, the sync protocol, or server deployment.

Include a screenshot or short recording for visible UI changes. Keep generated browser profiles, `.worktree.env`, server data, traces, and test artifacts out of Git.
