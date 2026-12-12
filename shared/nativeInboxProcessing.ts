/** Durable processing of explicitly enrolled NEW inbox photos, not native CV proof. */
export const NATIVE_INBOX_SOURCE_PREFIX = "native_evidence_inbox_v1:";
export const NATIVE_INBOX_TASK_PROTOCOL = "ojala_native_inbox_task_v1";
export const NATIVE_INBOX_TASK_KEY = "nativeInboxTask";
export const NATIVE_INBOX_STATUSES = ["received", "in_validation", "validated", "requires_review"] as const;
export type NativeInboxProcessingStatus = (typeof NATIVE_INBOX_STATUSES)[number];
export type NativeInboxTask = {
  protocol: typeof NATIVE_INBOX_TASK_PROTOCOL;
  version: 1;
  taskId: string;
  storeId: number;
  eventId: number;
  imageSha256: string;
  sourceDetail: string;
  captureMetadataJsonSHA: string;
  status: NativeInboxProcessingStatus;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  nextRetryAt: string | null;
  reason: string | null;
  result?: {
    authority: "visual_evidence_only";
    status: "pending_review" | "approved_by_ai" | "discarded";
    confidence: "high" | "medium" | "low";
    personPresent: boolean;
    gelatoCupPresent: boolean;
    cupInHandoffZone: boolean;
    visibleCupCount: number;
    model: string;
    analyzedAt: string;
    nativeProofCreated: false;
    physicalDeliveryCountCreated: false;
    countsAreSales: false;
  };
};
export type NativeInboxProcessingView = Pick<NativeInboxTask, "taskId" | "status" | "attempts" | "nextRetryAt" | "reason">;
export type NativeInboxProcessingRow = {
  id?: number;
  storeId?: number;
  imageSha256?: string | null;
  sourceDetail?: string | null;
  analysisEvidenceJson?: string | null;
};
const sha = /^[a-f0-9]{64}$/;
const id = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const date = (value: unknown): value is string => typeof value === "string" && value.length <= 32
  && /(?:Z|\+00:00)$/.test(value) && Number.isFinite(Date.parse(value));

/** Only the explicit versioned marker enrolls a row. Historical inbox rows stay out. */
export function parseNativeInboxTask(value: unknown): NativeInboxTask | null {
  if (typeof value === "string") {
    if (value.length > 65_536) return null;
    try {
      const decoded = JSON.parse(value);
      return parseNativeInboxTask(decoded?.[NATIVE_INBOX_TASK_KEY] ?? decoded);
    } catch { return null; }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const task = value as NativeInboxTask;
  if (task.protocol !== NATIVE_INBOX_TASK_PROTOCOL || task.version !== 1
      || !id(task.storeId) || !id(task.eventId)
      || task.taskId !== `native-inbox:${task.storeId}:${task.eventId}`
      || typeof task.imageSha256 !== "string" || !sha.test(task.imageSha256)
      || typeof task.captureMetadataJsonSHA !== "string" || !sha.test(task.captureMetadataJsonSHA)
      || typeof task.sourceDetail !== "string" || task.sourceDetail.length > 4096
      || !task.sourceDetail.startsWith(NATIVE_INBOX_SOURCE_PREFIX)
      || !(NATIVE_INBOX_STATUSES as readonly unknown[]).includes(task.status)
      || !Number.isInteger(task.attempts) || task.attempts < 0 || task.attempts > 5
      || !date(task.createdAt) || !date(task.updatedAt)
      || !(task.nextRetryAt === null || date(task.nextRetryAt))
      || !(task.reason === null || (typeof task.reason === "string" && task.reason.length <= 240))) return null;
  return task;
}

export function nativeInboxTaskMatchesRow(task: NativeInboxTask | null, row: NativeInboxProcessingRow): boolean {
  return !!task && task.storeId === row.storeId && task.eventId === row.id
    && task.imageSha256 === row.imageSha256 && task.sourceDetail === row.sourceDetail;
}

export function nativeInboxTaskFromRow(row: NativeInboxProcessingRow): NativeInboxTask | null {
  if (typeof row.sourceDetail !== "string" || !row.sourceDetail.startsWith(NATIVE_INBOX_SOURCE_PREFIX)
      || typeof row.analysisEvidenceJson !== "string" || row.analysisEvidenceJson.length > 65_536) return null;
  try {
    const task = parseNativeInboxTask(JSON.parse(row.analysisEvidenceJson)?.[NATIVE_INBOX_TASK_KEY]);
    return nativeInboxTaskMatchesRow(task, row) ? task : null;
  } catch { return null; }
}

/** No image keys, metadata, source observation, lease tokens or provider errors in DTOs. */
export function nativeInboxProcessingView(row: NativeInboxProcessingRow): NativeInboxProcessingView | null {
  const task = nativeInboxTaskFromRow(row);
  return task ? { taskId: task.taskId, status: task.status, attempts: task.attempts,
    nextRetryAt: task.nextRetryAt, reason: task.reason } : null;
}
