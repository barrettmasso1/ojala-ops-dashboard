# Native historical photo zone-snapshot rebind

This narrowly scoped repair changes an already-bound native photo's **server zone snapshot**, not its original capture or validation decision. It is available only through an authenticated `adminProcedure` session whose `ctx.user.storeId` is **1**. Administrator attribution comes from `ctx.user.id`. There is no machine-credential repair endpoint, caller-selected tenant, polygon, proof, image upload, or approval.

## API

`storeAdmin.previewNativeHistoricalPhotoZoneRebind` is a read-only mutation accepting:

```json
{"deviceId":"<original ledger device UUID>","eventIds":[1200013,1200021,1230003]}
```

The list must contain 1–25 distinct positive IDs. For each tenant-scoped raw event row, the server derives the observation ID from the exact `native_local_cv_only_v1:<observationId>` source and derives the business date from the row. It rereads that observation through `PlatformLocalLedgerStore` and validates it against the configured active handoff zone. Response:

```text
{ protocol: "ojala_native_historical_zone_rebind_v1", storeId: 1,
  items: [
    { eventId, status: "eligible" | "already_repaired",
      originalSnapshot: { zoneId, geometryVersion, normalizedSha256 },
      target: { zoneId, geometryVersion, normalizedSha256, fingerprint, points },
      commitInput: <eligible only; otherwise null>, receipt, audit },
    { eventId, status: "blocked", blockerCode }
  ] }
```

`already_repaired` means the stored snapshot already exactly equals the configured target; it does not claim a historical repair audit exists or that the photo is finalized. Blockers are stable server-owned codes, not raw database/storage errors or original metadata.

`storeAdmin.commitNativeHistoricalPhotoZoneRebind` accepts an eligible item's `commitInput` verbatim:

```text
{ eventId, deviceId, businessDate, observationId,
  expectedRowFingerprint, expectedActiveZoneFingerprint,
  expectedActiveZoneVersion }
```

The row fingerprint covers **every raw event schema column**, including original metadata strings, zone snapshot strings, source, capture/storage timestamps, image identity, analysis/retry/lease state, both human review markers, and unprojected description/review JSON. The active-zone fingerprint covers its exact stored geometry, version, tenant/camera/zone/active state and timestamps. Hashes are expectations for CAS, not substitutes for authentication or proof.

Successful commit returns:

```text
{ protocol, disposition: "rebound" | "already_repaired", eventId,
  rowFingerprint, target, receipt, audit }
```

The native receipt retains exact original event/observation/source/image/capture identity and remains `pending_review`, attempts zero. Rebinding **does not finalize**. Any later finalization uses the existing separately credential-authenticated native proof endpoint and must independently pass its guards. No generative model is invoked and no physical deliveries, counts, sales, inventory or revenue are created.

## Fail-closed eligibility and atomicity

The row must be native, already bound to a valid snapshot, JPEG-backed, `pending_review`, attempts **0**, with both human review markers **null**, no live analysis lease, and no nonempty lease token (including whitespace or expired-owner tokens). Existing human notes/description annotations are preserved and included in CAS, never interpreted as repair permission. Other existing analysis evidence is rejected rather than overwritten.

Original normalization proof is revalidated from the persisted capture audit: original sidecar bytes/hash, original canonical zone bytes/hash and meaning, dimensions, image/event/capture identity, and unchanged original polygon. The normalized **original** capture polygon must equal the independently configured active target. The existing `buildNativeAutomaticValidationProof` checks are reused against a candidate snapshot **only in memory**. Nothing changes capture JSON to manufacture agreement.

Every commit/retry rereads the authoritative ledger before entering a database transaction. The transaction locks the active zone **first**, then the tenant/event row with `SELECT ... FOR UPDATE`, compares exact preview fingerprints, rechecks proof/eligibility, updates snapshot plus audit, and reads back the same raw row. The row and active-zone locks remain held through audit and readback. Zone-save/review/finalizer writes serialize on the same InnoDB records. Missing rows, missing zones, stale expectations, bad proof, failed write or exact-readback mismatch reject; transactional errors roll back snapshot and audit together.

Only `zoneId`, `zoneGeometryVersion`, `zoneGeometryJson`, and the dedicated `analysisEvidenceJson` audit bookkeeping change. `updatedAt` is explicitly set to its original value to suppress MySQL's automatic timestamp change. Capture metadata/normalization audit, source detail, image key/hash/MIME, original timestamps, native receipt identity, all human fields, analysis decisions/attempts, analysis reason/model/signals, leases/retries/errors and every count stay unchanged.

A lost-response retry returns `already_repaired` without another write only when the audit's last operation matches the original row fingerprint and active-zone fingerprint and all preserved state, including `updatedAt`, is still exact. A new preview of an already-targeted row is read-only. A later human decision or analysis attempt blocks rebind, including retries; it must not be reset to make a retry succeed. The owner interface should reconcile uncertainty with a fresh preview/readback, not blindly retry.

## Durable audit without a migration

There is **no semantically suitable existing audit table**: `submissionHistoryEntries` is restricted to opening/closing/inventory and its existing replacement paths can delete entries. Reusing it would mislabel operational submissions and risk audit loss. No schema migration or original metadata/source change is introduced.

While attempts are zero, `analysisEvidenceJson` contains exactly:

```text
{ historicalZoneRebindAudit: {
    protocol, eventId, storeId: 1, deviceId, businessDate, observationId,
    sourceEventId, imageSha256, immutableFingerprint,
    entries: [{ administratorUserId, reboundAt, expectedRowFingerprint,
      preservedStateFingerprint, activeZoneFingerprint,
      before: { zoneId, geometryVersion, geometryJson, normalizedSha256 },
      after:  { zoneId, geometryVersion, geometryJson, normalizedSha256 } }]
} }
```

Audit schema and pending envelope are strict. Geometry hashes are recomputed, capture identity and immutable fingerprint are bound to the row, and successive entries must be continuous. Audit is bounded to 25 entries/60 KB; exhaustion blocks rather than discarding history. The immutable fingerprint excludes review/analysis/snapshot state so the audit remains valid after genuine later decisions, but includes capture metadata, capture/receipt timestamps and native image/source/event identity.

Native proof schema gains exactly one **optional, strict** `historicalZoneRebindAudit` property; old proofs remain unchanged and valid. The existing native finalizer now receives the exact server-reread source row, locks/rereads it, compares the full raw-state fingerprint (snapshot/audit/lease/review included), validates and merges the stored audit into its server-built proof, then reads back before releasing the lock. A stale proof cannot finalize after repair, review, image or bookkeeping changes. Existing native receipts expose the validated audit both while pending and after automatic or terminal manager decisions. Existing manager-review writes do not touch analysis evidence. The audit is not a standalone tamper-proof audit service; it depends on application/database access controls and existing durable event-row storage.

## Verification and execution boundaries

Synthetic focal tests cover preview/no writes, exact field preservation, attributable audit, idempotence, stale row/zone, tenant/identity mismatch, original normalization/geometry mismatch, reviews/attempts/leases, rollback/readback, durable audit through existing native finalization and terminal receipts, strict schemas, and no upload or generative AI. MySQL and ledger/storage services are mocked; transaction serialization is verified at code/adapter-contract level, not by a live database concurrency experiment.

Development of this feature does not imply any historical photo was repaired. Genuine admin authentication, configured-zone readback, real original ledger proof and live transaction/readback are still required before execution. No database, network, publication, Git commit or deployment was performed by the server implementation task.
