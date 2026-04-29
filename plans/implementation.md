# Final Plan: Open‑Source Workspace + Tab Sync (Local‑First, Self‑Hostable)

## 0) Goal

Build a **local‑first browser extension** that organizes tabs into **Workspaces → Tab Groups (≈ windows) → Tabs**, keeps those groups **auto‑updating as you work**, and **syncs in near‑realtime across devices** through a **trusted self-hosted server** with local backups, history/versioning, and encrypted transport.

---

## 1) Product requirements (v1)

### Must‑have

- **Data model**
  - Workspaces contain **1..N Tab Groups**
  - Tab Groups contain **ordered Tabs**
  - A Tab Group effectively represents a **browser window** (not Chrome’s built‑in “tab groups” feature).
- **Save flow (Partizion/Tablerone‑like)**
  - Every browser window is tracked as a **Session**.
  - A **pinned extension tab** in each window acts as the “control surface”; user can **Save this Session → Workspace** (creating/updating a Tab Group).
- **Open flow**
  - Opening a Workspace opens **all Tab Groups** as windows (optionally “lazy/open discarded”).
  - Opening only selected Tab Groups is supported.
- **Auto‑updating**
  - When a window is “linked” to a Tab Group, tab changes (open/close/navigate/move/pin) update that Tab Group automatically.
- **History (browser‑style, per workspace)**
  - Record visited pages (URL/title) per workspace (only from linked windows).
  - Synced across devices with configurable retention (**default: 30 days**).
  - Restore/promotion uses **saved sessions + periodic group snapshots** (not a full “git log”).
- **Sync**
  - Cross‑device sync with offline queueing and convergence.
  - Local cache/backups so data survives restarts and server outages.
- **Search**
  - Search open tabs + saved tabs + history at **workspace / group / global** scopes.
- **Privacy / hosting**
  - **Self‑host** with **no account required**.
  - v1 treats the self-hosted sync server as trusted infrastructure.
  - Use TLS/HTTPS/WSS for encrypted communication whenever sync leaves localhost/LAN-safe development.

### Explicit non‑goals (v1)

- Multi-user shared workspaces (collaboration) beyond “same person, multiple devices”.
- Full text indexing of page content (only metadata like URL/title).
- Enterprise policy management.
- Hosted sync, accounts, billing, and zero-knowledge/client-side-encrypted server storage.

---

## 2) UX + behavior decisions (make these explicit early)

### 2.1 Terminology (reduce confusion)

- **Tab Group** (our product) = a *window snapshot/identity* (not the browser’s tabGroups API).
- **Session** = current, possibly unsaved, live window state.
- **Linked window** = a browser window currently mirroring a saved Tab Group.

### 2.2 Sync behavior (live propagation)

Remote changes should propagate **live** to linked windows. We are not planning a separate “pull/apply later” mode.

- **Mirror mode (default)**: linked windows converge automatically across devices (open/close/move/navigate/pin).
- The product should still make live sync feel safe via good reconciliation, loop prevention, batching, and restore points, rather than by introducing a manual apply step.

### 2.3 Pinned tab as “label + control”

- Each window gets a pinned `TabVault` tab whose **tab title** is a quick label + status (e.g., `Work ▸ Research · Linked · Online` or `Unlinked · Offline`).
- Clicking the pinned tab shows the **full-screen dashboard + search UI** (this pinned tab *is* the primary dashboard surface).
- Dashboard includes: `Linked/Unlinked`, `Sync Online/Offline`, and actions: “Save session → …”, “Link window → …”, “Unlink”, “Open Workspace/Group”, “Search”.

### 2.4 Side panel vs pinned tab

- **Pinned tab** is the primary dashboard + search surface (because it can be full-screen when focused, and still acts as an always-visible label when unfocused).
- **Side panel (Chromium)** is reserved for the **future notes feature** (so notes can stay open alongside normal browsing).
- **Firefox**: no Side Panel assumption; notes fall back to a tab-based UI (or a separate pinned tab) in the future.

---

## 3) Architecture overview

### 3.1 Components

**Browser extension (MV3)**
- **Service worker**: tab/window listeners, reconciliation (apply model → browser), durable persistence, message router.
- **Pinned tab dashboard (extension page)**: full-screen dashboard + search when focused; quick label via dynamic tab title when not focused; can also host a long‑lived runtime for realtime sync if needed.
- **Notes UI (future)**: Side Panel on Chromium; tab-based fallback on Firefox.
- **IndexedDB**: local source of truth / local materialized cache. Browser/profile disk encryption is outside v1 scope.

**Sync server (self‑host)**
- WebSocket endpoint for live fanout.
- Durable storage for updates and snapshots.
- Minimal auth with a long random sync token.
- Transport security via TLS (`https://` + `wss://`) for any non-local deployment.

### 3.2 Local‑first data ownership

- **Local is the source of truth**. Every device keeps a full local copy (or at least the workspaces it uses).
- The server is a **trusted relay + mailbox + durability layer** for the same user across devices.

### 3.3 Sync core: CRDT + snapshots + history

Use a CRDT to guarantee convergence for the Workspace/Group/Tab graph, plus checkpoints for fast bootstrap and restore points.

**Decision:** **Yjs** (mature ecosystem; future-friendly if notes become collaborative later).  
**Alternative:** **Loro** (stronger “time travel” primitives + move-friendly trees), but not required for the current scope.

Store:
- **State**: current Workspace/Group/Tab graph (CRDT).
- **Restore points**: periodic snapshots/checkpoints (and “save session” snapshots) for recovery/undo.
- **History**: a per‑workspace “visited pages” dataset (synced, retention default 30 days) optimized for search, not replay.

Implementation detail (Dexie + Yjs):
- **Yjs is the canonical synced model** for workspaces/groups/tabs (and, later, synced history + snapshots).
- **Dexie is used for local-only device state** that must never be synced:
  - session tracking (`sessions`)
  - window/tab ephemeral mappings (`windowMappings`, `tabMappings`)
  - device-local settings (`meta` / app settings)
- **Dexie is the materialized/indexed view** of the Yjs doc for fast queries + `dexie-react-hooks`:
  - UI reads from Dexie tables
  - all domain writes go to Yjs first (Dexie is derived for synced tables)
  - a “materializer” listens to Yjs updates and updates Dexie in transactions
  - never dual-write canonical fields to both stores independently (prevents drift)
- **Doc granularity (recommended):**
  - a small **root doc** (single room) that stores the workspace list + ordering + pointers to workspace docs
  - **one Yjs doc per workspace** (room name like `ws:<workspaceId>`) that stores tab groups/tabs and the synced history/snapshots for that workspace
  - local persistence uses `y-indexeddb` with a stable `docName` (match the room name); realtime uses `y-websocket` with the same room name

Concrete choice:
- **We will keep the UI and most queries backed by Dexie**, and introduce **Yjs as the convergence layer** for cross-device sync.
- That means: **Yjs is the source of truth for synced domain data**, and **Dexie tables for synced domain data are derived/materialized** from Yjs updates.
- We only write to Dexie directly for local-only tables (window/tab mappings, sessions, app settings).
- This choice keeps the current UI architecture stable while adding CRDT sync, and gives us a clear “one-way dataflow” that avoids drift.
- **Development posture (no migration yet):** until the extension is deployed to real users, we can **wipe/reset existing local data** on schema changes and start fresh when we introduce Yjs + the materializer. Add real migrations only once we approach beta and want to preserve user data across updates.

---

## 4) Technical stack (opinionated defaults)

### Extension
- TypeScript
- MV3 + WebExtension polyfill
- UI: React + Tailwind + shadcn/ui
- Bundling/dev: WXT (Vite-based)
- CRDT engine: Yjs
- Local storage: IndexedDB via Dexie
- Search: FlexSearch (client-side, persisted index)
- Testing: Vitest + Playwright (two persistent browser profiles for sync tests)

### Server
- Node.js 20 LTS + TypeScript
- Fastify (HTTP) + WebSocket (`@fastify/websocket`)
- SQLite (default) + optional Postgres
- Docker + docker-compose

### Security (v1 self-host)
- Long random sync token for HTTP/WebSocket auth.
- TLS for encrypted communication in production deployments (`https://` + `wss://`), typically via a reverse proxy such as Caddy, Nginx, or Traefik.
- Plain `http://` / `ws://` remains acceptable for localhost development only.
- Encrypted backup export can be added without changing the live sync protocol.
- Client-side encrypted / zero-knowledge hosted sync is future work, not part of v1.

---

## 5) Data model (domain + IDs)

### 5.1 Stable IDs

Never rely on ephemeral `windowId` / `tabId` as identifiers in synced state.

- `workspaceId`: UUID
- `groupId`: UUID
- `tabEntryId`: UUID (stable across devices)
- `deviceId`: UUID (per browser profile)

Maintain a local mapping:
- `tabEntryId ↔ browserTabId`
- `groupId ↔ browserWindowId`

### 5.2 Core entities

- **Workspace**
  - metadata: name, icon/color, sort order, archived
  - list of `groupId`s
- **Tab Group**
  - name, sort order
  - “auto-update enabled”
  - per-device open-state (linked/unlinked, windowId mapping) stored locally
  - ordered list of `tabEntryId`s
- **Tab Entry**
  - url, title, favIconUrl
  - pinned, discarded, createdAt, lastSeenAt
  - order key (for stable ordering)

### 5.3 Workspace history (visited pages)

Treat history as **browser-style “visited pages” per workspace**, optimized for search (not a git log).

Persist + sync (retention configurable, **default 30 days**):
- `workspaceId`
- `urlId` (stable key derived from normalized URL; can be a hash/HMAC)
- `url`, `title`, `hostname`
- `lastSeenAt`
- `lastGroupId` (optional, for group-scoped history/search)
- `visitCount` (optionally tracked per-device to avoid lost increments)

Implementation note (Yjs): prefer `visitCountByDevice[deviceId]` + `lastSeenAtByDevice[deviceId]` so concurrent increments don’t clobber.

Search index is built from this dataset (plus open + saved tabs) and persisted locally for MV3 reliability.

---

## 6) Sync protocol (practical details)

### 6.1 Transport

- **WebSocket** for realtime updates (default transport).
- Fallback: periodic “pull missed updates” on reconnect (and on browser startup).
- Keep the **server-backed sync path** as the primary reliability model: relay + mailbox + persistence.
- Optional future optimization: add a **P2P fast path** only as a best-effort accelerator when two devices are online at the same time; it must not replace the server-backed catch-up path.

### 6.2 MV3 reliability strategy

You must assume the MV3 service worker can sleep. Design so:
- all state changes are **persisted immediately** (IndexedDB)
- WebSocket reconnect is cheap and idempotent
- missed updates are fetched via a bootstrap endpoint

For “near‑realtime”, combine:
- heartbeat traffic on the socket
- re-bootstrap on wake/startup
- optional “UI page keeps a port open” approach when the pinned tab is present (aligns naturally with your pinned-tab UX)

### 6.3 Loop prevention (critical)

When applying a remote update you may trigger `tabs.onRemoved/onUpdated` locally. Prevent feedback loops:

- Maintain a short‑lived “reconciliation guard”:
  - set of `(browserTabId|groupId)` currently being mutated by the sync engine
  - ignore tab events that match guarded IDs for a bounded time window
- Also tag outbound sync messages with `deviceId` and ignore echoes of your own updates when they round-trip.

### 6.4 Conflict semantics

CRDT guarantees convergence, but you still need user-facing rules:
- If two devices rename a group concurrently → deterministic resolution.
- If one device closes a tab while another moves it → final state closed (avoid resurrection).
- If two devices reorder a list concurrently → accept eventual deterministic order; avoid “duplicate tab entries” via stable IDs.

### 6.5 Offline queue + compaction

Store a local queue of unsent CRDT updates (e.g. change-log entries) so offline edits can be uploaded later.

On reconnect:
1. fetch server “frontier” (or last sequence)
2. push local pending updates
3. apply remote updates

To prevent unbounded growth:
- clients periodically generate snapshots/checkpoints and tell server “checkpoint at seq N”
- **workspace history retention job** prunes entries older than `now - retentionDays` (default 30 days) after sync catch-up

---

## 7) Server design (self-host)

### 7.1 Identity / auth

Self-host default:
- single-user server
- authenticate with a long random **Sync Token** (header / WS handshake)
- intended for a trusted machine or trusted personal VPS
- use TLS when exposed beyond localhost/development

### 7.2 Storage model

Trusted self-host:
- server stores Yjs updates/checkpoints in a local data directory
- server can compute state-vector diffs and checkpoints because it is allowed to read Yjs doc state
- optional SQLite/Postgres can be added for more durable/update-log based persistence
- server-side indexes are allowed only if they serve a real measured need

### 7.3 Minimal API surface

- `GET /healthz` (optional)
- `GET /bootstrap?workspaceId=...&since=...` → snapshot + updates
- `WS /sync`:
  - auth
  - subscribe to workspace(s)
  - publish update blobs
- `GET /visits?workspaceId=...&cursor=...` (optional; only if history is split from Yjs docs later)
- `POST /checkpoint` (client tells server it uploaded a snapshot and older updates can be dropped)

### 7.4 Docker deliverable

Provide:
- single-container “SQLite + WS + HTTP”
- optional compose with Postgres
- documented TLS reverse-proxy setup via Caddy, Nginx, or Traefik
- backup/restore docs for the server data directory

---

## 8) Implementation phases (milestones + acceptance criteria)

### Phase 0 — Project setup (1 week)

- Monorepo (`apps/extension`, `apps/server`, `packages/shared`)
- Decide license(s) and v1 threat model (trusted self-host server; transport encryption; no hosted/zero-knowledge claims)

**Exit criteria:** builds locally; extension loads unpacked; server runs locally.

> **Note:** CI, Docker packaging, formatting, and release pipeline are deferred to Phase 7 (polish).

### Phase 1 — Local-only MVP (2–3 weeks)

- Data model + IndexedDB persistence
- UI: pinned tab dashboard (full-screen when focused) + workspace/group management
- Ensure a pinned dashboard tab exists in each normal window (recreate/repin if needed)
- Save current window → workspace/group
- Open workspace/group (new windows + tabs; optionally reuse an empty/unlinked window)

**Exit criteria:** restart browser and data survives; open/restore works reliably.

### Phase 2 — Auto-updating + session tracking (2–3 weeks)

- Track every window as a Session; show “Unlinked session”
- Link a window to a Tab Group; auto-update as tabs change
- Workspace history capture (local): record navigations in linked windows (retention default 30 days)
- History retention settings (local UI)
- Restore points: periodic group snapshots (plus “save session” snapshots) + manual snapshot/restore
- Snapshot interval settings (local UI)
- Handle common edge cases (tab detach to new window, window close clears mappings but group persists)

**Exit criteria:** live linked group mirrors local changes; per-workspace history is searchable; can restore from a snapshot.

### Phase 3 — Sync server + basic sync (2–3 weeks)

- CRDT core: introduce a root doc + one Yjs doc per workspace and persist locally (e.g. via `y-indexeddb`)
- Client sync: connect/reconnect, subscribe to workspaces (“rooms”), sync Yjs updates over WebSocket (e.g. via `y-websocket`)
- Server: persist/fanout Yjs updates and support bootstrap (new device pulls current doc state efficiently)
- Implement the Dexie materializer (Yjs → Dexie). During development, treat this as a breaking rewrite: wipe/reset existing local stores and rebuild from the canonical Yjs docs instead of attempting migration.
- Add a minimal two-profile manual test workflow (automated harness can come later)

**Exit criteria:** two browser profiles can sync within seconds; no data loss after reconnect; conflicts converge via CRDT semantics.

### Phase 4 — Realtime robustness + performance hardening (2–4 weeks)

This phase should prioritize **correctness and MV3 reliability first**, then the **highest-leverage performance fixes**, and only then optional scaling work. The goal is not “optimize everything”; it is to make live mirror-mode sync predictable under real use.

#### Phase 4A — Correctness + MV3 lifecycle hardening (must-do)

- Service-worker lifecycle hardening
  - Assume the MV3 service worker can sleep or restart at any time.
  - Persist critical transient SW coordination state in `chrome.storage.session` (or Dexie where more appropriate), then restore it on startup:
    - pinned dashboard tab cache / window linkage helpers
    - reconcile/apply suppression state
    - retry/backoff state
    - short-lived detach/attach context when needed
  - Add an explicit wake/start bootstrap path on the client:
    - on extension startup / SW wake, fetch server state for the root doc and relevant workspace docs before resuming normal live sync
    - prefer Yjs state-vector / diff-based bootstrap when the client already has local state
  - Keep WebSocket reconnect cheap and idempotent; do not rely on the SW staying alive.
  - Prefer the pinned dashboard page as the long-lived sync/materializer owner when present; avoid “keepalive hack” patterns in the SW.
- Single sync/materializer owner
  - Ensure only one context is responsible for sync/materialization side effects at a time.
  - Recommended default: the pinned dashboard page owns sync/materialization when present; the background SW is the fallback owner when no dashboard is alive.
  - Implement a small owner/lease mechanism rather than allowing both dashboard and background contexts to act as full owners simultaneously.
- Loop prevention + reconciliation guard
  - Tag local reconcile writes with Yjs `transactionOrigin`.
  - Continue materializing all Yjs updates into Dexie so UI state remains correct.
  - Use origin metadata to prevent self-feedback:
    - do not schedule `syncWindowFromTabGroup()` back onto the same window for local-origin writes
    - only trigger browser “apply” work for remote-origin updates (or for explicit local restore/open actions)
  - Keep short-lived browser reconcile/apply guards for tab/window mutations triggered by the sync engine.
- Live sync safety for mirror mode
  - Remote changes should still apply automatically and quickly to linked windows.
  - Restore points and history must remain available as the safety net for aggressive mirror-mode behavior.
  - Fix any silent data-loss cases before chasing deeper performance work.
- Server correctness
  - Persistence correctness: do not cancel a pending persist on last disconnect unless you flush first.
  - Keep heartbeat / liveness behavior simple and robust; it is support work, not the main reliability strategy.

#### Phase 4B — Instrumentation + stress testing (should-do before broader optimization)

- Testing/tools stack for this phase
  - Environment/bootstrap:
    - `pnpm worktree:init` to create the worktree-local ports/token/env
    - `pnpm worktree:doctor` to verify the current server URL, extension origin, and sync token before runs
  - Manual multi-profile sync testing:
    - `pnpm dev:pair` as the default local “two devices” workflow
    - the equivalent VS Code tasks / Codex local-environment actions can be used as wrappers around the same commands
  - Automated browser/integration testing:
    - add Playwright for repeatable end-to-end runs against the extension + local server
    - prefer persistent Chromium contexts / extension-loaded runs that mirror the repo’s existing pair-mode workflow as closely as practical
    - use Playwright for convergence, restart/reconnect, large restore/open, and loop-prevention scenarios
  - Logic/unit-style testing:
    - add Vitest for pure logic and data-flow coverage that does not need a real browser
    - use it for reconciliation helpers, Yjs/Dexie materialization logic, matching/diff helpers, and server-side persistence/bootstrap helpers where practical
  - Baseline verification gates:
    - `pnpm typecheck` on every meaningful change
    - `pnpm build` when validating larger test-harness or integration changes
- Instrument the main hot paths before broad optimization work:
  - reconcile duration and tabs touched
  - materializer duration and rows written
  - browser apply duration and no-op rate
  - Yjs update sizes / frequency
  - server persist durations / payload sizes
- Add repeatable stress scenarios that reflect likely real usage:
  - medium workspace: ~50–100 tabs
  - heavy workspace: ~200–500 tabs
  - large restore/open bursts
  - two-profile sync with concurrent edits
  - restart / reconnect / wake-from-sleep flows
- Build a broader Phase 4 regression test suite around those scenarios:
  - correctness checks for convergence, loop prevention, and recovery after restart/reconnect
  - regression coverage for linked-window reconcile/apply behavior
  - restore/open/history safety checks for aggressive mirror-mode sync
  - a mix of Playwright-driven automation, Vitest coverage for logic-heavy pieces, and documented repeatable manual checks where full automation is not yet practical
- Use the existing two-profile workflow as the starting point, then add lightweight scripts/manual harnesses as needed so runs are repeatable.
- Incorporate the instrumentation into that test suite so every meaningful run produces comparable measurements instead of ad hoc logs.
- Record simple baselines for:
  - time to local reconcile after tab changes
  - time to remote convergence across two profiles
  - time to open/restore large groups
  - Dexie rows written for a small change vs a large change
  - server bytes written / persisted per user action
- Define a few practical “good enough for v1” thresholds so decisions are grounded in observed behavior, not guesswork.
- Use these numbers to decide:
  - which Phase 4D scaling items are actually needed
  - whether some Phase 4C optimization items can be deferred safely
  - where the biggest current bottleneck really is (reconcile, materialize, apply, or server persistence)

#### Phase 4C — High-leverage client + server performance (should-do)

Status note: Phase 4C Steps 1-2 are already implemented enough to use as the baseline. Future 4C work should start at Step 3 and preserve the measured wins from Step 2.

- Step 1: Add targeted profiling around the current hot paths
  - Measure a few representative flows first:
    - small linked-window edit (1 tab changed)
    - medium reorder/move (5–10 tabs changed)
    - large workspace open/restore (50–200 tabs)
  - Record timings/counts for:
    - `syncTabGroupFromWindow()`
    - Yjs update handling / materialization
    - browser “apply” scheduling/execution
    - Dexie query hotspots
    - server persist/bootstrap paths
  - Treat this as the baseline so Phase 4C stays driven by measured cost, not guesswork.

- Step 2: Tighten client-side write/reconcile work
  - Keep `syncTabGroupFromWindow()` to one `wsDoc.transact()` per reconcile.
  - Diff window state vs synced state before writing:
    - changed tabs
    - changed ordering
    - changed metadata only
  - Update only changed tab entries / order.
  - Avoid touching `updatedAt` unless a tab or group actually changed.
  - Exit early on no-op reconciles.
  - Acceptance target: reconcile cost should scale mostly with “changed tabs”, not “total tabs in window”.

- Step 3: Stop over-rematerializing workspace state
  - Current-state note: the materializer already has short-delay root/workspace coalescing, so this step should not stop at adding another timer. The remaining problem is fanout + full rewrites:
    - root materialization can rematerialize every workspace
    - workspace materialization rebuilds all groups/tabs in the workspace
    - updates that arrive while a materialize pass is running can schedule another overlapping pass, which is a correctness risk as well as a performance risk
  - Identify which Yjs updates currently trigger full-workspace rematerialization:
    - root doc workspace metadata/list changes
    - owner activation / settle passes
    - workspace doc group changes
    - workspace doc tab entry changes
    - workspace doc group-order/tab-order changes
  - Strengthen coalescing into serialization:
    - at most one root materializer pass running at a time
    - at most one workspace materializer pass running per workspace at a time
    - track per-scope materializer state: `running`, `dirty`, `queuedCause`, and a monotonically increasing generation/version
    - if updates arrive while a pass is running, mark that scope dirty and run one follow-up pass after the current pass finishes
    - a materializer pass should either write only if still current or rerun after detecting newer dirty state
    - preserve the highest-priority merged update cause so remote/explicit writes still apply to linked windows when needed
  - Reduce root fanout:
    - root metadata-only changes should update `workspaces` only
    - root workspace membership changes should add/remove workspace listeners and only materialize added/removed/explicitly dirty workspace docs
    - separate root workspace-row materialization from workspace-doc materialization
    - workspace materialization should be scheduled for added docs, deleted-doc cleanup, owner activation/full safety net, or explicit dirty workspace causes
    - owner activation can keep a conservative full materialize, but should be clearly tagged and measured separately
  - Split materialization by entity scope where practical:
    - workspace metadata
    - group list/order
    - tabs within one group
    - history/search-derived data
  - Make workspace materialization row-incremental where practical:
    - group metadata changes write only changed group rows
    - tab metadata changes write only changed tab rows
    - tab order changes write only affected tab `position` rows for that group
    - group deletion still cleans related tabs/mappings/sessions in one deliberate cleanup path
  - Keep a full-workspace materialization path as a safety net for startup/bootstrap, owner activation, detected drift, and tests.
  - Narrow DB invalidation to match the changed scope so unrelated hooks/components do not re-run on every materialized change.
  - Preferred end state: `materializeWorkspaceOnce()` becomes either incremental or a wrapper that dispatches to scoped materializers, with full rematerialization reserved for safety-net cases.
  - Acceptable intermediate state:
    - full rematerialization still exists
    - materializer runs are serialized per scope
    - root fanout is reduced
    - bursts do not create overlapping Dexie writes or repeated UI/apply churn
  - Acceptance targets:
    - one-tab metadata edit writes O(1) tab rows and does not rewrite all tabs in the workspace
    - one-group order/edit does not rematerialize unrelated workspaces
    - a burst of updates yields at most one running pass plus one follow-up pass per affected workspace
    - no two Dexie write transactions for the same materializer scope overlap
    - diagnostics expose materializer pass count, rows written/deleted, desired rows scanned, and whether the pass was full or incremental

- Step 4: Deduplicate browser apply scheduling
  - Treat this as a correctness follow-up to Step 3, not just polish: redundant apply passes can feed back into reconcile and make live mirror mode feel unsafe.
  - Trace every path that can schedule an “apply” pass:
    - runtime messaging
    - `BroadcastChannel`
    - local materializer invalidation
    - startup/reconnect hooks
  - Introduce one per-window/per-group scheduler or token so the same logical change only queues one apply pass.
  - Make repeated schedule requests collapse into the already-pending apply, using latest-wins semantics when new state arrives mid-run.
  - Runtime message plus `BroadcastChannel` notifications for the same materialization must collapse to one apply request per linked window/group.
  - Acceptance target: one logical state change results in at most one apply execution per linked window unless new state arrives mid-run.

- Step 5: Optimize browser tab apply matching and execution
  - Verify `planWindowApply` and related matching remain linear; do not spend time replacing URL matching that is already map-based unless profiling shows a regression.
  - Reduce broad `tabs.query()` usage:
    - use narrower queries when window/group scope is already known
    - avoid repeated window scans inside one apply pass
    - cache the refreshed window tab list after create/remove steps when safe
  - Batch operations where browser APIs allow it:
    - moves
    - creates
    - removals/cleanup
  - Reduce sequential browser API loops where they are not required for correctness.
  - Add “tab storm” protection for large restores/opens:
    - batch creates
    - open in chunks / gradually for large groups
    - prefer discarded/lazy-open behavior where browser support is good enough
    - keep the pinned dashboard/control tab stable during large apply passes
  - Acceptance target: large restores should avoid runaway API churn, keep the browser responsive, and converge without repeated full apply passes.

- Step 6: Fix Dexie hot paths revealed by profiling
  - Status note: implemented. Added parent/order compound indexes for workspace groups, group tabs, and workspace history; moved common ordered reads to indexed ranges; batched workspace stats; and moved history-retention pruning off the critical visit write transaction.
  - Find hot-path `Table.filter` and `.sortBy("position")` calls in sync/materializer/UI flows.
  - Replace only the expensive ones with indexed queries first.
  - Likely indexes/query changes to add:
    - `[workspaceId+position]`
    - `[groupId+position]`
    - `[workspaceId+lastSeenAt]`
    - compound indexes used by common stats/list views
    - batched workspace stats queries instead of per-workspace/per-group N+1 count fanout
  - Re-check write costs after each index addition so index maintenance does not outweigh the gain.
  - Move history-retention pruning off the critical write path.
  - Acceptance target: common dashboard views and materializer paths use indexed/batched reads for the measured hot spots.

- Step 7: Reduce UI/query churn
  - Identify N+1 stats/count queries in workspace/group views.
  - Cache or precompute counts during materialization where that reduces repeated reads.
  - Otherwise switch to batched/indexed queries instead of per-entity fan-out.
  - Replace the global invalidation tick with scoped subscriptions or message filtering so unrelated hooks/components do not re-run on every change.
  - Keep Dexie live queries as the main UI read model, but make invalidation messages carry enough scope to avoid broad rerenders:
    - root/workspace/group/tab/history/settings
    - affected workspace id
    - affected group id where known
  - Acceptance target: editing one group should not cause broad workspace-wide query churn unless the view truly depends on it.

- Step 8: Improve server-side write/bootstrap efficiency
  - Current-state note: bootstrap already supports state-vector diff responses, but active-doc bootstrap can still encode the full doc before diffing, and persistence rewrites full encoded doc state after debounce/finalize.
  - Split server work into two measured tasks:
    - hot-path persistence: avoid full-doc rewrites for every debounce by maintaining an append-only update log plus periodic merged checkpoints
    - hot-path bootstrap: serve diffs from stored merged updates/checkpoints where possible, and avoid re-encoding active docs on every bootstrap when possible
  - Use Yjs update primitives deliberately:
    - append raw incremental updates for durability
    - periodically compact with merged updates/checkpoints
    - use state vectors/diff updates for catch-up
  - Define compaction safety rules before deleting old updates:
    - checkpoint is durably written
    - clients can still bootstrap from the checkpoint plus retained updates
    - crash during compaction cannot lose the newest acknowledged update
  - Add payload compression only where measurements show a material win.
  - Acceptance target: reconnect/bootstrap and persist cost should grow with missing/new state, not total workspace size.

- Step 9: Lock in regression coverage for the wins
  - Add stress scenarios that exercise:
    - repeated small live edits
    - reorder bursts
    - large restore/open flows
    - reconnect/bootstrap with partially up-to-date clients
  - Keep the Phase 4B instrumentation available so Phase 4C changes can be compared before/after.
  - Promote the most useful measurements into perf assertions or benchmark scripts where stable enough:
    - materializer pass count per logical edit
    - materializer rows written/deleted per logical edit
    - max apply passes per remote change
    - reconnect/bootstrap visible latency
    - local reconcile p95 latency
    - server bytes encoded/written per logical edit
    - search/history query latency once Phase 5 lands

#### Phase 4D — Scaling work (defer unless measurement says it matters)

- Keep this phase explicitly measurement-gated. Do not add distributed-systems complexity until Phase 4C baselines show a real bottleneck.
- Client scaling:
  - Connect only to active workspaces (for example: selected workspace + workspaces with linked windows); keep inactive workspaces local-only until needed.
  - Lazy-load/unload workspace docs and WebSocket providers so inactive workspaces do not consume memory/connections forever.
  - Add doc compaction/checkpoint strategy if long-lived docs grow too large.
  - Consider WebSocket multiplexing only if “one socket per workspace doc” becomes a measured bottleneck.
  - Make reconcile increasingly incremental / event-driven, while keeping a periodic full resync as the safety net.
- Server scaling:
  - Treat the current single-process file-backed server as the v1 self-host baseline, not as horizontally scalable infrastructure.
  - Horizontal scaling requires an explicit design for shared persistence/locking, room ownership or sticky routing, cross-instance fanout/pubsub, and tests proving two server instances converge.
  - SQLite is acceptable for single-host self-host mode if locking/checkpoint behavior is tested; Postgres or another shared backend is needed before claiming multi-instance support.
  - Add operational limits and diagnostics for active docs, connections, update-log size, checkpoint age, and bootstrap payload size.

**Exit criteria:** no silent data loss on disconnect/restart; no self-reinforcing sync loops; startup/wake resync is reliable; linked windows converge predictably; repeatable stress tests exist for multi-profile sync and large workspaces; phase 4C decisions are justified by measurements; heavy use (hundreds of tabs) remains acceptable; performance work scales mostly with changes, not total tab count.

### Phase 5 — Search + history UX upgrade (2–3 weeks)

- Current-state note: basic local workspace history and substring search already exist. This phase upgrades them into the intended v1 search/history system.
- Decide and implement the synced history boundary:
  - v1 requirement is synced per-workspace browser-style history
  - use per-workspace Yjs data with per-device visit counts/timestamps to avoid concurrent increment loss
  - materialize synced history into Dexie for UI and search
  - make any local-only history/snapshot exceptions explicit in the UI and docs
- Add a persisted search index for open tabs + saved tabs + per-workspace history:
  - index schema/version
  - background/backfill build
  - incremental updates from materializer/history writes
  - corruption detection and rebuild path
  - local-only index storage, never a second canonical store
- Search UX:
  - ranked unified search across open, saved, and history results
  - workspace, group, and global scopes
  - keyboard-first command palette behavior where useful
  - actions to open results in current window, new group, or workspace
- Privacy/retention controls:
  - clear history by workspace/domain/date range
  - pause or disable history capture
  - exclude private/incognito windows by default
  - move retention pruning to a scheduled/background job instead of the critical visit-write path
- Performance targets:
  - test with 10k-50k history rows, not only “30 days”
  - search should stay responsive during index rebuild
  - retention pruning should not block live tab reconciliation

**Exit criteria:** synced history converges across two profiles; search is fast across realistic saved/history data; retention/delete controls work; restore-from-snapshot remains predictable.

### Phase 6 — Secure self-host hardening + backups (2–3 weeks)

- Clarify the v1 security model:
  - the self-host server is trusted and can read synced Yjs document state
  - transport encryption protects data in transit, not from the server operator
  - local extension data is stored in the browser profile; OS/profile disk encryption is recommended but outside app control
  - avoid using “E2EE” or “zero-knowledge” language for v1 sync
- Encrypted communication:
  - support and document `https://` and `wss://` self-host URLs
  - provide reverse-proxy examples for Caddy, Nginx, or Traefik
  - allow `http://localhost` / `ws://localhost` for local development
  - add settings validation/warnings when a non-local sync URL is not using TLS
- Token and server hardening:
  - generate and document high-entropy sync tokens
  - support token rotation with a clear reconnect story for existing devices
  - avoid logging tokens, URLs, or tab titles in server logs by default
  - document firewall/reverse-proxy recommendations
- Backup/export:
  - document server data-dir backup and restore
  - add optional encrypted client-side backup export/import for users who want a portable private archive
  - include restore drills in manual/e2e test docs
- Future-proofing:
  - keep the sync protocol clean enough that hosted or client-side encrypted sync can be designed later
  - do not build hosted account, billing, or zero-knowledge protocol paths in v1

**Exit criteria:** self-host sync works over `wss://`; insecure non-local sync is clearly warned; token rotation and backup/restore are documented and tested; no v1 docs claim zero-knowledge/E2EE sync.

### Phase 7 — Cross-browser + polish + release (2–4 weeks)

- Cross-browser compatibility:
  - Chrome and Firefox builds from WXT are both first-class release targets
  - audit manifest variants, background/service-worker behavior, alarms, storage APIs, tab APIs, pinned tabs, and host permission UX
  - notes UI uses tab-based fallback on Firefox; do not assume Chromium Side Panel
  - run smoke tests against real Chrome/Chromium and Firefox builds
- Permissions/store review:
  - review broad permissions such as `<all_urls>` and document why they are needed
  - use optional permissions where feasible without harming the core UX
  - privacy policy must clearly explain tab URL/title/history capture, local storage, trusted self-host sync, and transport encryption limits
- Product polish:
  - onboarding for local-only and self-host sync modes
  - diagnostics export that remains telemetry-free by default
  - clear reset/recovery flows for local data, sync settings, and corrupted indexes
- Release engineering:
  - CI pipeline, formatting/linting, typecheck, unit tests, e2e sync baseline smoke tests
  - `wxt build`, `wxt build -b firefox`, zip outputs, install/load smoke checks
  - release notes/changelog process
  - Docker packaging for server, including data-dir persistence and backup/restore docs
  - self-host docs for token setup, TLS/reverse proxy, storage location, backup, restore, upgrade, and logs

**Exit criteria:** Chrome + Firefox builds; self-host docs complete; Docker image; CI passing; stable beta.

### Phase 8 — Optional P2P fast path (nice-to-have, post‑beta)

- Add an optional peer-to-peer transport path for devices that are simultaneously online, while keeping the server-backed websocket/bootstrap flow as the source of truth for persistence and catch-up.
- Start with a narrow goal: faster direct propagation of Yjs updates between active devices; do not move auth, history retention, snapshots, or recovery guarantees onto the peer path.
- Use the server for signaling/bootstrap and treat peer connectivity as best-effort (NAT / firewall failures must fall back cleanly to the normal server path).
- Keep provider composition simple: websocket/server sync remains always available; peer sync is an additional acceleration layer, not a separate mode users have to reason about.
- Add observability for peer success/fallback rates before deciding whether the complexity is worth keeping long-term.
- Prototype behind a feature flag only.
- Do not use P2P as a shortcut around the self-host server's persistence/catch-up guarantees.
- If future client-side encrypted sync exists, peer transport must use that same encrypted envelope; until then, keep P2P limited to trusted/self-host deployments.
- Decide STUN/TURN policy and document any third-party metadata exposure.
- Define kill criteria before shipping:
  - low peer connection success rate
  - small propagation-latency win over server sync
  - excessive battery/network cost
  - high maintenance/debugging burden

**Exit criteria:** when peers can connect, updates often arrive faster; when they cannot, the product behaves exactly like the server-only architecture with no data-loss or recovery regression.

### Phase 9 — Benchmarking + performance regression suite (post‑MVP, ongoing)

- Turn Phase 4B/4C baselines into a productized regression suite rather than a duplicate planning bucket.
- Provide a CI-friendly benchmark command with fixed seeded fixtures and machine-readable JSON output.
- Keep checked-in baseline files or threshold definitions for stable scenarios; allow local exploratory runs to write artifacts separately.
- Separate microbenchmarks from browser E2E scenarios:
  - Reconcile: time in `syncTabGroupFromWindow()`, tabs touched, Yjs transactions per reconcile.
  - Sync: Yjs update payload sizes and send frequency per user action (look for “many tiny updates”).
  - Materializer: duration + number of Dexie writes per Yjs update (esp. rows updated for small edits).
  - Apply: how often `syncWindowFromTabGroup()` runs and how often it’s a no-op.
  - Search: index build/update time and query latency.
  - Server: bootstrap diff size, persist bytes, checkpoint/compaction time.
- Add repeatable “large workspace” scenarios (300–1000 tabs) via Playwright/manual scripts and record baselines.
- Add performance budgets/alerts (simple thresholds) so regressions are caught early.
- Run a browser matrix where feasible:
  - Chrome/Chromium stable
  - Chrome/Chromium beta or bundled Playwright Chromium for early warning
  - Firefox stable for build/smoke and selected sync scenarios

**Exit criteria:** a repeatable benchmark run exists, produces comparable numbers, and catches obvious regressions.

---

## 10) Future work

### 10.1 Hosted sync service

Hosted sync is deliberately out of scope for v1. Revisit only after the self-host product is reliable and the server operational model is understood.

- Account system for billing/device management/support.
- Hosted quotas, abuse controls, account deletion, export, and support tooling.
- Hosted server operations: backups, migrations, monitoring, incident response, and retention policy.
- Clear privacy wording: a trusted hosted server can read synced URLs/titles unless a later client-side encryption protocol is added.

### 10.2 Client-side encrypted / zero-knowledge sync

This is future work, not a v1 requirement. It should be designed as a separate protocol rather than bolted onto the current plaintext Yjs websocket server.

- The current server applies Yjs updates and computes state-vector diffs, which requires readable Yjs update data.
- A zero-knowledge server would need opaque encrypted update envelopes, encrypted checkpoints, and client-side decrypt/apply/bootstrap logic.
- Design questions to settle later:
  - encrypted envelope format and nonce/key management
  - key derivation and device pairing
  - key rotation and revocation limits
  - metadata leakage from account ids, doc ids, timestamps, payload sizes, and IP addresses
  - migration from trusted self-host plaintext sync to client-side encrypted sync

### 10.3 Workspace notes + split view

Ship v1 without notes; design now so it fits later:
- Notes per workspace
- UI: Chromium Side Panel for “notes alongside browsing”; Firefox fallback to tab-based notes UI
- If using Yjs: pick a ProseMirror-based editor (Milkdown/Tiptap) with Yjs bindings
- If using Loro: start with plain Markdown text + version history; add richer bindings later

---

## 11) Key risks + mitigations

- **MV3 background lifetime**: design for sleep/restart; don’t assume always-on sockets.
- **Data bloat**: snapshot + checkpoint; retention settings.
- **Store review/policy**: avoid “keepalive hacks”; justify any long-lived behavior with user value (pinned tab UX) and provide an option to disable realtime.
- **Security wording drift**: v1 sync is trusted self-host with encrypted transport, not zero-knowledge/E2EE. Keep docs and UI precise.
- **Transport security footguns**: users may expose `ws://`/`http://` sync over the internet. Warn in settings and document reverse-proxy TLS setup.
- **Trusted-server privacy tradeoff**: the self-host server can read synced URLs/titles. Make that explicit so users choose their host accordingly.
- **Search/history privacy expectations**: users need clear controls for pause, clear, retention, private-window exclusion, and export/delete behavior.
- **Cross-browser divergence**: Firefox/Chrome MV3 behavior and permission UX differ; release gates must include real browser smoke tests.
- **Server scaling overclaim**: file-backed single-process self-host is fine for v1, but multi-instance hosted/server scaling needs shared persistence, locking, and fanout design.
- **P2P complexity**: keep peer sync feature-flagged and remove it if measured reliability/latency wins do not justify the support burden.

---

# Implementation Log
_A chronological record of implementation progress._

---

## Log entries

### 2025-12-29 — Initial commit (Phase 0 scaffolding)

- Monorepo created with `apps/extension`, `apps/server`, `packages/shared`.
- Baseline dev/build/typecheck scripts wired up.

### 2026-01-03 — Local MVP + auto-update shipped (Phases 1–2)

**Extension (`apps/extension/`):**
- Dexie schema + CRUD for workspaces / tab groups / tab entries, plus local window+tab mapping tables.
- Pinned dashboard tab per normal window (background service worker keeps it pinned/recreated).
- Save current window → workspace/tab group; open tab group/workspace (new windows) with optional reuse of an empty/unlinked window.
- Link/unlink window ↔ tab group; reconcile tab events into the saved model for auto-updating.
- Workspace history capture and UI search (retention configurable; default 30 days).
- Restore points via snapshots: save-session, periodic while linked, and manual snapshot/restore from the dashboard.
- Settings panel: self-host server URL/token + `/healthz` connectivity test; history retention; snapshot interval.

**Server (`apps/server/`):**
- Token auth (env `TABBER_SYNC_TOKEN`) and placeholder endpoints:
  - `GET /health`, `GET /healthz`
  - `GET /bootstrap` (returns empty changes)
  - `WS /sync` (acks messages; no persistence)

**Shared (`packages/shared/`):**
- Core entity types + sync envelope/change types + helpers (`generateId`, `now`, `urlToUrlId`).

### 2026-04-23 — Phase 4C step 3 materializer serialization + incremental fanout

- Strengthened root/workspace materializer scheduling into per-scope serialized state with `running`, dirty follow-up work, merged causes, generation counters, and pass counts.
- Reduced root materialization fanout so workspace metadata updates refresh only `workspaces`, while membership changes attach/remove workspace listeners and schedule only affected workspace docs.
- Added row-incremental tab metadata materialization via dirty tab-entry invalidation, keeping full workspace materialization as the startup/bootstrap safety path.
- Expanded diagnostics with full/incremental pass flags, desired rows scanned, rows written/deleted, generation, and pass count.
- Added regression coverage for one-tab metadata edits, root metadata updates without workspace rematerialization, group/order observer reattachment, late group records, and pending delete behavior.

### 2026-04-23 — Phase 4C step 4 browser apply scheduling dedupe

- Replaced the background linked-window apply queue with a per-window latest-wins scheduler so repeated apply requests collapse instead of serially replaying duplicate browser mutations.
- Added materialization IDs to root/workspace materializer notifications so the runtime message and `BroadcastChannel` invalidation for the same pass share a dedupe token.
- Kept mid-run state changes safe by allowing one latest pending follow-up when a different materialization arrives during an active apply, while duplicate same-token requests wait on the in-flight generation.
- Extended background idle tracking to include pending apply scheduler work.
- Added coverage that materializer runtime and broadcast notifications carry the same materialization ID.

### 2026-01-16 — Phase 3 basic sync (Yjs)

**Server (`apps/server/`):**
- Replaced the JSON sync stub with a minimal Yjs websocket server at `GET /sync/:docName` (token via `?token=`), with file-based persistence (`data/yjs/*.bin`).
- `/bootstrap` now returns the persisted Yjs update as `updateBase64` (defaults to the root doc if no `workspaceId`/`docName` is provided).
- `/healthz` now includes basic Yjs stats (active docs + connections).

**Extension (`apps/extension/`):**
- Introduced Yjs docs (`root` + `ws-<workspaceId>`) with `y-indexeddb` local persistence and optional `y-websocket` connection (driven by Settings → Self-host mode).
- Moved workspace/group/tab writes to Yjs and added a Dexie materializer (Yjs → Dexie) for the UI; included a one-time local reset during the Phase 3 transition.

**Docs:**
- Added `plans/phase3-manual-sync-test.md` for a minimal 2-profile sync verification workflow.

---

### 2026-03-24 — Phase 4A lifecycle + sync hardening

- Added a sync-owner lease for the extension so the pinned dashboard is the preferred Yjs sync/materializer owner while the background service worker acts as the fallback owner on wake/restart.
- Hardened Yjs startup/reconnect behavior:
  - extension now bootstraps docs from `/bootstrap` before reconnecting live websocket sync
  - server bootstrap supports state-vector diff responses
  - server flushes pending Yjs persistence before dropping the last in-memory connection
- Added origin-aware materialization/apply flow:
  - local window reconcile writes are tagged and no longer trigger self-feedback browser apply
  - explicit local restore actions still propagate to linked windows
  - only remote/explicit materializations schedule linked-window auto-apply
- Persisted critical background-worker coordination state in `storage.session` so wake/restart restores suppression windows, retry state, dashboard-tab cache, detach context, and pending reconcile/auto-update retries.
- Verified with `pnpm typecheck`.


_Add new entries above this line._
