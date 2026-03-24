# AGENTS.md

## Project overview

Tabber is a local-first browser extension for workspace and tab sync. The extension (IndexedDB) is the source of truth; the server is an optional sync relay.

## Setup commands

- Install deps: `pnpm install`
- Initialize a fresh checkout/worktree: `pnpm worktree:init`
- Start all dev for the current worktree: `pnpm dev:worktree`
- Start all dev with a Playwright-owned browser: `pnpm dev:worktree:pw`
- Start a two-profile Chrome sync demo: `pnpm dev:pair`
- Start a two-profile Playwright-owned sync demo: `pnpm dev:pair:pw`
- Show current worktree env: `pnpm worktree:env`
- Validate current worktree setup: `pnpm worktree:doctor`
- Extension only: `pnpm turbo dev --filter @tabber/extension`
- Server only: `pnpm turbo dev --filter @tabber/server`
- Build: `pnpm build`
- Typecheck: `pnpm typecheck`

## Worktree-first workflow

- This repo is optimized for multiple concurrent local Git worktrees.
- In a fresh worktree, always run `pnpm worktree:init` before starting app processes.
- Prefer `pnpm dev:server`, `pnpm dev:extension`, `pnpm dev:pair`, `pnpm dev:pair:pw`, `pnpm dev:worktree`, or `pnpm dev:worktree:pw` over raw `pnpm dev` so each checkout keeps its own ports and sync token.
- Use `pnpm worktree:env` or `pnpm worktree:doctor` to discover the current server URL, extension origin, and generated token for that worktree.
- Use `pnpm dev:pair` when you need two isolated Chrome profiles for local sync testing from one checkout. It launches two paired WXT browser sessions with separate Chrome profile dirs, does not force-open the localhost dashboard URL, and fresh pair profiles default to self-host mode using the current worktree server URL and generated token.
- Use `pnpm dev:pair:pw` or `pnpm dev:worktree:pw` when agent-driven or scripted browser automation matters more than matching the stock WXT browser startup. These flows keep WXT on the dev-build side, disable its browser auto-launch, and then open Playwright-owned persistent Chromium profiles with the unpacked extension loaded from the current worktree output.
- If Codex app local-environment actions are available, use the repo’s `.codex` actions instead of retyping equivalent commands.

## Turborepo

- Root `dev/build/typecheck` are orchestrated via Turborepo (`turbo.json`) with local caching in `.turbo/` (remote caching not configured).
- Run a subset with filters:
  - `pnpm dev:extension`
  - `pnpm dev:pair`
  - `pnpm dev:pair:pw`
  - `pnpm dev:server`
  - `pnpm dev:worktree:pw`
  - `pnpm turbo run build --filter @tabber/extension`
  - `pnpm turbo run typecheck --filter @tabber/server`

## Code style

- TypeScript strict mode
- ES modules (`"type": "module"`)
- Prefer interfaces for objects, types for unions
- All IDs are UUIDs (strings)

## Monorepo structure

- `apps/extension` - WXT browser extension (React)
- `apps/server` - Fastify + WebSocket sync server
- `packages/shared` - Shared types and sync protocol

## Extension conventions

- Use `browser.*` API (WXT cross-browser polyfill)
- Entrypoints in `src/entrypoints/` with WXT naming
- Dashboard is the primary UI (pinned tab)

## Server conventions

- Routes as async Fastify plugins in `src/routes/`
- Auth via `Authorization: Bearer <token>` header
- WebSocket auth via `?token=` query param

## Testing instructions

- Run `pnpm typecheck` before committing
- Run `pnpm worktree:init` in a fresh worktree before manual testing
- Use `pnpm worktree:doctor` to confirm the local sync server URL and token before debugging pair-mode sync issues
- Load extension from `apps/extension/.output/chrome-mv3`
- Server runs at `localhost:3000` by default

## Adding new code

- New shared types: add to `packages/shared/src/types/`
- New API endpoints: add to `apps/server/src/routes/`, register in `index.ts`
- New extension pages: add to `apps/extension/src/entrypoints/`
