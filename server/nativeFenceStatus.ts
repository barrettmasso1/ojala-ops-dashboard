import { z } from "zod";
import {
  DEFAULT_OJALA_DEVICE,
  MAX_LOCAL_LEDGER_BYTES,
  hashText,
  inspectStoredLedger,
  ledgerStorageKey,
  type LocalLedgerFence,
} from "./localCupLedger";
import {
  LedgerStorageError,
  type BlobRead,
  type LocalLedgerBlobStore,
} from "./localCupLedgerStorage";
import {
  NATIVE_FENCE_CANCELLATION_PROTOCOL,
  requireNativeFenceCancellationAdministrator,
  type NativeFenceCancellationActor,
  type NativeFenceCancellationRows,
} from "./nativeFenceCancellation";
import { NATIVE_REBIND_ROW_COLUMNS } from "./nativeHistoricalZoneAudit";

export const nativeFenceStatusInput = z
  .object({ eventId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) })
  .strict();
export type NativeFenceStatus = {
  state:
    | "held"
    | "cancelled"
    | "released"
    | "none"
    | "unverifiable"
    | "not_legacy";
  sourceNative?: "legacy" | "no_legacy";
  matchesRequestedEvent?: boolean;
  fenceToken?: string;
  cancellationId: string | null;
  backup: {
    state: "readable_verified" | "unreadable" | "absent" | "not_applicable";
    sha256Verified?: boolean;
  };
  errorCode?: string;
};
/** Deliberately excludes CAS, SQL writes, transactions and row locking. No write
 * capability/freshness proof is needed: this reports a GET, never grants dispatch. */
export type NativeFenceStatusDeps = {
  ledger: Pick<LocalLedgerBlobStore, "read">;
  backup: Pick<LocalLedgerBlobStore, "read">;
  rows: Pick<NativeFenceCancellationRows, "read">;
  timeZone: string;
};
const strongEtag = z
  .string()
  .max(1024)
  .regex(/^"[\x21\x23-\x7e\x80-\xff]+"$/);
const snapshotValue = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const backupSchema = z
  .object({
    protocol: z.literal(NATIVE_FENCE_CANCELLATION_PROTOCOL),
    storeId: z.literal(1),
    token: z.string().uuid(),
    ledgerEtag: strongEtag,
    ledgerBytesBase64: z
      .string()
      .min(4)
      .max(MAX_LOCAL_LEDGER_BYTES * 4)
      .regex(
        /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
      ),
    rowSnapshot: z
      .array(z.tuple([z.string(), snapshotValue]))
      .length(NATIVE_REBIND_ROW_COLUMNS.length),
  })
  .strict();
const isMissing = (error: unknown) =>
  error instanceof LedgerStorageError &&
  error.stage === "object_get" &&
  error.status === 404;
const isForbidden = (error: unknown) =>
  error instanceof LedgerStorageError &&
  error.stage === "object_get" &&
  error.status === 403;
export function nativeFenceStatusUnavailable(
  stage:
    | "row_read"
    | "row_not_found"
    | "row_identity"
    | "ledger_read"
    | "ledger_invalid"
    | "ledger_identity"
    | "timezone"
): NativeFenceStatus {
  return {
    state: "unverifiable",
    cancellationId: null,
    backup: { state: "not_applicable" },
    errorCode: `native_fence_status_${stage}`,
  };
}
function verifyBackup(
  saved: BlobRead,
  fence: Extract<LocalLedgerFence, { state: "cancelled" }>,
  businessDate: string,
  timeZone: string
) {
  strongEtag.parse(saved.etag);
  if (Buffer.byteLength(saved.text, "utf8") > MAX_LOCAL_LEDGER_BYTES * 3)
    throw Error("backup_size");
  const doc = backupSchema.parse(JSON.parse(saved.text)),
    audit = fence.cancellation;
  if (
    doc.token !== fence.token ||
    doc.ledgerEtag !== audit.expectedLedgerEtag ||
    doc.rowSnapshot.some(
      ([key], index) => key !== NATIVE_REBIND_ROW_COLUMNS[index]
    ) ||
    hashText(JSON.stringify(doc.rowSnapshot)) !== audit.expectedRowFingerprint
  )
    throw Error("backup_binding");
  const bytes = Buffer.from(doc.ledgerBytesBase64, "base64"),
    originalText = bytes.toString("utf8");
  if (
    bytes.toString("base64") !== doc.ledgerBytesBase64 ||
    !Buffer.from(originalText, "utf8").equals(bytes) ||
    hashText(originalText) !== audit.expectedLedgerSha256
  )
    throw Error("backup_original_bytes");
  const original = inspectStoredLedger(
    JSON.parse(originalText),
    1,
    DEFAULT_OJALA_DEVICE,
    businessDate,
    timeZone
  );
  const held = original.stored.serverFence;
  if (
    !held ||
    held.state !== "held" ||
    held.token !== fence.token ||
    held.eventId !== fence.eventId ||
    held.purpose !== "native_evidence_finalize" ||
    held.purpose !== fence.purpose ||
    held.operationSha256 !== fence.operationSha256 ||
    held.acquiredAt !== fence.acquiredAt ||
    JSON.stringify(held.version) !== JSON.stringify(fence.version)
  )
    throw Error("backup_original_fence");
  const row = Object.fromEntries(doc.rowSnapshot),
    observation = original.parsed.observations.find(
      o => o.observationId === held.version.observationId
    );
  if (
    !observation ||
    row.id !== fence.eventId ||
    row.storeId !== 1 ||
    row.businessDate !== businessDate ||
    row.cameraName !== "handoff" ||
    row.cupEventId !== observation.sourceEventId ||
    row.sourceDetail !==
      `native_local_cv_only_v1:${observation.observationId}` ||
    row.evidenceOrigin !== "verified_snapshot" ||
    typeof row.imageKey !== "string" ||
    !row.imageKey ||
    row.imageSha256 !== observation.sameFrameEvidence?.imageSha256 ||
    typeof row.captureMetadataJson !== "string" ||
    !row.captureMetadataJson
  )
    throw Error("backup_original_row");
}
async function cancelledBackup(
  fence: Extract<LocalLedgerFence, { state: "cancelled" }>,
  businessDate: string,
  deps: NativeFenceStatusDeps
): Promise<Pick<NativeFenceStatus, "backup" | "errorCode">> {
  const audit = fence.cancellation;
  // Reconstruct the ONLY permitted key from schema-validated server audit fields.
  // A valid-looking path for another token/hash must never trigger a GET.
  const key = `private/native-fence-cancellations/v1/store-1/${fence.token}/${audit.backupSha256}.json`;
  if (audit.backupKey !== key)
    return {
      backup: { state: "unreadable" },
      errorCode: "native_fence_status_backup_identity",
    };
  let saved: BlobRead | null;
  try {
    saved = await deps.backup.read(key);
  } catch (error) {
    if (isMissing(error))
      return {
        backup: { state: "absent" },
        errorCode: "native_fence_status_backup_absent",
      };
    return {
      backup: { state: "unreadable" },
      errorCode: isForbidden(error)
        ? "native_fence_status_backup_read_forbidden"
        : "native_fence_status_backup_read",
    };
  }
  if (!saved)
    return {
      backup: { state: "absent" },
      errorCode: "native_fence_status_backup_absent",
    };
  const sha256Verified = hashText(saved.text) === audit.backupSha256;
  if (!sha256Verified)
    return {
      backup: { state: "unreadable", sha256Verified },
      errorCode: "native_fence_status_backup_checksum",
    };
  try {
    verifyBackup(saved, fence, businessDate, deps.timeZone);
  } catch {
    return {
      backup: { state: "unreadable", sha256Verified },
      errorCode: "native_fence_status_backup_invalid",
    };
  }
  return { backup: { state: "readable_verified", sha256Verified: true } };
}
/** Admin Store 1 only; exact scoped SQL row FIRST, then its server-derived day.
 * A foreign-event fence is still a held/cancelled day, never false absence. */
export async function readNativeFenceStatus(
  actor: NativeFenceCancellationActor,
  raw: unknown,
  deps: NativeFenceStatusDeps
): Promise<NativeFenceStatus> {
  requireNativeFenceCancellationAdministrator(actor);
  const input = nativeFenceStatusInput.parse(raw);
  let row: Awaited<ReturnType<NativeFenceCancellationRows["read"]>>;
  try {
    row = await deps.rows.read(input.eventId, actor.storeId);
  } catch {
    return nativeFenceStatusUnavailable("row_read");
  }
  if (!row) return nativeFenceStatusUnavailable("row_not_found");
  if (row.id !== input.eventId || row.storeId !== 1)
    return nativeFenceStatusUnavailable("row_identity");
  if (!row.sourceDetail?.startsWith("native_local_cv_only_v1:"))
    return {
      state: "not_legacy",
      sourceNative: "no_legacy",
      cancellationId: null,
      backup: { state: "not_applicable" },
    };
  const observationId = hashText(
    DEFAULT_OJALA_DEVICE + "/handoff/" + row.cupEventId
  );
  if (
    row.cameraName !== "handoff" ||
    row.evidenceOrigin !== "verified_snapshot" ||
    row.sourceDetail !== `native_local_cv_only_v1:${observationId}` ||
    !/^\d{4}-\d{2}-\d{2}$/.test(row.businessDate)
  )
    return nativeFenceStatusUnavailable("row_identity");
  if (!deps.timeZone) return nativeFenceStatusUnavailable("timezone");
  const none: NativeFenceStatus = {
    state: "none",
    sourceNative: "legacy",
    cancellationId: null,
    backup: { state: "not_applicable" },
  };
  let actual: BlobRead | null;
  try {
    actual = await deps.ledger.read(
      ledgerStorageKey(1, DEFAULT_OJALA_DEVICE, row.businessDate)
    );
  } catch (error) {
    return isMissing(error)
      ? none
      : nativeFenceStatusUnavailable("ledger_read");
  }
  if (!actual) return none;
  let checked: ReturnType<typeof inspectStoredLedger>;
  try {
    strongEtag.parse(actual.etag);
    checked = inspectStoredLedger(
      JSON.parse(actual.text),
      1,
      DEFAULT_OJALA_DEVICE,
      row.businessDate,
      deps.timeZone
    );
  } catch {
    return nativeFenceStatusUnavailable("ledger_invalid");
  }
  const fence = checked.stored.serverFence;
  if (!fence) return none;
  const matchesRequestedEvent = fence.eventId === input.eventId;
  if (matchesRequestedEvent) {
    const observation = checked.parsed.observations.find(
      o => o.observationId === fence.version.observationId
    );
    if (
      !observation ||
      observation.observationId !== observationId ||
      observation.sourceEventId !== row.cupEventId ||
      row.imageSha256 !== observation.sameFrameEvidence?.imageSha256
    )
      return nativeFenceStatusUnavailable("ledger_identity");
  }
  const result: NativeFenceStatus = {
    state: fence.state,
    sourceNative: "legacy",
    matchesRequestedEvent,
    fenceToken: fence.token,
    cancellationId:
      fence.state === "cancelled" ? fence.cancellation.cancellationId : null,
    backup: { state: "not_applicable" },
  };
  if (fence.state === "cancelled")
    return {
      ...result,
      ...(await cancelledBackup(fence, row.businessDate, deps)),
    };
  return result;
}
