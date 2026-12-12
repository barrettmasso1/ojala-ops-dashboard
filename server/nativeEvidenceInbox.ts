import { z } from "zod";
import { getBusinessDate } from "../shared/businessDate";
import { nativeInboxTaskFromRow, nativeInboxProcessingView } from "../shared/nativeInboxProcessing";
import { hashText, localObservationSchema } from "./localCupLedger";
import type { PersistedHandoffRow } from "./handoffDurableReceipt";
import {
  decodeHandoffImageDataUrl,
  handoffCaptureMetadataJson,
  type HandoffCaptureMetadata,
} from "./handoffVisualPayload";
import {
  localEvidenceSource,
  nativeCaptureTimeMatchesStorage,
  nativeEvidenceUpload,
  NATIVE_LOCAL_PROOF_MODEL,
  validateNativeEvidence,
} from "./nativeLocalEvidence";

/** Deliberately neither a native-CV authority nor a deferred-analysis envelope. */
export const NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX = "native_evidence_inbox_v1:";
export const NATIVE_EVIDENCE_INBOX_RECEIPT = "ojala_native_evidence_inbox_receipt_v1";
export const nativeEvidenceInboxReceiptInput = nativeEvidenceUpload.omit({ imageDataUrl: true }).extend({
  apiKey: z.string().min(1).max(2048),
  sourceObservationJson: z.string().min(2).max(16000),
}).strict();
export const nativeEvidenceInboxInput = nativeEvidenceInboxReceiptInput.extend({
  imageDataUrl: nativeEvidenceUpload.shape.imageDataUrl,
}).strict();
export type NativeEvidenceInboxInput = z.infer<typeof nativeEvidenceInboxInput>;
export type NativeEvidenceInboxReceiptInput = z.infer<typeof nativeEvidenceInboxReceiptInput>;

export function isNativeEvidenceInboxSource(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX);
}

export class NativeEvidenceInboxError extends Error {
  constructor(public readonly code: "BAD_REQUEST" | "CONFLICT" | "INTERNAL_SERVER_ERROR", message: string) {
    super(message);
    this.name = "NativeEvidenceInboxError";
  }
}

/** Sender-supplied claims validate the transport envelope only, never local CV. */
export function validateNativeInboxReceiptEnvelope(input: NativeEvidenceInboxReceiptInput, timeZone: string, now = new Date()) {
  try {
    nativeEvidenceInboxReceiptInput.parse(input);
    const observation = localObservationSchema.parse(JSON.parse(input.sourceObservationJson));
    if (observation.observationId !== hashText(`${observation.deviceId}/handoff/${observation.sourceEventId}`)) {
      throw Error("observation_identity");
    }
    // This validator checks capture/normalization bindings. Its output is NOT
    // persisted as an automatic-validation proof and is never passed to finalize.
    const metadata = validateNativeEvidence(observation, { ...input, imageDataUrl: "" }, timeZone);
    const start = Date.parse(observation.startedAt);
    const end = observation.endedAt === null ? null : Date.parse(observation.endedAt);
    const capture = metadata.capturedAt.getTime();
    if (getBusinessDate(new Date(start), timeZone) !== input.businessDate
        || start > now.getTime() + 120000 || capture > now.getTime() + 120000
        || capture < start - 2000 || capture > start + 600000
        || (end !== null && (end < start || end > now.getTime() + 120000 || capture > end + 2000))) {
      throw Error("observation_capture_date");
    }
    const sourceObservationSha256 = hashText(input.sourceObservationJson);
    const sourceDetail = `${NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX}${observation.deviceId}:${observation.observationId}:${sourceObservationSha256}`;
    // Validate the actual storage envelope size before reserving a database row.
    handoffCaptureMetadataJson(metadata);
    return { observation, metadata, sourceObservationSha256, sourceDetail };
  } catch {
    throw new NativeEvidenceInboxError("BAD_REQUEST", "Invalid inbox image, normalization proof or sender observation identity");
  }
}
export function validateNativeInboxEnvelope(input: NativeEvidenceInboxInput, timeZone: string, now = new Date()) {
  try {
    nativeEvidenceInboxInput.parse(input);
    const { imageDataUrl, ...receiptInput } = input;
    const envelope = validateNativeInboxReceiptEnvelope(receiptInput, timeZone, now);
    const decoded = decodeHandoffImageDataUrl(imageDataUrl);
    if (decoded.mimeType !== "image/jpeg" || decoded.checksum !== envelope.metadata.imageSha256) throw Error("image_checksum");
    return envelope;
  } catch {
    throw new NativeEvidenceInboxError("BAD_REQUEST", "Invalid inbox image, normalization proof or sender observation identity");
  }
}
export type NativeInboxEnvelope = ReturnType<typeof validateNativeInboxReceiptEnvelope>;

/** Validate immutable identity even on incomplete rows, before any processing. */
export function requireNativeInboxRowIdentity(row: PersistedHandoffRow, envelope: NativeInboxEnvelope, storeId: number) {
  const { observation, metadata, sourceDetail } = envelope;
  const originalNative = row.sourceDetail === localEvidenceSource(observation);
  if (!Number.isSafeInteger(row.id) || row.id <= 0 || row.storeId !== storeId
      || row.businessDate !== observation.businessDate || row.cameraName !== metadata.camera
      || row.cupEventId !== metadata.cupEventId || row.imageSha256 !== metadata.imageSha256
      || row.evidenceOrigin !== "verified_snapshot"
      || (row.sourceDetail !== sourceDetail && !originalNative)
      || !nativeCaptureTimeMatchesStorage(row.capturedAt, metadata.capturedAt)) {
    throw new NativeEvidenceInboxError("CONFLICT", "Inbox capture identity or provenance conflicts with existing evidence");
  }
  let saved: ReturnType<typeof JSON.parse>;
  try { saved = JSON.parse(row.captureMetadataJson ?? "{}"); }
  catch { throw new NativeEvidenceInboxError("CONFLICT", "Stored inbox capture metadata is unreadable"); }
  const expected = JSON.parse(handoffCaptureMetadataJson(metadata));
  // Original native evidence can have an additional historical-rebind audit;
  // the image, precise capture time and original normalization must still match.
  if (!saved || saved.schema_version !== 3 || saved.camera !== expected.camera
      || saved.cup_zone !== expected.cup_zone || saved.cup_event_id !== expected.cup_event_id
      || saved.image_sha256 !== expected.image_sha256 || saved.captured_at_utc !== expected.captured_at_utc
      || JSON.stringify(saved.zone_geometry) !== JSON.stringify(expected.zone_geometry)
      || saved.zone_config_sha256 !== expected.zone_config_sha256
      || JSON.stringify(saved.image_dimensions) !== JSON.stringify(expected.image_dimensions)
      || !saved.normalization_audit
      || ["adapter", "sourceMetadataJson", "sourceMetadataSha256", "sourceZoneCanonicalJson",
        "sourceZoneConfigSha256", "normalizedZoneConfigSha256"].some(key =>
        saved.normalization_audit[key] !== expected.normalization_audit[key])) {
    throw new NativeEvidenceInboxError("CONFLICT", "Stored capture or original normalization provenance conflicts with inbox evidence");
  }
  // Only a server-owned task bound to this exact original permits visual
  // analysis. It never grants native-CV proof or legacy-finalization authority.
  const task = nativeInboxTaskFromRow(row);
  const coherentTask = task !== null && task.captureMetadataJsonSHA === hashText(row.captureMetadataJson ?? "")
    && task.attempts === (row.analysisAttempts ?? 0);
  if (!originalNative && (row.analysisModel === NATIVE_LOCAL_PROOF_MODEL
      || (task !== null && !coherentTask)
      || (!coherentTask && ((row.analysisAttempts ?? 0) !== 0 || row.analysisEvidenceJson != null
        || !["pending_review", "approved_by_manager", "discarded_by_manager"].includes(row.analysisStatus)))
      || (coherentTask && !["pending_review", "approved_by_ai", "discarded", "approved_by_manager", "discarded_by_manager"].includes(row.analysisStatus)))) {
    throw new NativeEvidenceInboxError("CONFLICT", "Inbox evidence unexpectedly acquired automatic analysis authority");
  }
  return originalNative ? "original_native" as const : "inbox" as const;
}

/** Receipt authority concerns ingestion only; stored decisions are not created here. */
export function nativeInboxReceipt(row: PersistedHandoffRow, envelope: NativeInboxEnvelope, storeId: number) {
  const provenance = requireNativeInboxRowIdentity(row, envelope, storeId);
  if (!row.imageKey || !(row.receivedAt instanceof Date) || !Number.isFinite(row.receivedAt.getTime())) {
    throw new NativeEvidenceInboxError("INTERNAL_SERVER_ERROR", "Inbox image persistence was not confirmed by readback");
  }
  const reviewedAt = row.reviewedAt ?? null;
  const reviewedByUserId = row.reviewedByUserId ?? null;
  if ((reviewedAt === null) !== (reviewedByUserId === null)
      || (reviewedAt !== null && (!(reviewedAt instanceof Date) || !Number.isFinite(reviewedAt.getTime())))) {
    throw new NativeEvidenceInboxError("CONFLICT", "Stored review identity is inconsistent");
  }
  return {
    protocol: NATIVE_EVIDENCE_INBOX_RECEIPT,
    status: "recibido_sin_validar" as const,
    authority: "ingestion_only" as const,
    persisted: true as const,
    storeId: row.storeId,
    deviceId: envelope.observation.deviceId,
    businessDate: row.businessDate,
    cameraName: row.cameraName,
    observationId: envelope.observation.observationId,
    sourceEventId: row.cupEventId,
    eventId: row.id,
    imageSha256: row.imageSha256!,
    capturedAt: envelope.metadata.capturedAtUtc,
    receivedAt: row.receivedAt.toISOString(),
    evidenceOrigin: "verified_snapshot" as const,
    provenance,
    sourceDetail: row.sourceDetail!,
    sourceObservationSha256: envelope.sourceObservationSha256,
    sourceObservationAuthority: "sender_supplied_envelope_only" as const,
    analysisStatus: row.analysisStatus,
    automaticValidation: null,
    nativeProofCreated: false as const,
    externalAiInvoked: false as const,
    deferredAnalysisRequested: false as const,
    // The receipt itself invokes no AI. Processing has its own durable state;
    // the legacy receipt status/authority continue to describe ingestion only.
    inboxProcessing: nativeInboxProcessingView(row),
    automaticProcessingRequested: nativeInboxTaskFromRow(row) !== null,
    physicalDeliveryCountCreated: false as const,
    countsAreSales: false as const,
    unreviewed: reviewedAt === null,
    reviewedAt: reviewedAt?.toISOString() ?? null,
    reviewedByUserId,
  };
}

export type NativeInboxProcessorInput = {
  storeId: number;
  storeTimeZone: string;
  metadata: HandoffCaptureMetadata;
  imageDataUrl: string;
  evidenceOrigin: "verified_snapshot";
  sourceDetail: string;
  requiredSourceDetail: string;
  deferAnalysis: true;
};
export type NativeInboxDependencies = {
  readCapture(input: { storeId: number; businessDate: string; cameraName: string; cupEventId: string }): Promise<PersistedHandoffRow | null>;
  readById(input: { storeId: number; id: number }): Promise<PersistedHandoffRow | null>;
  process(input: NativeInboxProcessorInput): Promise<{ eventId: number }>;
};

/** No ledger reader/fence/finalizer or analysis dependency exists in this path. */
export async function ingestNativeEvidenceInbox(
  input: NativeEvidenceInboxInput,
  store: { id: number; timezone: string },
  dependencies: NativeInboxDependencies,
  now = new Date(),
) {
  const envelope = validateNativeInboxEnvelope(input, store.timezone, now);
  const scope = { storeId: store.id, businessDate: input.businessDate,
    cameraName: envelope.metadata.camera, cupEventId: envelope.metadata.cupEventId };
  const initial = await dependencies.readCapture(scope);
  async function receiptAfterReadback(id: number, disposition: "already_persisted" | "evidence_persisted") {
    const row = await dependencies.readById({ storeId: store.id, id });
    if (!row || row.id !== id) {
      throw new NativeEvidenceInboxError("INTERNAL_SERVER_ERROR", "Inbox SQL row was not confirmed by readback");
    }
    return { success: true as const, receipt: nativeInboxReceipt(row, envelope, store.id), disposition, retryable: false as const };
  }
  if (initial) {
    const provenance = requireNativeInboxRowIdentity(initial, envelope, store.id);
    // This early return is essential: original A and reviewed retries cannot
    // enter the processor, reattach storage, or touch an existing decision.
    if (initial.imageKey) return receiptAfterReadback(initial.id, "already_persisted");
    if (provenance === "original_native" || initial.analysisStatus !== "pending_review"
        || initial.reviewedAt != null || initial.reviewedByUserId != null) {
      throw new NativeEvidenceInboxError("CONFLICT", "Existing evidence has no image; inbox cannot alter its decision or native provenance");
    }
  }
  let result: { eventId: number };
  try {
    result = await dependencies.process({
      storeId: store.id, storeTimeZone: store.timezone, metadata: envelope.metadata,
      imageDataUrl: input.imageDataUrl, evidenceOrigin: "verified_snapshot",
      sourceDetail: envelope.sourceDetail, requiredSourceDetail: envelope.sourceDetail, deferAnalysis: true,
    });
  } catch (error) {
    // A native original may win the unique-key race after the initial read.
    // Accept only its fully bound stored image; never change its source/decision.
    const concurrent = await dependencies.readCapture(scope);
    if (concurrent) {
      requireNativeInboxRowIdentity(concurrent, envelope, store.id);
      if (concurrent.imageKey) return receiptAfterReadback(concurrent.id, "already_persisted");
    }
    throw error;
  }
  if (initial && result.eventId !== initial.id) {
    throw new NativeEvidenceInboxError("CONFLICT", "Inbox processor changed the reserved event identity");
  }
  return receiptAfterReadback(result.eventId, "evidence_persisted");
}

/** Metadata-only, independently read receipt. No image upload, ledger or mutation. */
export async function readNativeEvidenceInboxReceipt(
  input: NativeEvidenceInboxReceiptInput,
  store: { id: number; timezone: string },
  dependencies: Pick<NativeInboxDependencies, "readCapture" | "readById">,
  now = new Date(),
) {
  const envelope = validateNativeInboxReceiptEnvelope(input, store.timezone, now);
  const row = await dependencies.readCapture({ storeId: store.id, businessDate: input.businessDate,
    cameraName: envelope.metadata.camera, cupEventId: envelope.metadata.cupEventId });
  if (!row) return null;
  requireNativeInboxRowIdentity(row, envelope, store.id);
  if (!row.imageKey) return null;
  const confirmed = await dependencies.readById({ storeId: store.id, id: row.id });
  if (!confirmed || confirmed.id !== row.id) throw new NativeEvidenceInboxError("INTERNAL_SERVER_ERROR", "Inbox SQL receipt readback unavailable");
  return nativeInboxReceipt(confirmed, envelope, store.id);
}
