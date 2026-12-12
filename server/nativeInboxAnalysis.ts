import { createHash, randomUUID } from "node:crypto";
import { getBusinessDate } from "../shared/businessDate";
import { CUP_DESCRIPTION_LIMIT, isCupSize, type CupDescriptionView } from "../shared/cupDescriptions";
import { NATIVE_INBOX_SOURCE_PREFIX, NATIVE_INBOX_TASK_KEY, NATIVE_INBOX_TASK_PROTOCOL,
  nativeInboxTaskFromRow, parseNativeInboxTask, type NativeInboxTask } from "../shared/nativeInboxProcessing";
import type { FrigateCameraZone, FrigateHandoffVisualEvent } from "../drizzle/schema";
import { parseHandoffCaptureMetadata } from "./handoffVisualPayload";
import { validateVerifiedZoneNormalization } from "./handoffZoneNormalization";
import { isHandoffCaptureZoneCoherent, parseStoredHandoffZoneGeometry } from "./handoffZoneGeometry";
import type { NormalizedHandoffVisualAnalysis } from "./handoffVisualAnalysis";

export { nativeInboxProcessingView } from "../shared/nativeInboxProcessing";
export const MAX_NATIVE_INBOX_ATTEMPTS = 4;
export const NATIVE_INBOX_LEASE_MS = 120_000;
export const MAX_NATIVE_INBOX_IMAGE_BYTES = 8 * 1024 * 1024;
export type NativeInboxAnalysisRow = FrigateHandoffVisualEvent;
export type NativeInboxAnalysisPatch = Pick<NativeInboxAnalysisRow,
  "analysisEvidenceJson" | "analysisLeaseToken" | "analysisLeaseUntil" | "nextRetryAt" | "lastAnalysisError">
  & Partial<Pick<NativeInboxAnalysisRow, "visibleCupCount" | "confidence" | "analysisModel" | "aiSuggestedStatus"
    | "personPresent" | "gelatoCupPresent" | "cupInHandoffZone" | "analysisReason">>;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const validId = (value: number) => Number.isSafeInteger(value) && value > 0;

/** Returned task is to be attached atomically with the new image, before ingestion ACK. */
export function createNativeInboxTask(input: {
  storeId: number; eventId: number; imageSha256: string; sourceDetail: string; captureMetadataJson: string;
}, now = new Date()): NativeInboxTask {
  if (!validId(input.storeId) || !validId(input.eventId) || !/^[a-f0-9]{64}$/.test(input.imageSha256)
      || !input.sourceDetail.startsWith(NATIVE_INBOX_SOURCE_PREFIX) || input.sourceDetail.length > 4096
      || !input.captureMetadataJson || Buffer.byteLength(input.captureMetadataJson, "utf8") > 60_000
      || !Number.isFinite(now.getTime())) throw Error("native_inbox_task_identity_invalid");
  JSON.parse(input.captureMetadataJson);
  const task: NativeInboxTask = { protocol: NATIVE_INBOX_TASK_PROTOCOL, version: 1,
    taskId: `native-inbox:${input.storeId}:${input.eventId}`, storeId: input.storeId, eventId: input.eventId,
    imageSha256: input.imageSha256, sourceDetail: input.sourceDetail,
    captureMetadataJsonSHA: hash(input.captureMetadataJson), status: "received", attempts: 0,
    createdAt: now.toISOString(), updatedAt: now.toISOString(), nextRetryAt: null, reason: null };
  if (!parseNativeInboxTask(task)) throw Error("native_inbox_task_identity_invalid");
  return task;
}

export function nativeInboxEvidenceWithTask(row: NativeInboxAnalysisRow, task: NativeInboxTask,
  evidence?: NormalizedHandoffVisualAnalysis["evidence"]) {
  const previous = JSON.parse(row.analysisEvidenceJson!);
  // Keep unrelated envelopes, including existing autoCupSizes provenance, exactly as stored.
  return JSON.stringify({ ...previous, ...(evidence ?? {}), [NATIVE_INBOX_TASK_KEY]: task });
}

export function isNativeInboxAnalysisDue(row: NativeInboxAnalysisRow, now: Date): boolean {
  const task = nativeInboxTaskFromRow(row);
  return !!task && ["received", "in_validation"].includes(task.status)
    && row.analysisStatus === "pending_review" && row.reviewedAt === null && row.reviewedByUserId === null
    && !!row.imageKey && row.analysisAttempts === task.attempts
    && (!row.analysisLeaseUntil || row.analysisLeaseUntil.getTime() <= now.getTime())
    && (!row.nextRetryAt || row.nextRetryAt.getTime() <= now.getTime())
    && (!task.nextRetryAt || Date.parse(task.nextRetryAt) <= now.getTime());
}

export type NativeInboxAnalysisDependencies = {
  readRow(scope: { id: number; storeId: number }): Promise<NativeInboxAnalysisRow | null>;
  readStore(storeId: number): Promise<{ id: number; timezone: string } | null>;
  readZone(scope: { storeId: number; cameraName: string }): Promise<FrigateCameraZone | null>;
  claim(input: { expected: NativeInboxAnalysisRow; task: NativeInboxTask; token: string;
    now: Date; leaseUntil: Date }): Promise<NativeInboxAnalysisRow | null>;
  commit(input: { expected: NativeInboxAnalysisRow; patch: NativeInboxAnalysisPatch; now: Date }): Promise<boolean>;
  readImage(input: { key: string; maxBytes: number }): Promise<Buffer>;
  analyze(input: { imageUrl: string; cameraName: string; handoffZonePolygon: Array<{ x: number; y: number }>;
    handoffZoneGeometryVersion: number }): Promise<NormalizedHandoffVisualAnalysis>;
  now?: () => Date;
  newToken?: () => string;
};
export type NativeInboxAnalysisOutcome = { taskId: string | null; disposition: "skipped" | "lost_claim" | "processed";
  status?: NativeInboxTask["status"]; retryable: boolean };
class EvidenceInvalid extends Error {
  constructor(public reason: string) { super(reason); }
}
const requireEvidence = (value: unknown, reason: string) => { if (!value) throw new EvidenceInvalid(reason); };
const REASONS = {
  metadata: "La identidad o auditoría original de la captura no es válida; requiere revisión.",
  zone: "La zona activa de esta tienda no coincide con la geometría original de captura; requiere revisión.",
  image: "La foto privada no coincide con el JPEG y SHA de la captura; requiere revisión.",
  ambiguity: "La percepción de esta foto no tiene confianza alta o es ambigua; requiere revisión.",
  validated: "Evidencia visual validada con confianza alta; no acredita ventas ni entregas únicas.",
  retry: "El análisis está temporalmente indisponible; la misma foto permanece pendiente de reintento.",
  exhausted: "Se agotaron los intentos de análisis; la foto requiere revisión humana.",
} as const;

/** Revalidate original normalization bytes and tenant/date/camera/capture identity, never repair metadata. */
function validateCapture(row: NativeInboxAnalysisRow, task: NativeInboxTask, timeZone: string) {
  try {
    requireEvidence(task.captureMetadataJsonSHA === hash(row.captureMetadataJson), REASONS.metadata);
    const saved = JSON.parse(row.captureMetadataJson);
    const metadata = parseHandoffCaptureMetadata({ camera: saved.camera, cupZone: saved.cup_zone,
      cupEventId: saved.cup_event_id, capturedAtUtc: saved.captured_at_utc, imageSha256: saved.image_sha256,
      schemaVersion: saved.schema_version, zoneGeometry: saved.zone_geometry,
      zoneConfigSha256: saved.zone_config_sha256, imageDimensions: saved.image_dimensions });
    const source = row.sourceDetail!.slice(NATIVE_INBOX_SOURCE_PREFIX.length).match(
      /^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}):([a-f0-9]{64}):([a-f0-9]{64})$/i);
    const at = row.capturedAt.getTime(), exact = metadata.capturedAt.getTime();
    requireEvidence(source && source[2] === hash(`${source[1]}/handoff/${metadata.cupEventId}`)
      && metadata.schemaVersion === 3 && metadata.camera === row.cameraName
      && metadata.cupEventId === row.cupEventId && metadata.imageSha256 === row.imageSha256
      && row.evidenceOrigin === "verified_snapshot" && row.imageMimeType === "image/jpeg"
      && getBusinessDate(metadata.capturedAt, timeZone) === row.businessDate
      && (at === Math.floor(exact / 1000) * 1000 || at === Math.round(exact / 1000) * 1000 || at === exact), REASONS.metadata);
    const audit = validateVerifiedZoneNormalization(saved.normalization_audit, metadata);
    requireEvidence(audit.sourceZoneConfigSha256 === saved.normalization_audit.sourceZoneConfigSha256
      && audit.normalizedZoneConfigSha256 === saved.normalization_audit.normalizedZoneConfigSha256, REASONS.metadata);
    return metadata;
  } catch { throw new EvidenceInvalid(REASONS.metadata); }
}

/** Analyzer already gates high-confidence printed capacity; do not relax it or use pixels/auto estimates. */
function conservativeDescriptions(analysis: NormalizedHandoffVisualAnalysis): CupDescriptionView[] {
  const n = Number.isInteger(analysis.visibleCupCount) && analysis.visibleCupCount >= 0
    && analysis.visibleCupCount <= CUP_DESCRIPTION_LIMIT ? analysis.visibleCupCount : 0;
  const items = analysis.evidence?.cupDescriptions;
  return Array.from({ length: n }, (_, i) => {
    const item = Array.isArray(items) && items.length === n ? items[i] : undefined;
    const supported = item && item.slot === i + 1 && isCupSize(item.size) && item.size !== "unknown"
      && item.source === "ai_suggestion" && typeof item.note === "string" && !!item.note.trim();
    return { slot: i + 1, size: supported ? item.size : "unknown", source: supported ? "ai_suggestion" : "unknown",
      note: supported ? item.note.trim().slice(0, 160) : "" };
  });
}
function bounded<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([operation, new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(Error("native_inbox_operation_timeout")), timeoutMs);
  })]).finally(() => clearTimeout(timer!));
}

/** No fence, upload, native proof, legacy finalize, count, inventory or sale dependencies. */
export async function processNativeInboxTask(scope: { id: number; storeId: number },
  dependencies: NativeInboxAnalysisDependencies, options: { maxAttempts?: number; operationTimeoutMs?: number } = {},
): Promise<NativeInboxAnalysisOutcome> {
  const clock = dependencies.now ?? (() => new Date());
  const row = await dependencies.readRow(scope), now = clock();
  const original = row && nativeInboxTaskFromRow(row);
  if (!row || row.id !== scope.id || row.storeId !== scope.storeId || !original || !isNativeInboxAnalysisDue(row, now)) {
    return { taskId: null, disposition: "skipped", retryable: false };
  }
  const store = await dependencies.readStore(scope.storeId);
  if (!store || store.id !== scope.storeId) return { taskId: original.taskId, disposition: "skipped", retryable: false };
  const maxAttempts = Math.max(3, Math.min(5, Math.trunc(options.maxAttempts ?? MAX_NATIVE_INBOX_ATTEMPTS) || MAX_NATIVE_INBOX_ATTEMPTS));
  const task: NativeInboxTask = { ...original, status: "in_validation", attempts: original.attempts >= maxAttempts ? original.attempts : original.attempts + 1,
    updatedAt: now.toISOString(), nextRetryAt: null, reason: null };
  const claimed = await dependencies.claim({ expected: row, task, token: (dependencies.newToken ?? randomUUID)(),
    now, leaseUntil: new Date(now.getTime() + NATIVE_INBOX_LEASE_MS) });
  if (!claimed || !claimed.analysisLeaseToken || claimed.id !== row.id || claimed.storeId !== row.storeId) {
    return { taskId: task.taskId, disposition: "lost_claim", retryable: false };
  }
  let analysis: NormalizedHandoffVisualAnalysis | undefined;
  let status: NativeInboxTask["status"] = "requires_review", reason: string = REASONS.exhausted;
  let retryAt: Date | null = null;
  try {
    if (original.attempts < maxAttempts) {
      const metadata = validateCapture(claimed, task, store.timezone);
      const zone = await dependencies.readZone({ storeId: row.storeId, cameraName: row.cameraName });
      let coherent = false;
      try { coherent = !!zone && zone.storeId === row.storeId && zone.cameraName === row.cameraName
        && zone.zoneName === "handoff_zone" && zone.isActive === 1 && Number.isInteger(zone.geometryVersion)
        && zone.geometryVersion > 0 && isHandoffCaptureZoneCoherent({ capturedGeometry: metadata.capturedZoneGeometry!,
          capturedConfigSha256: metadata.capturedZoneConfigSha256!, serverGeometry: parseStoredHandoffZoneGeometry(zone.polygonJson) });
      } catch { /* Missing/invalid active geometry is evidence failure, never invented. */ }
      requireEvidence(coherent, REASONS.zone);
      const expectedKey = `native-evidence-inbox-images/store-${row.storeId}/handoff/${row.cupEventId}-${row.imageSha256}.jpg`;
      requireEvidence(row.imageKey === expectedKey && /^[A-Za-z0-9_.-]{8,128}$/.test(row.cupEventId), REASONS.image);
      const timeout = Math.max(1, Math.min(75_000, options.operationTimeoutMs ?? 75_000));
      let accepting = true;
      try {
        analysis = await bounded((async () => {
          const bytes = await dependencies.readImage({ key: expectedKey, maxBytes: MAX_NATIVE_INBOX_IMAGE_BYTES });
          if (!accepting) throw Error("native_inbox_attempt_expired");
          requireEvidence(Buffer.isBuffer(bytes) && bytes.length >= 3 && bytes.length <= MAX_NATIVE_INBOX_IMAGE_BYTES
            && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff && hash(bytes) === row.imageSha256, REASONS.image);
          // Analyze the VERIFIED bytes, not a separately fetched mutable URL (no TOCTOU).
          return dependencies.analyze({ imageUrl: `data:image/jpeg;base64,${bytes.toString("base64")}`,
            cameraName: row.cameraName, handoffZonePolygon: metadata.capturedZoneGeometry!.points,
            handoffZoneGeometryVersion: zone!.geometryVersion });
        })(), timeout);
      } finally { accepting = false; }
      const consistent = Number.isInteger(analysis.visibleCupCount) && analysis.visibleCupCount >= 0
        && analysis.visibleCupCount <= CUP_DESCRIPTION_LIMIT
        && analysis.gelatoCupPresent === (analysis.visibleCupCount > 0);
      const positive = analysis.personPresent && analysis.gelatoCupPresent && analysis.cupInHandoffZone && analysis.visibleCupCount > 0;
      status = analysis.confidence === "high" && consistent
        && ((analysis.status === "approved_by_ai" && positive) || (analysis.status === "discarded" && !positive)) ? "validated" : "requires_review";
      reason = status === "validated" ? REASONS.validated : REASONS.ambiguity;
    }
  } catch (error) {
    if (error instanceof EvidenceInvalid) reason = error.reason;
    else if (task.attempts < maxAttempts) {
      status = "received"; reason = REASONS.retry;
      retryAt = new Date(clock().getTime() + Math.min(3_600_000, 60_000 * 2 ** (task.attempts - 1)));
    } else reason = REASONS.exhausted;
  }
  const finishedAt = clock();
  const finished: NativeInboxTask = { ...task, status, reason, updatedAt: finishedAt.toISOString(), nextRetryAt: retryAt?.toISOString() ?? null };
  if (analysis) finished.result = { authority: "visual_evidence_only", status: analysis.status,
    confidence: analysis.confidence, personPresent: analysis.personPresent, gelatoCupPresent: analysis.gelatoCupPresent,
    cupInHandoffZone: analysis.cupInHandoffZone, visibleCupCount: analysis.visibleCupCount,
    model: typeof analysis.model === "string" ? analysis.model.slice(0, 96) : "handoff-visual",
    analyzedAt: finishedAt.toISOString(), nativeProofCreated: false, physicalDeliveryCountCreated: false, countsAreSales: false };
  const evidence = analysis ? { personBoxes: analysis.evidence.personBoxes, gelatoCupBoxes: analysis.evidence.gelatoCupBoxes,
    cupDescriptions: conservativeDescriptions(analysis) } : undefined;
  const patch: NativeInboxAnalysisPatch = { analysisEvidenceJson: nativeInboxEvidenceWithTask(claimed, finished, evidence),
    analysisLeaseToken: null, analysisLeaseUntil: null, nextRetryAt: retryAt,
    lastAnalysisError: status === "received" ? REASONS.retry : null,
    ...(analysis ? { visibleCupCount: evidence!.cupDescriptions.length, confidence: analysis.confidence,
      personPresent: Number(analysis.personPresent), gelatoCupPresent: Number(analysis.gelatoCupPresent),
      cupInHandoffZone: Number(analysis.cupInHandoffZone), analysisReason: analysis.reason,
      analysisModel: finished.result!.model, aiSuggestedStatus: status === "validated" ? analysis.status : "pending_review" } : {}) };
  // Task state is independent of legacy automatic/native authority; row remains pending_review.
  const saved = await dependencies.commit({ expected: claimed, patch, now: finishedAt });
  return { taskId: task.taskId, disposition: saved ? "processed" : "lost_claim", status: saved ? status : undefined,
    retryable: saved && status === "received" };
}
