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
  - Identify which Yjs updates currently trigger full-workspace rematerialization.
  - Add a coalescing layer so a burst of updates yields at most one materialize pass per workspace tick.
  - Split materialization by entity scope where practical:
    - workspace metadata
    - group list/order
    - tabs within one group
    - history/search-derived data
  - Preferred end state: make `materializeWorkspaceOnce()` incremental instead of full-workspace every time.
  - Acceptable intermediate state: full rematerialization still exists, but is batched/coalesced enough that bursts do not thrash Dexie/UI.

- Step 4: Deduplicate browser apply scheduling
  - Trace every path that can schedule an “apply” pass:
    - runtime messaging
    - `BroadcastChannel`
    - local materializer invalidation
    - startup/reconnect hooks
  - Introduce one per-workspace/per-group scheduler or token so the same logical change only queues one apply pass.
  - Make repeated schedule requests collapse into the already-pending apply.
  - Acceptance target: one logical state change results in at most one apply execution unless new state arrives mid-run.

- Step 5: Optimize browser tab apply matching and execution
  - Replace repeated O(n²) URL matching with prebuilt lookup maps where needed.
  - Reduce broad `tabs.query()` usage:
    - use narrower queries when window/group scope is already known
    - avoid repeated full-browser scans inside one apply pass
  - Batch operations where browser APIs allow it:
    - moves
    - creates
    - removals/cleanup
  - Add “tab storm” protection for large restores/opens:
    - batch creates
    - optionally open in chunks / gradually
    - prefer discarded/lazy-open behavior where browser support is good enough
  - Acceptance target: large restores should avoid runaway API churn and remain responsive.

- Step 6: Fix Dexie hot paths revealed by profiling
  - Find hot-path `Table.filter` and `.sortBy("position")` calls in sync/materializer/UI flows.
  - Replace only the expensive ones with indexed queries first.
  - Likely indexes to add:
    - `[workspaceId+position]`
    - `[groupId+position]`
    - compound indexes used by common stats/list views
  - Re-check write costs after each index addition so index maintenance does not outweigh the gain.
  - Move history-retention pruning off the critical write path.

- Step 7: Reduce UI/query churn
  - Identify N+1 stats/count queries in workspace/group views.
  - Cache or precompute counts during materialization where that reduces repeated reads.
  - Otherwise switch to batched/indexed queries instead of per-entity fan-out.
  - Scope invalidation more narrowly so unrelated hooks/components do not re-run on every change.
  - Acceptance target: editing one group should not cause broad workspace-wide query churn unless the view truly depends on it.

- Step 8: Improve server-side write/bootstrap efficiency
  - Verify how often the server rewrites full doc state vs appending incremental updates.
  - Shift toward incremental update persistence plus periodic checkpoints.
  - Add payload compression only where measurements show a material win.
  - Optimize bootstrap/catch-up to use Yjs state vectors / diff-based responses so clients receive only missing state.
  - Acceptance target: reconnect/bootstrap cost should grow with missing state, not total workspace size.

- Step 9: Lock in regression coverage for the wins
  - Add stress scenarios that exercise:
    - repeated small live edits
    - reorder bursts
    - large restore/open flows
    - reconnect/bootstrap with partially up-to-date clients
  - Keep the Phase 4B instrumentation available so Phase 4C changes can be compared before/after.
  - Promote the most useful measurements into perf assertions or benchmark scripts where stable enough.

#### Phase 4D — Scaling work (defer unless measurement says it matters)

- Connect only to active workspaces (for example: selected workspace + workspaces with linked windows); keep inactive workspaces local-only until needed.
- Lazy-load/unload workspace docs and WebSocket providers so inactive workspaces do not consume memory/connections forever.
- Add doc compaction/checkpoint strategy if long-lived docs grow too large.
- Consider WebSocket multiplexing only if “one socket per workspace doc” becomes a measured bottleneck.
- Make reconcile increasingly incremental / event-driven, while keeping a periodic full resync as the safety net.

**Exit criteria:** no silent data loss on disconnect/restart; no self-reinforcing sync loops; startup/wake resync is reliable; linked windows converge predictably; repeatable stress tests exist for multi-profile sync and large workspaces; phase 4C decisions are justified by measurements; heavy use (hundreds of tabs) remains acceptable; performance work scales mostly with changes, not total tab count.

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

### 2026-04-22 — Phase 4C step 3 workspace materializer batching

- Reworked the Yjs workspace listeners so group metadata, tab entity changes, and per-group tab order changes now invalidate narrower materializer scopes instead of always forcing a full workspace rematerialization.
- Added a per-workspace invalidation/coalescing plan so bursts of Yjs updates collapse into one scheduled materialize pass while preserving the highest-priority update cause.
- Made workspace materialization incremental for tab data:
  - full group rematerialization still handles workspace group list/order changes
  - tab rematerialization can now target only the affected tab group(s)
- Extended diagnostics to record which workspace scopes were rematerialized during each scheduled/run pass.
- Verified with `pnpm typecheck`.


_Add new entries above this line._
