import { createHash } from "node:crypto";
import { z } from "zod";
import { handoffZoneConfigSha256, parseStoredHandoffZoneGeometry } from "./handoffZoneGeometry";
import { localLedgerVersionBindingSchema } from "./localCupLedger";
import type { FrigateCameraZone, FrigateHandoffVisualEvent } from "../drizzle/schema";

export const NATIVE_HISTORICAL_REBIND_PROTOCOL = "ojala_native_historical_zone_rebind_v1";
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const positiveId = z.number().int().positive();
const snapshotSchema = z.object({
  zoneId: positiveId, geometryVersion: positiveId, geometryJson: z.string().min(2).max(8192), normalizedSha256: sha,
}).strict().refine(s => {
  try { return handoffZoneConfigSha256(parseStoredHandoffZoneGeometry(s.geometryJson)) === s.normalizedSha256; }
  catch { return false; }
}, "Invalid audited geometry");
export const nativeRebindLedgerBindingSchema=localLedgerVersionBindingSchema.extend({
  fenceToken:z.string().uuid(),fencedEtag:z.string().max(1024).regex(/^"[\x21\x23-\x7e\x80-\xff]+"$/),operationSha256:sha,
}).strict();
export type NativeRebindLedgerBinding=z.infer<typeof nativeRebindLedgerBindingSchema>;
const entrySchema = z.object({
  administratorUserId: positiveId,
  reboundAt: z.iso.datetime(),
  expectedRowFingerprint: sha,
  preservedStateFingerprint: sha,
  activeZoneFingerprint: sha,
  before: snapshotSchema,
  after: snapshotSchema,
  ledgerVersionBinding:nativeRebindLedgerBindingSchema.optional(),
}).strict();
export const historicalZoneRebindAuditSchema = z.object({
  protocol: z.literal(NATIVE_HISTORICAL_REBIND_PROTOCOL),
  eventId: positiveId, storeId: z.literal(1), deviceId: z.string().uuid(),
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), observationId: sha,
  sourceEventId: z.string().min(8).max(128), imageSha256: sha,
  immutableFingerprint: sha,
  entries: z.array(entrySchema).min(1).max(25),
}).strict().superRefine((audit, ctx) => {
  for(const entry of audit.entries)if(entry.ledgerVersionBinding&&entry.ledgerVersionBinding.observationId!==audit.observationId)
    ctx.addIssue({code:"custom",message:"Ledger observation binding mismatch"});
  for (let i = 1; i < audit.entries.length; i++) {
    if (JSON.stringify(audit.entries[i - 1].after) !== JSON.stringify(audit.entries[i].before)) {
      ctx.addIssue({ code: "custom", message: "Discontinuous repair audit" });
    }
  }
});
export type HistoricalZoneRebindAudit = z.infer<typeof historicalZoneRebindAuditSchema>;
export type NativeZoneSnapshot = z.infer<typeof snapshotSchema>;
export const pendingNativeRepairEnvelopeSchema = z.object({
  historicalZoneRebindAudit: historicalZoneRebindAuditSchema,
}).strict();

// Explicit schema column coverage: raw strings and original TIMESTAMP values,
// not a public projection that strips description annotations or normalizes JSON.
export const NATIVE_REBIND_ROW_COLUMNS = [
  "id", "storeId", "businessDate", "cameraName", "cupEventId", "capturedAt", "imageKey", "imageMimeType", "imageSha256",
  "captureMetadataJson", "zoneId", "zoneGeometryVersion", "zoneGeometryJson", "evidenceOrigin", "sourceDetail",
  "analysisStatus", "aiSuggestedStatus", "analysisModel", "personPresent", "gelatoCupPresent", "cupInHandoffZone",
  "visibleCupCount", "confidence", "analysisReason", "analysisEvidenceJson", "analysisAttempts", "nextRetryAt",
  "analysisLeaseUntil", "analysisLeaseToken", "lastAnalysisError", "reviewedAt", "reviewedByUserId", "reviewNotes",
  "receivedAt", "createdAt", "updatedAt",
] as const satisfies readonly (keyof FrigateHandoffVisualEvent)[];
const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
function fingerprint(row: object, keys: readonly string[]) {
  const r = row as Record<string, unknown>;
  return hash(JSON.stringify(keys.map(k => {
    if (!(k in r) || r[k] === undefined) throw Error("native_rebind_incomplete_row");
    const v = r[k];
    if (v instanceof Date && !Number.isFinite(v.getTime())) throw Error("native_rebind_invalid_timestamp");
    return [k, v instanceof Date ? v.toISOString() : v];
  })));
}
export function nativeRebindRowFingerprint(row: FrigateHandoffVisualEvent) {
  return fingerprint(row, NATIVE_REBIND_ROW_COLUMNS);
}
export function nativeRebindPreservedStateFingerprint(row: FrigateHandoffVisualEvent) {
  return fingerprint(row, NATIVE_REBIND_ROW_COLUMNS.filter(k => !["zoneId", "zoneGeometryVersion", "zoneGeometryJson", "analysisEvidenceJson"].includes(k)));
}
export function nativeRebindImmutableFingerprint(row: object) {
  return fingerprint(row, ["id", "storeId", "businessDate", "cameraName", "cupEventId", "capturedAt", "imageKey", "imageSha256", "captureMetadataJson", "evidenceOrigin", "sourceDetail", "receivedAt"]);
}
export function nativeRebindZoneFingerprint(zone: FrigateCameraZone) {
  return fingerprint(zone, ["id", "storeId", "cameraName", "zoneName", "polygonJson", "geometryVersion", "isActive", "createdAt", "updatedAt"]);
}
export function nativeZoneSnapshot(row: { zoneId?: number | null; zoneGeometryVersion?: number | null; zoneGeometryJson?: string | null }): NativeZoneSnapshot {
  return snapshotSchema.parse({ zoneId: row.zoneId, geometryVersion: row.zoneGeometryVersion, geometryJson: row.zoneGeometryJson,
    normalizedSha256: row.zoneGeometryJson ? handoffZoneConfigSha256(parseStoredHandoffZoneGeometry(row.zoneGeometryJson)) : undefined });
}

/** Reject unreadable/foreign audit instead of silently losing it on finalization. */
export function readNativeHistoricalZoneAudit(row: {
  id: number; storeId: number; businessDate: string; cupEventId: string; imageSha256: string | null;
  analysisEvidenceJson?: string | null; sourceDetail?: string | null; analysisAttempts?: number;
  zoneId?: number | null; zoneGeometryVersion?: number | null; zoneGeometryJson?: string | null;
}): HistoricalZoneRebindAudit | null {
  if (!row.analysisEvidenceJson) return null;
  let value: Record<string, unknown>;
  try { value = JSON.parse(row.analysisEvidenceJson); } catch { throw Error("native_rebind_audit_unreadable"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("native_rebind_audit_unreadable");
  if (!("historicalZoneRebindAudit" in value)) return null;
  if (row.analysisAttempts === 0) pendingNativeRepairEnvelopeSchema.parse(value);
  const audit = historicalZoneRebindAuditSchema.parse(value.historicalZoneRebindAudit);
  const last = audit.entries.at(-1)!;
  if (audit.eventId !== row.id || audit.storeId !== row.storeId || audit.businessDate !== row.businessDate
      || audit.sourceEventId !== row.cupEventId || audit.imageSha256 !== row.imageSha256
      || row.sourceDetail !== `native_local_cv_only_v1:${audit.observationId}`
      || audit.immutableFingerprint !== nativeRebindImmutableFingerprint(row)
      || JSON.stringify(last.after) !== JSON.stringify(nativeZoneSnapshot(row))) throw Error("native_rebind_audit_binding_mismatch");
  return audit;
}
