import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { FrigateHandoffVisualEvent } from "../drizzle/schema";
import { DEFAULT_OJALA_DEVICE, hashText, inspectStoredLedger, ledgerStorageKey, localLedgerFenceSchema } from "./localCupLedger";
import { requireLocalLedgerObjectFenceCapabilities, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";
import { NATIVE_REBIND_ROW_COLUMNS, nativeRebindRowFingerprint } from "./nativeHistoricalZoneAudit";

export const NATIVE_FENCE_CANCELLATION_PROTOCOL = "ojala_native_fence_cancellation_v1";
export const NATIVE_FENCE_CANCELLATION_ALLOWLIST = Object.freeze([
  { businessDate: "2026-12-05", token: "2b3ba9ce-c036-4f96-bd8e-fde21a6f0824", eventId: 1230056 },
  { businessDate: "2026-12-06", token: "d23345e2-70ae-4933-8e97-0e364a28b2bf", eventId: 1230057 },
  { businessDate: "2026-12-07", token: "1bcee2be-a483-41b4-ba83-92c9ee56fd3a", eventId: 1230058 },
  { businessDate: "2026-12-08", token: "9608f195-caac-4958-8b98-9977341143c2", eventId: 1230059 },
  { businessDate: "2026-12-09", token: "7ebff228-9c64-488c-8429-43ebabf826aa", eventId: 1230060 },
].map(value => Object.freeze(value)));
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const etag = z.string().max(1024).regex(/^"[\x21\x23-\x7e\x80-\xff]+"$/);
export const nativeFenceCancellationPreviewInput = z.object({
  deviceId: z.literal(DEFAULT_OJALA_DEVICE), businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  token: z.string().uuid(), eventId: z.number().int().positive(),
}).strict();
export const nativeFenceCancellationCommitInput = nativeFenceCancellationPreviewInput.extend({
  cancellationId: z.string().uuid(), cancelledAt: z.iso.datetime(),
  expectedLedgerEtag: etag, expectedLedgerSha256: sha, expectedRowFingerprint: sha,
  backupSha256: sha, backupKey: z.string().max(250),
  confirmIndeterminate: z.literal(true), legacyWritersDrained: z.literal(true),
}).strict();
export type NativeFenceCancellationInput = z.infer<typeof nativeFenceCancellationCommitInput>;
export type NativeFenceCancellationActor = { id: number; storeId: number; role: string };
export interface NativeFenceCancellationRows {
  read(eventId: number, storeId: number): Promise<FrigateHandoffVisualEvent | null>;
  /** Adapter must SELECT the same native photo row FOR UPDATE in a transaction.
   * This interface intentionally has NO SQL write methods. */
  withLockedRow<T>(eventId: number, storeId: number, fn: (row: FrigateHandoffVisualEvent | null) => Promise<T>): Promise<T>;
}
export type NativeFenceCancellationDeps = {
  ledger: LocalLedgerBlobStore; backup: LocalLedgerBlobStore; rows: NativeFenceCancellationRows; timeZone: string;
};
/** Confirmed by scoped SELECT + GET. Preparation ONLY; deliberately NOT part
 * of NATIVE_FENCE_CANCELLATION_ALLOWLIST and cannot pass the commit guard. */
export const NATIVE_FENCE_ADDITIONAL_PREPARATION = Object.freeze({
  deviceId: DEFAULT_OJALA_DEVICE, businessDate: "2026-12-10",
  token: "389b618e-4f68-4fbf-8f9d-4c213bf6edbc", eventId: 1230061,
});
export const nativeFenceAdditionalPreviewInput = z.object({ eventId: z.literal(1230061) }).strict();
export function requireNativeFenceCancellationAdministrator(actor: NativeFenceCancellationActor) {
  if (actor.role !== "admin" || !Number.isSafeInteger(actor.id) || actor.id < 1) throw Error("native_cancellation_admin_required");
  if (actor.storeId !== 1) throw Error("native_cancellation_tenant_not_allowed");
}
export function requireNativeFenceCancellationScope(actor: NativeFenceCancellationActor, input: z.infer<typeof nativeFenceCancellationPreviewInput>) {
  requireNativeFenceCancellationAdministrator(actor);
  nativeFenceCancellationPreviewInput.parse({ deviceId: input.deviceId, businessDate: input.businessDate, token: input.token, eventId: input.eventId });
  if (!NATIVE_FENCE_CANCELLATION_ALLOWLIST.some(v => v.token === input.token && v.businessDate === input.businessDate && v.eventId === input.eventId))
    throw Error("native_cancellation_not_allowlisted");
}
function inspect(actual: BlobRead, actor: NativeFenceCancellationActor, input: z.infer<typeof nativeFenceCancellationPreviewInput>, timeZone: string) {
  etag.parse(actual.etag);
  const checked = inspectStoredLedger(JSON.parse(actual.text), actor.storeId, input.deviceId, input.businessDate, timeZone);
  const fence = checked.stored.serverFence;
  if (!fence || fence.token !== input.token || fence.eventId !== input.eventId || fence.purpose !== "native_evidence_finalize")
    throw Error("native_cancellation_fence_identity_mismatch");
  return { ...checked, fence };
}
function validateRow(row: FrigateHandoffVisualEvent | null, input: z.infer<typeof nativeFenceCancellationPreviewInput>, observationId: string, sourceEventId: string) {
  if (!row || row.id !== input.eventId || row.storeId !== 1 || row.businessDate !== input.businessDate
      || row.cameraName !== "handoff" || row.cupEventId !== sourceEventId
      || observationId !== hashText(input.deviceId + "/handoff/" + row.cupEventId)
      || row.sourceDetail !== `native_local_cv_only_v1:${observationId}` || row.evidenceOrigin !== "verified_snapshot"
      || !row.imageKey || !row.imageSha256 || !row.captureMetadataJson)
    throw Error("native_cancellation_row_identity_mismatch");
  if (row.analysisStatus !== "pending_review" || row.analysisAttempts !== 0 || row.analysisEvidenceJson !== null
      || row.reviewedAt !== null || row.reviewedByUserId !== null
      || (row.reviewNotes !== null && row.reviewNotes !== "")
      || row.analysisLeaseUntil !== null || (row.analysisLeaseToken !== null && row.analysisLeaseToken !== ""))
    throw Error("native_cancellation_row_not_pristine_pending");
  return nativeRebindRowFingerprint(row);
}
function backupDocument(actual: BlobRead, row: FrigateHandoffVisualEvent, token: string) {
  // Deterministic across previews/actors/operation IDs. Existing backup is also
  // a durable one-shot reservation: an uncertain attempt must NEVER redispatch.
  const rowSnapshot = NATIVE_REBIND_ROW_COLUMNS.map(key => [key, row[key] instanceof Date ? (row[key] as Date).toISOString() : row[key]]);
  const text = JSON.stringify({ protocol: NATIVE_FENCE_CANCELLATION_PROTOCOL, storeId: 1, token,
    ledgerEtag: actual.etag, ledgerBytesBase64: Buffer.from(actual.text, "utf8").toString("base64"), rowSnapshot });
  const backupSha256 = hashText(text);
  return { text, backupSha256, backupKey: `private/native-fence-cancellations/v1/store-1/${token}/${backupSha256}.json` };
}
function operationHash(actor: NativeFenceCancellationActor, input: NativeFenceCancellationInput) {
  // Parsed input field order is canonical and includes both explicit declarations.
  return hashText(JSON.stringify([actor.id, actor.storeId, nativeFenceCancellationCommitInput.parse(input)]));
}
function metadata(input: NativeFenceCancellationInput, disposition: "cancelled" | "already_cancelled" | "unknown") {
  return { protocol: NATIVE_FENCE_CANCELLATION_PROTOCOL, disposition, sqlOutcome: "indeterminate" as const,
    state: disposition === "unknown" ? "unknown" as const : "cancelled" as const,
    storeId: 1, eventId: input.eventId, businessDate: input.businessDate, fenceToken: input.token,
    cancellationId: input.cancellationId, backupSha256: input.backupSha256, backupKey: input.backupKey,
    retryable: false, terminalLegacyDayQuarantine: true,
    legacyWritersDrainedDeclaration: true, legacyWritersDrainedVerifiedBySystem: false,
    sqlWritesPerformed: false, committedSqlClaimed: false, released: false };
}
export async function previewNativeFenceCancellation(actor: NativeFenceCancellationActor, raw: unknown, deps: NativeFenceCancellationDeps) {
  requireNativeFenceCancellationAdministrator(actor);
  const input = nativeFenceCancellationPreviewInput.parse(raw); requireNativeFenceCancellationScope(actor, input);
  return previewExactNativeFenceCancellation(actor, input, deps);
}
export async function previewAdditionalNativeFenceCancellation(actor: NativeFenceCancellationActor, raw: unknown, deps: NativeFenceCancellationDeps) {
  requireNativeFenceCancellationAdministrator(actor);
  nativeFenceAdditionalPreviewInput.parse(raw);
  const preview = await previewExactNativeFenceCancellation(actor, NATIVE_FENCE_ADDITIONAL_PREPARATION, deps);
  return { ...preview, draftExecuteAllowed: false as const, commitBlocked: true as const,
    commitBlockedReason: "native_cancellation_preparation_only" as const };
}
async function previewExactNativeFenceCancellation(actor: NativeFenceCancellationActor, input: z.infer<typeof nativeFenceCancellationPreviewInput>, deps: NativeFenceCancellationDeps) {
  requireLocalLedgerObjectFenceCapabilities(deps.ledger); requireLocalLedgerObjectFenceCapabilities(deps.backup);
  const row = await deps.rows.read(input.eventId, actor.storeId);
  const actual = await deps.ledger.read(ledgerStorageKey(actor.storeId, input.deviceId, input.businessDate));
  if (!actual) throw Error("native_cancellation_ledger_required");
  const checked = inspect(actual, actor, input, deps.timeZone);
  if (checked.fence.state !== "held") throw Error("native_cancellation_requires_held");
  const observation = checked.parsed.observations.find(o => o.observationId === checked.fence.version.observationId);
  if (!observation) throw Error("native_cancellation_observation_required");
  const expectedRowFingerprint = validateRow(row, input, observation.observationId, observation.sourceEventId);
  if (row!.imageSha256 !== observation.sameFrameEvidence?.imageSha256) throw Error("native_cancellation_image_identity_mismatch");
  const backup = backupDocument(actual, row!, input.token);
  const commitInput = nativeFenceCancellationCommitInput.parse({ ...input, cancellationId: randomUUID(), cancelledAt: new Date().toISOString(),
    expectedLedgerEtag: actual.etag, expectedLedgerSha256: hashText(actual.text), expectedRowFingerprint,
    backupSha256: backup.backupSha256, backupKey: backup.backupKey, confirmIndeterminate: true, legacyWritersDrained: true });
  return { protocol: NATIVE_FENCE_CANCELLATION_PROTOCOL, status: "preview" as const, storeId: actor.storeId,
    expectedLedgerEtag: actual.etag, expectedLedgerSha256: hashText(actual.text), expectedRowFingerprint,
    backupSha256: backup.backupSha256, backupKey: backup.backupKey, commitInput,
    requiresExplicitOperationalDeclaration: "legacyWritersDrained=true is an operator assertion, NOT verified by the system",
    sqlOutcome: "indeterminate" as const, backupWritten: false, retryable: false };
}
export async function commitNativeFenceCancellation(actor: NativeFenceCancellationActor, raw: unknown, deps: NativeFenceCancellationDeps) {
  requireNativeFenceCancellationAdministrator(actor);
  const input = nativeFenceCancellationCommitInput.parse(raw); requireNativeFenceCancellationScope(actor, input);
  requireLocalLedgerObjectFenceCapabilities(deps.ledger); requireLocalLedgerObjectFenceCapabilities(deps.backup);
  const key = ledgerStorageKey(actor.storeId, input.deviceId, input.businessDate);
  let dispatched = false;
  try {
    return await deps.rows.withLockedRow(input.eventId, actor.storeId, async row => {
      const actual = await deps.ledger.read(key);
      if (!actual) throw Error("native_cancellation_ledger_required");
      const checked = inspect(actual, actor, input, deps.timeZone);
      const operationSha256 = operationHash(actor, input);
      if (checked.fence.state === "cancelled") {
        const audit = checked.fence.cancellation;
        if (audit.operationSha256 !== operationSha256 || audit.cancellationId !== input.cancellationId
            || audit.actor.userId !== actor.id) throw Error("native_cancellation_different_operation");
        const savedBackup = await deps.backup.read(audit.backupKey);
        if (!savedBackup || hashText(savedBackup.text) !== audit.backupSha256 || !etag.safeParse(savedBackup.etag).success)
          return metadata(input, "unknown");
        return metadata(input, "already_cancelled"); // Strictly read-only recovery.
      }
      if (checked.fence.state !== "held") throw Error("native_cancellation_requires_held");
      if (actual.etag !== input.expectedLedgerEtag || hashText(actual.text) !== input.expectedLedgerSha256)
        throw Error("native_cancellation_stale_ledger");
      const observation = checked.parsed.observations.find(o => o.observationId === checked.fence.version.observationId);
      if (!observation) throw Error("native_cancellation_observation_required");
      const fingerprint = validateRow(row, input, observation.observationId, observation.sourceEventId);
      if (fingerprint !== input.expectedRowFingerprint) throw Error("native_cancellation_stale_row");
      if (row!.imageSha256 !== observation.sameFrameEvidence?.imageSha256) throw Error("native_cancellation_image_identity_mismatch");
      const backup = backupDocument(actual, row!, input.token);
      if (backup.backupSha256 !== input.backupSha256 || backup.backupKey !== input.backupKey)
        throw Error("native_cancellation_backup_binding_mismatch");
      // Creation FIRST: a private nonexistent key can return GET 403, not 404.
      // Only ACK200+strongETag from this conditional CREATE and exact readback
      // authorize ledger CAS. Existing backup/unknown ACK NEVER authorizes it.
      dispatched = true;
      try {
        await deps.backup.compareAndPut(backup.backupKey, backup.text, null);
        const saved = await deps.backup.read(backup.backupKey);
        if (!saved || saved.text !== backup.text || !etag.safeParse(saved.etag).success) return metadata(input, "unknown");
        const fence = localLedgerFenceSchema.parse({ ...checked.fence, state: "cancelled", sqlOutcome: "indeterminate",
          cancellation: { actor: { userId: actor.id, storeId: 1, role: "admin" }, cancelledAt: new Date().toISOString(), requestedAt: input.cancelledAt,
            cancellationId: input.cancellationId, expectedRowFingerprint: fingerprint,
            expectedLedgerEtag: input.expectedLedgerEtag, expectedLedgerSha256: input.expectedLedgerSha256,
            backupSha256: backup.backupSha256, backupKey: backup.backupKey, operationSha256,
            confirmIndeterminate: true, legacyWritersDrained: true, legacyWritersDrainedVerifiedBySystem: false } });
        const text = JSON.stringify({ ...checked.stored, serverFence: fence });
        await deps.ledger.compareAndPut(key, text, actual.etag);
        const savedLedger = await deps.ledger.read(key);
        if (!savedLedger || savedLedger.text !== text || savedLedger.etag === actual.etag || !etag.safeParse(savedLedger.etag).success)
          return metadata(input, "unknown");
        return metadata(input, "cancelled");
      } catch {
        // Neither timeout, conflict nor a subsequent GET grants redispatch.
        return metadata(input, "unknown");
      }
    });
  } catch (error) {
    // Transaction acknowledgement may itself be lost after object dispatch.
    if (dispatched) return metadata(input, "unknown");
    throw error;
  }
}
