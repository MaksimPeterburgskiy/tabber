# Contributing

Thanks for taking a look at Tabber.

## Local Setup

```bash
pnpm install
pnpm worktree:init
pnpm worktree:doctor
```

Use the worktree-aware scripts for development:

```bash
pnpm dev:server
pnpm dev:extension
pnpm dev:pair
pnpm dev:pair:pw
pnpm dev:worktree
pnpm dev:worktree:pw
```

## Before Opening a Pull Request

Run:

```bash
pnpm typecheck
```

For sync or browser-extension changes, also run the relevant local pair flow
and describe what you tested.

## Security

Do not commit real tokens, browser profile data, local database contents, or
machine-specific environment files. Use the example env files as placeholders
and let `pnpm worktree:init` generate local values.
