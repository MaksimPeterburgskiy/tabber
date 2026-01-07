# AGENTS.md

## Instructions

Always search for the most up-to-date documentation and resources instead of relying solely on your own knowledge using context7 or alternatively web search.

## Project overview

Tabber is a local-first browser extension for workspace and tab sync. The extension (IndexedDB) is the source of truth; the server is an optional sync relay.

## Setup commands

- Install deps: `pnpm install`
- Start all dev: `pnpm dev`
- Extension only: `pnpm turbo dev --filter @tabber/extension`
- Server only: `pnpm turbo dev --filter @tabber/server`
- Build: `pnpm build`
- Typecheck: `pnpm typecheck`

## Turborepo

- Root `dev/build/typecheck` are orchestrated via Turborepo (`turbo.json`) with local caching in `.turbo/` (remote caching not configured).
- Run a subset with filters:
  - `pnpm turbo dev --filter @tabber/extension`
  - `pnpm turbo dev --filter @tabber/server`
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
- Load extension from `apps/extension/.output/chrome-mv3`
- Server runs at `localhost:3000` by default

## Adding new code

- New shared types: add to `packages/shared/src/types/`
- New API endpoints: add to `apps/server/src/routes/`, register in `index.ts`
- New extension pages: add to `apps/extension/src/entrypoints/`
