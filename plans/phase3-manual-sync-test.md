# Phase 3 manual sync test (2 profiles)

This is a quick, manual workflow to validate **basic Yjs sync** between two browser profiles.

## 1) Start the server

From the repo root:

```bash
TABBER_SYNC_TOKEN=dev-token pnpm turbo dev --filter @tabber/server
```

Server defaults to `http://localhost:3000`.

## 2) Run the extension dev build

```bash
pnpm turbo dev --filter @tabber/extension
```

Load unpacked extension from `apps/extension/.output/chrome-mv3` in **two** separate Chromium profiles.

## 3) Configure sync in both profiles

In Tabber → Settings:

- Enable **Self-host mode**
- Server URL: `http://localhost:3000`
- Sync token: `dev-token`
- Click **Save**

## 4) Verify sync

In Profile A:

- Create a workspace and a tab group
- Save current window into that workspace

In Profile B (within a few seconds):

- The workspace + group list should appear
- Opening the workspace/group should open the same tabs

## 5) Quick reconnect test

In Profile B:

- Disable Self-host mode, Save (disconnect)
- Re-enable Self-host mode, Save (reconnect)

Expected: workspace/group state reappears and updates converge.

