# Ojala Operations Architecture

The application is being revised into a **role-aware operations system** with one unified Ojalá brand experience and two operational layers. Employees authenticated with the standard user role will enter through a focused **staff portal** containing only simple action-driven inputs, while owners and managers authenticated with the admin role will access a broader **management workspace** for reporting, checklist maintenance, inventory oversight, and operational review.

## Experience model

| Audience | Role | Primary experience | Core actions |
| --- | --- | --- | --- |
| Employees | `user` | Focused staff portal | Submit Opening, Closing, End-of-Day, and inventory count updates through direct task links |
| Owners / Managers | `admin` | Analytics and configuration workspace | Review reporting, inspect notes, manage inventory structure, and add or remove checklist questions over time |

## Revised checklist philosophy

The Opening and Closing workflows are no longer primarily open-ended text forms. They are being redesigned as **accountability-driven checklists** built around definitive confirmations. Each required action is presented as a yes-or-no or completed-or-not-completed control so the submission records whether the employee explicitly verified the task. When a negative or exception state is selected, the interface will reveal a follow-up detail field so the employee must explain the issue.

## Checklist structure model

| Checklist | Structure | Example behavior |
| --- | --- | --- |
| Ojalá Opening Checklist | Section-based yes/no confirmations plus a few required numeric or short-answer fields | If a freezer check is marked negative, the form prompts for issue details before submission |
| Ojalá Closing Checklist | Section-based yes/no confirmations plus cash total and issue notes | If cash does not match the system, the employee must provide clarifying notes |
| End-of-Day Report | Numeric and note-based operational reporting | Sales and cup counts remain structured inputs with fixed labels |

## Opening checklist baseline

The initial Opening checklist will include **Equipment**, **Cleanliness**, **Setup**, **Cash**, and **Final** sections, plus an **Employee Preparation** area so the employee explicitly confirms presentation and uniform readiness. The baseline question set will include the user-provided items such as freezer status, display stocking, gelato texture checks, machines running properly, cleanliness confirmations, setup stocking checks, starting cash, cash correctness, and store-ready confirmation.

## Closing checklist baseline

The initial Closing checklist will include **Money**, **Cleaning**, **Product**, and **Final** sections. The baseline question set will include the user-provided items such as cash total counted, whether the total matches the system, counters cleaned, floors cleaned, utensils washed, trash taken out, gelato stored properly, freezers closed and working, and store closed properly, along with issue notes.

## Manager-controlled checklist editing

Checklist questions must be **editable from the manager side** so the owner can evolve the operating standard over time. The management experience will support adding questions, removing questions, assigning each question to a checklist and section, and marking whether the question needs a follow-up detail field when the answer indicates a problem. This allows the checklists to become stricter as recurring staff omissions are discovered.

## Core data model direction

| Data area | Purpose | Direction |
| --- | --- | --- |
| Checklist templates | Stores editable checklist definitions | New structure for checklist type, section, prompt, answer style, display order, and conditional follow-up rules |
| Checklist responses | Stores employee answers to each required question | New structure for linking one submission to many question-level answers |
| End-of-day reports | Stores structured sales and notes | Keep current structured reporting model |
| Inventory items | Stores tracked inventory and par levels | Keep current inventory base, while allowing employee count updates and manager configuration |

## Routing approach

| Route | Audience | Purpose |
| --- | --- | --- |
| `/` | Public / signed-in users | Branded Ojalá access hub tied visually to the main customer site |
| `/portal` | Employees | Staff-only direct inputs for Opening, Closing, End-of-Day, and inventory counts |
| `/dashboard` | Owners / managers | Reporting, analytics, inventory management, and checklist maintenance |

## Notification model

Every successful form submission will continue to trigger an owner notification summarizing the submission type, date, staff member, and relevant operational context. As checklist questions become more structured, the notification layer can evolve to highlight failed confirmations or unresolved issues with greater precision.

## Deferred POS integration

Barrett's 2026-09-30 direction keeps POS development after real production count
verification, 5–7 comparable pilot days and production tenant isolation. The
existing Shopify reconciliation helper and proposed store POS metadata are the
starting points. See [the deferred POS note](notes/pos-phase3-deferred-2026-09-30.md)
for scope, reuse, future import boundaries and the current evidence gap. This is
planning documentation; it does not authorize or implement Phase 3.

## Native evidence reception and administrative cancellation

Native inbox reception is separate from legacy ledger finalization. The SQLite client may perform a first conditional create after a 5xx pre-receipt failure only when the revision has never been dispatched; dispatched/uncertain revisions keep exact-receipt reconciliation and bounded retry rules. Server errors retain allowlisted storage stage/status without forwarding provider bodies.

Historical cancellation is a terminal, audited alternative to releasing an unknown SQL operation. It preserves original ledger bytes and SQL row in verified immutable private backup, then conditionally changes only the server-owned fence marker. It keeps `sqlOutcome=indeterminate` and quarantines legacy finalization for the cancelled day; inbox admission remains independent. Native SQL mutations recheck exact fence ownership after locking their SQL row. Cancellation execution requires an authorized admin and explicit draining of legacy writers, not an assumption based on deployment success.

The migrated runtime runs the existing Express/Vite development command on port 3000 under platform management, with deferred analysis disabled only in Preview. The production container compiles the same Vite/esbuild scripts and starts `dist/index.js`; no startup migration or auxiliary Beelink process is introduced.

## Durable processing of new inbox photos

A server-owned `nativeInboxTask` is persisted inside the existing event's `analysisEvidenceJson` in the same conditional SQL update that attaches the verified private JPEG. Its identity binds store/event, image hash, exact source and capture metadata hash. No schema migration or historical backfill is required. Replay reads the existing row and task without uploading or enrolling the image again.

`POST /api/scheduled/native-inbox-analysis` is invoked by the platform-owned Heartbeat scheduler, not by a browser or an in-process timer. The callback verifies the platform HS256 ticket, expiry and project, introspects its `taskUid`, and loads an immutable private application schedule-registration record by that identity. The record defines the business scope as explicit new inbox tasks in active stores; untrusted body IDs never select a store or event. Registration follows confirmed publication and uses a five-minute UTC schedule.

The bounded worker claims exact unreviewed rows with SQL leases, verifies the stored original and current store zone, and keeps retries/results in that same row. It preserves concurrent human decisions and annotations, excludes historical inbox without a task and all native-local/legacy finalizers, and keeps ambiguous or unavailable sizes unknown. UI processing states are separate from human review and physical deliveries; the existing manual/POS comparison retains its own evidence and coverage requirements.

## Camera detector inbox read model

`dashboard.localCupLedger` selects the latest confirmed inbox snapshot before falling back to the legacy daily ledger. A separate private metadata index binds authenticated store, device, business date, monotonic sequence, exact document SHA-256 and original receipt time to an immutable inbox revision. Conditional origin create/CAS and independent readback protect this index; it has no SQL, photo, analysis or legacy-fence authority. The ingestion endpoint updates it after verified revision admission, while dashboard reads remain read-only and never concatenate overlapping snapshots. Existing unindexed confirmed revisions can be registered by their exact scope and hash without reimporting records.

The detector panel identifies inbox versus legacy, keeps unavailable distinct from an absent index, and displays server last-read time separately from original receivedAt using the store timezone. Unknown detector rows remain visible independently from the usable-only size breakdown; the existing physical/manual/POS comparison keeps its independent source requirements.

Real `visible-cups.jsonl` entries contain observed_at, visible_cups and labels, but no track identity or physical-delivery evidence. A separate private `visible-cup-readings` document per authenticated store/device/local day preserves source lines and hashes. CAS append deduplicates by device/observation timestamp and rejects conflicting content; no observation IDs for individual cups are fabricated. Credential-scoped ingestion and independent receipt reads serve a dedicated read-only panel inside Camera. The one-shot Beelink helper uses the existing private credential/origin and a durable uncertain marker; it does not introduce a daemon, change installed configuration, sum scenes or modify native inbox/legacy objects. No auxiliary Beelink process runs in WebDev.

The visible-scene panel projects only the most recent scene for its prominent total and size breakdown; unclassified cups remain part of that total. The complete dated scene history remains separate from cumulative tracks, physical deliveries and sales. Conditional write confirmation accepts either exact candidate bytes or a validated strict append that preserves every candidate row and its original identity, raw source/hash and receivedAt. Uncertain writes and transient post-write failures are reconciled by bounded independent reads, not blind repeated writes.

Optional glass and camera dashboard readers expose available/absent/unavailable status after administrative authorization. Only an adapter object-404 establishes absence; signer failures, object-403, integrity failures and retained holds stay non-numeric unavailable states with allowlisted diagnostics. The native machine receipt contracts remain unchanged, and comparison consumers check availability before reading counters. No storage ACL, credentials, legacy fences, SQL schema or production data are changed by this read-model correction.

All active cup-read consumers use the shared `LIVE_CAMERA_QUERY_OPTIONS` with a 1,000ms interval, background polling, focus/reconnect recovery and no immediate retry amplification. The manager keeps role and visible-route gates; its daily snapshot polls in Overview, inventory/reconciliation and History/Analysis, and saved submission history polls while History/Analysis is visible. This removes the old Overview-only daily gate and divergent5/15second panel intervals. Query keys preserve store/session and selected-day isolation, and existing TanStack Query in-flight deduplication prevents overlapping reads of the same key. Manual drafts and original expected revisions are not reset by refreshed saved records; no automatic submission is introduced. Explicit administrative fence diagnostics remain on-demand. One-second polling is a requested read cadence, not a guarantee of detector capture, classification, device transmission, server latency or browser scheduling.

Beelink provisional pickups retain the existing `ojala_beelink_pickup_readings_v1` private tenant-scoped receiver and `provisional_local_pickups` authority. Its panel polls the same shared policy, without changing sender installation/cadence or converting provisional events into sales, certified physical counts, or visible-scene totals.

## Compact camera and directed provisional crossings

The Overview mounts one compact camera workspace above the preserved expandable detector/glass detail. Two stable cards project latest visible-scene totals and cumulative confirmed provisional crossing IDs independently. The compact reader reuses the existing authenticated full-day queries; presentation pagination does not truncate the daily totals or change the machine protocol. Original source-prefixed row keys, reserved status slots, fixed scrolling regions and a visible-row anchor keep background polling from remounting rows, resetting focus or shifting an expanded history. All dated cached values remain explicitly stale on read failure rather than becoming zero.

Local crossing eligibility is independent of size classification: cardboard and glass objects with trustworthy object identity may produce a staff-to-customer crossing even when size remains unknown. Directed geometry, hysteresis, multiple actual observations and continuity are prerequisites; static or reverse movement cannot produce an event. Local persistent tracking and the immutable crossing queue survive restarts. The existing daily pickup receiver merges exact IDs and verifies durable readback; uncertain sends first reconcile the same identities before another dispatch. No camera process, live device configuration, production record or historical hold is changed merely by publishing this source code. Integration and physical acceptance on the actual Beelink require its existing observer source, explicit directed geometry and authorized device access.

`useSettledQueryView` is a scope-bound display cache for manual shift counts and visible/compact camera panels. A background retry with no data may temporarily put TanStack Query back into pending; the displayed last settled result/error remains unchanged until the next settled response. Scope changes discard the prior display cache. Manual inputs and fixed status/total slots remain mounted, while background fetching no longer alternates visible update labels. Query keys, 1,000ms polling, auth, mutation revisions and backend persistence are unchanged; permission errors still prevent manual submission.

Pickup write confirmation reconciles an acknowledged or uncertain PUT with at most three independent GETs, separate from the CAS retry budget. Each confirmation verifies the complete candidate event union and candidate observation time; legitimate strict appends remain valid, but lost or changed prior events never produce an ACK. Only definite CAS rejection permits another write candidate. Machine routes preserve their DTOs and use fixed messages plus allowlisted diagnostics.

Optional visible/pickup administrative reads return scoped unavailable metadata instead of throwing repeated polling errors. `selectConfirmedCameraData` rejects that metadata inside the observer, leaving the global query cache successful and preserving the last selected result through `useSettledQueryView`. Real null absence and observed zero remain distinct. No storage URLs, ACLs, credentials, schema, native holds or Beelink installation change.

`useConfirmedCameraQueryView` checks retained selected data against current session store/device/day before the display cache. Actual `FORBIDDEN`/`UNAUTHORIZED` failures in `failureReason` take priority over a retained selection error and clear visible private data; the denial remains through background retries until authorized success or a scope change. Global query-cache authorization/network errors are not suppressed. The three camera consumers reuse the same session cache and scope rules.
