# Final Plan: Open‑Source Workspace + Tab Sync (Local‑First, Self‑Hostable)

## 0) Goal

Build a **local‑first browser extension** that organizes tabs into **Workspaces → Tab Groups (≈ windows) → Tabs**, keeps those groups **auto‑updating as you work**, and **syncs in near‑realtime across devices** with **local backups**, **history/versioning**, and an optional **E2EE “zero‑knowledge” hosted tier**.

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
  - Optional **hosted tier** that is **client‑side encrypted** (server stores ciphertext only).

### Explicit non‑goals (v1)

- Multi-user shared workspaces (collaboration) beyond “same person, multiple devices”.
- Full text indexing of page content (only metadata like URL/title).
- Enterprise policy management.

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
- **IndexedDB**: local source of truth (encrypted-at-rest *by us* when E2EE is enabled).

**Sync server (self‑host + hosted)**
- WebSocket endpoint for live fanout.
- Durable storage for updates and snapshots.
- Minimal auth (token) and optional account system for hosted billing.

### 3.2 Local‑first data ownership

- **Local is the source of truth**. Every device keeps a full local copy (or at least the workspaces it uses).
- The server is a **relay + mailbox + durability layer** (especially for E2EE).

### 3.3 Sync core: CRDT + snapshots + history

Use a CRDT to guarantee convergence for the Workspace/Group/Tab graph, plus checkpoints for fast bootstrap and restore points.

**Decision:** **Yjs** (mature ecosystem; future-friendly if notes become collaborative later).  
**Alternative:** **Loro** (stronger “time travel” primitives + move-friendly trees), but not required for the current scope.

Store:
- **State**: current Workspace/Group/Tab graph (CRDT).
- **Restore points**: periodic encrypted snapshots/checkpoints (and “save session” snapshots) for recovery/undo.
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

### Crypto (E2EE mode)
- Web Crypto API for AES‑GCM and HKDF
- Argon2id (WASM) or PBKDF2 fallback
- “Sync Key” pairing via QR / copy-paste for no-account onboarding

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

## 7) Server design (self-host + hosted)

### 7.1 Identity / auth

Self-host default:
- single-user server
- authenticate with a long random **Sync Token** (header / WS handshake)

Hosted tier:
- account only for billing + device management
- still use E2EE so server cannot read data

### 7.2 Storage model

Support both modes:

**Non‑E2EE (trusted self-host):**
- server can store plaintext updates and compute snapshots + optional server-side indexes

**E2EE (hosted + optional self-host):**
- server stores only ciphertext blobs:
  - `encryptedUpdate`
  - `encryptedSnapshot`
  - metadata: sizes, timestamps, seq numbers (minimal)

### 7.3 Minimal API surface

- `GET /healthz` (optional)
- `GET /bootstrap?workspaceId=...&since=...` → snapshot + updates
- `WS /sync`:
  - auth
  - subscribe to workspace(s)
  - publish update blobs
- `GET /visits?workspaceId=...&cursor=...` (optional; in E2EE returns encrypted blobs)
- `POST /checkpoint` (client tells server it uploaded a snapshot and older updates can be dropped)

### 7.4 Docker deliverable

Provide:
- single-container “SQLite + WS + HTTP”
- optional compose with Postgres
- TLS via Nginx

---

## 8) Implementation phases (milestones + acceptance criteria)

### Phase 0 — Project setup (1 week)

- Monorepo (`apps/extension`, `apps/server`, `packages/shared`)
- Decide license(s) and threat model (what "privacy" means for self-host vs hosted)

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

- MV3 lifecycle hardening
  - Durable queues + wake/start bootstrap + heartbeat (assume the service worker can sleep at any time)
  - Persist critical in-memory SW state (e.g. pinned-tab/window linkage, suppression maps) in `chrome.storage.session` (or Dexie) and restore on startup
  - Prefer the pinned dashboard page as the long-lived sync/materializer owner (avoid keepalive hacks in the SW)
- Loop prevention + reconciliation guard
- Live sync safety and predictability for mirror mode
  - make remote changes apply immediately without creating feedback loops
  - ensure restore points and history make aggressive sync behavior recoverable
- Rate limiting / tab storm protection (batch creates, “open N tabs gradually”, “open discarded”)
- High-impact perf fixes (client)
  - Batch Yjs writes in `syncTabGroupFromWindow()` (one `wsDoc.transact()` per reconcile; update only changed tab entries/order; avoid “touching” `updatedAt` unless the tab actually changed).
  - Stop full-workspace rematerialization on every Yjs update: make `materializeWorkspaceOnce()` incremental (or, as an intermediate step, coalesce more aggressively so you do at most one materialize run per workspace “tick”).
  - Avoid applying local changes back onto the same window: tag local reconcile writes with Yjs `transactionOrigin` and only schedule `syncWindowFromTabGroup()` for remote-origin updates.
  - Deduplicate background “apply” triggers so a single logical change doesn’t cause multiple `syncWindowFromTabGroup()` passes (e.g. “db-materialized” event + BroadcastChannel invalidations).
  - Optimize reconcile/apply matching: avoid O(n²) URL matching in both directions (build a URL → tab list map once), and avoid full `tabs.query()` scans when possible (use query filters for dashboard tabs if supported).
  - Batch browser tab operations where possible (moves/creates) to reduce API churn during large applies.
  - Dexie hot paths: replace full scans (`Table.filter`) and `.sortBy("position")` patterns in hot code with proper indexes (e.g. compound `[workspaceId+position]` / `[groupId+position]`), and move history retention pruning off the critical write path.
  - Avoid N+1 UI queries (workspace/group stats): cache counts during materialization or compute via batched/indexed queries.
  - UI invalidation: scope invalidations (workspace/entity) so unrelated hooks don’t re-run on every change.
- High-impact perf fixes (server)
  - Persistence correctness: don’t cancel a pending persist on last disconnect unless you flush first.
  - Reduce write amplification as docs grow: prefer storing incremental updates + periodic checkpoints over repeatedly snapshotting full doc state; compress large payloads.
  - Bootstrap efficiency: use Yjs state vectors to send only missing updates when a client already has most of the doc.
- Next-level scaling (can defer if v1 is already “fast enough”)
  - Reduce WebSocket connection count: connect only to active workspaces (selected workspace + workspaces with linked windows), keep others local-only until needed.
  - Lazy-load/unload workspace docs (and their WebSocket providers) so inactive workspaces don’t consume memory/connections; add a doc “compaction/checkpoint” strategy if long-lived docs grow too large.
  - Ensure only one “materializer + yjs sync owner” runs (leader election / lock across background + dashboard contexts), or split read-only DB helpers from sync/materialization side effects.
  - Consider WebSocket multiplexing if “one socket per workspace doc” becomes a bottleneck.
  - Make reconcile incremental (event-driven) with periodic full resync (instead of “every tab event → tabs.query() → rewrite many Yjs entries”).

**Exit criteria:** heavy use (hundreds of tabs) doesn’t spiral; no infinite loops; acceptable latency; performance work scales with “changes” not “total tabs”.

### Phase 5 — Search + history UX (2–3 weeks)

- Client-side search index (open + saved + per-workspace history) with persisted FlexSearch index
- Workspace History view (browser-style): filter/search, open results into current/new group
- History retention settings (default 30 days) + compaction UX

**Exit criteria:** search is fast across 30 days; retention works; restore-from-snapshot is predictable.

### Phase 6 — E2EE + hosted tier hooks (3–5 weeks)

- Sync Key / passphrase setup + device pairing flow
- Encrypt updates + snapshots; server stores ciphertext only
- Export/import encrypted backup
- Hosted tier skeleton (accounts only for billing/device list)

**Exit criteria:** server cannot read URLs/titles; second device can pair and sync; lost key means unrecoverable by design.

### Phase 7 — Cross-browser + polish + release (2–4 weeks)

- Firefox compatibility pass (notes UI uses tab-based fallback)
- Onboarding, docs, telemetry-free diagnostics
- Store packaging and review readiness
- CI pipeline, formatting/linting, release automation
- Docker packaging for server

**Exit criteria:** Chrome + Firefox builds; self-host docs complete; Docker image; CI passing; stable beta.

### Phase 8 — Optional P2P fast path (nice-to-have, post‑beta)

- Add an optional peer-to-peer transport path for devices that are simultaneously online, while keeping the server-backed websocket/bootstrap flow as the source of truth for persistence and catch-up.
- Start with a narrow goal: faster direct propagation of Yjs updates between active devices; do not move auth, history retention, snapshots, or recovery guarantees onto the peer path.
- Use the server for signaling/bootstrap and treat peer connectivity as best-effort (NAT / firewall failures must fall back cleanly to the normal server path).
- Keep provider composition simple: websocket/server sync remains always available; peer sync is an additional acceleration layer, not a separate mode users have to reason about.
- Add observability for peer success/fallback rates before deciding whether the complexity is worth keeping long-term.

**Exit criteria:** when peers can connect, updates often arrive faster; when they cannot, the product behaves exactly like the server-only architecture with no data-loss or recovery regression.

### Phase 9 — Benchmarking + performance regression suite (post‑MVP, ongoing)

- Instrument + log core hot paths:
  - Reconcile: time in `syncTabGroupFromWindow()`, tabs touched, Yjs transactions per reconcile.
  - Sync: Yjs update payload sizes and send frequency per user action (look for “many tiny updates”).
  - Materializer: duration + number of Dexie writes per Yjs update (esp. rows updated for small edits).
  - Apply: how often `syncWindowFromTabGroup()` runs and how often it’s a no-op.
- Add repeatable “large workspace” scenarios (300–1000 tabs) via Playwright/manual scripts and record baselines.
- Add performance budgets/alerts (simple thresholds) so regressions are caught early.

**Exit criteria:** a repeatable benchmark run exists, produces comparable numbers, and catches obvious regressions.

---

## 10) Future: workspace notes + split view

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

_Add new entries above this line._
