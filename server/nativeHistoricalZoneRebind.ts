import { z } from "zod";
import type { FrigateCameraZone, FrigateHandoffVisualEvent } from "../drizzle/schema";
import type { LocalObservation } from "./localCupLedger";
import { parseHandoffCaptureMetadata } from "./handoffVisualPayload";
import { validateVerifiedZoneNormalization } from "./handoffZoneNormalization";
import { parseStoredHandoffZoneGeometry } from "./handoffZoneGeometry";
import { buildNativeAutomaticValidationProof, nativeEvidenceReceipt, requireEvidenceObservation } from "./nativeLocalEvidence";
import {
  historicalZoneRebindAuditSchema, nativeRebindImmutableFingerprint, nativeRebindPreservedStateFingerprint,
  nativeRebindRowFingerprint, nativeRebindZoneFingerprint, nativeZoneSnapshot, readNativeHistoricalZoneAudit,
  type HistoricalZoneRebindAudit, type NativeRebindLedgerBinding,
} from "./nativeHistoricalZoneAudit";

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const nativeHistoricalRebindPreviewInput = z.object({
  deviceId: z.string().uuid(), eventIds: z.array(z.number().int().positive()).min(1).max(25),
}).strict().refine(v => new Set(v.eventIds).size === v.eventIds.length, "Duplicate event IDs");
export const nativeHistoricalRebindCommitInput = z.object({
  eventId: z.number().int().positive(), deviceId: z.string().uuid(), businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), observationId: sha,
  expectedRowFingerprint: sha, expectedActiveZoneFingerprint: sha, expectedActiveZoneVersion: z.number().int().positive(),
}).strict();
export type NativeHistoricalRebindCommitInput = z.infer<typeof nativeHistoricalRebindCommitInput>;

export function requireNativeRebindAdministrator(actor: { id: number; storeId: number; role: string }) {
  if (actor.role !== "admin" || actor.storeId !== 1 || !Number.isSafeInteger(actor.id) || actor.id < 1) throw Error("native_rebind_forbidden");
}
export function nativeRebindObservationId(row: FrigateHandoffVisualEvent) {
  const matched = row.sourceDetail?.match(/^native_local_cv_only_v1:([a-f0-9]{64})$/);
  if (!matched) throw Error("native_rebind_native_source_required");
  return matched[1];
}
export function nativeRebindTarget(zone: FrigateCameraZone) {
  if (zone.storeId !== 1 || zone.cameraName !== "handoff" || zone.zoneName !== "handoff_zone" || zone.isActive !== 1) throw Error("native_rebind_active_zone_required");
  const snapshot = nativeZoneSnapshot({ zoneId: zone.id, zoneGeometryVersion: zone.geometryVersion, zoneGeometryJson: zone.polygonJson });
  return { zoneId: snapshot.zoneId, geometryVersion: snapshot.geometryVersion, normalizedSha256: snapshot.normalizedSha256,
    fingerprint: nativeRebindZoneFingerprint(zone), points: parseStoredHandoffZoneGeometry(zone.polygonJson).points };
}

/** Only the configured zone is proposed. Capture geometry is never a target. */
export function planNativeHistoricalZoneRebind(input: {
  row: FrigateHandoffVisualEvent; zone: FrigateCameraZone; observation: LocalObservation | null;
  deviceId: string; timeZone: string; now: Date;
}) {
  const { row, zone, now, timeZone } = input;
  if (row.storeId !== 1) throw Error("native_rebind_tenant_mismatch");
  const observationId = nativeRebindObservationId(row);
  const observation = requireEvidenceObservation(input.observation, { deviceId: input.deviceId, businessDate: row.businessDate, observationId }, true);
  const target = nativeRebindTarget(zone);
  if (row.analysisStatus !== "pending_review" || row.analysisAttempts !== 0 || row.reviewedAt !== null || row.reviewedByUserId !== null) throw Error("native_rebind_unreviewed_pending_required");
  if (row.analysisLeaseToken !== null && row.analysisLeaseToken !== "") throw Error("native_rebind_lease_token_present");
  if (row.analysisLeaseUntil && (!(row.analysisLeaseUntil instanceof Date) || !Number.isFinite(row.analysisLeaseUntil.getTime()) || row.analysisLeaseUntil > now)) throw Error("native_rebind_live_lease");
  if (row.imageMimeType !== "image/jpeg" || !row.imageKey) throw Error("native_rebind_original_photo_required");
  const originalSnapshot = nativeZoneSnapshot(row); // already bound, valid snapshot only
  const audit = readNativeHistoricalZoneAudit(row);
  if (row.analysisEvidenceJson && !audit) throw Error("native_rebind_analysis_evidence_conflict");
  if (audit && audit.deviceId !== input.deviceId) throw Error("native_rebind_audit_device_mismatch");
  const saved = JSON.parse(row.captureMetadataJson);
  const capture = parseHandoffCaptureMetadata({ camera: saved.camera, cupZone: saved.cup_zone, cupEventId: saved.cup_event_id,
    capturedAtUtc: saved.captured_at_utc, imageSha256: saved.image_sha256, schemaVersion: saved.schema_version,
    zoneGeometry: saved.zone_geometry, zoneConfigSha256: saved.zone_config_sha256, imageDimensions: saved.image_dimensions });
  if (!saved.normalization_audit) throw Error("native_rebind_original_normalization_required");
  // Revalidate original bytes, zone meaning, dimensions, image and exact capture
  // identity. Merely matching a previously stored audit hash is insufficient.
  const normalized = validateVerifiedZoneNormalization(saved.normalization_audit, capture);
  if (normalized.sourceMetadataSha256 !== observation.sameFrameEvidence!.originalSidecarSha256
      || normalized.sourceZoneConfigSha256 !== observation.sameFrameEvidence!.sourceZoneSha256
      || saved.normalization_audit.sourceZoneConfigSha256 !== normalized.sourceZoneConfigSha256
      || saved.normalization_audit.normalizedZoneConfigSha256 !== normalized.normalizedZoneConfigSha256) throw Error("native_rebind_original_normalization_mismatch");
  const candidate = { ...row, zoneId: zone.id, zoneGeometryVersion: zone.geometryVersion, zoneGeometryJson: zone.polygonJson };
  // Existing identity/capture/time/tenant-day/local-CV proof guards are reused
  // with ONLY the candidate snapshot changed, in memory. This is not persisted
  // proof and does not approve the row or invoke any model.
  // The old audit binds the old snapshot, so omit bookkeeping for this in-memory
  // proof check only; every actual read and write validates/preserves the audit.
  buildNativeAutomaticValidationProof(observation, { ...candidate, analysisEvidenceJson: null }, timeZone, now);
  const receipt = nativeEvidenceReceipt(row, observation, 1);
  if (!receipt) throw Error("native_rebind_native_receipt_required");
  const rowFingerprint = nativeRebindRowFingerprint(row);
  const unchanged = row.zoneId === zone.id && row.zoneGeometryVersion === zone.geometryVersion && row.zoneGeometryJson === zone.polygonJson;
  return { observation, candidate, audit, receipt, target, originalSnapshot, rowFingerprint,
    status: unchanged ? "already_repaired" as const : "eligible" as const,
    commitInput: { eventId: row.id, deviceId: input.deviceId, businessDate: row.businessDate, observationId,
      expectedRowFingerprint: rowFingerprint, expectedActiveZoneFingerprint: target.fingerprint, expectedActiveZoneVersion: target.geometryVersion } };
}
export function appendNativeHistoricalZoneAudit(plan: ReturnType<typeof planNativeHistoricalZoneRebind>, row: FrigateHandoffVisualEvent, administratorUserId: number, now: Date, ledgerVersionBinding?:NativeRebindLedgerBinding): HistoricalZoneRebindAudit {
  return historicalZoneRebindAuditSchema.parse({
    ...(plan.audit ?? { protocol: "ojala_native_historical_zone_rebind_v1", eventId: row.id, storeId: 1,
      deviceId: plan.observation.deviceId, businessDate: row.businessDate, observationId: plan.observation.observationId,
      sourceEventId: row.cupEventId, imageSha256: row.imageSha256, immutableFingerprint: nativeRebindImmutableFingerprint(row) }),
    entries: [...(plan.audit?.entries ?? []), { administratorUserId, reboundAt: now.toISOString(),
      expectedRowFingerprint: plan.rowFingerprint, preservedStateFingerprint: nativeRebindPreservedStateFingerprint(row),
      activeZoneFingerprint: plan.target.fingerprint, before: plan.originalSnapshot, after: nativeZoneSnapshot(plan.candidate),
      ...(ledgerVersionBinding?{ledgerVersionBinding}:{}) }],
  });
}

/** Idempotent retry is accepted only for the exact last successful operation,
 * with untouched pending review/analysis state and the identical active zone. */
export function isExactNativeRebindReplay(plan: ReturnType<typeof planNativeHistoricalZoneRebind>, row: FrigateHandoffVisualEvent, input: NativeHistoricalRebindCommitInput) {
  const last = plan.audit?.entries.at(-1);
  return plan.status === "already_repaired" && !!last && last.expectedRowFingerprint === input.expectedRowFingerprint
    && last.activeZoneFingerprint === input.expectedActiveZoneFingerprint
    && last.preservedStateFingerprint === nativeRebindPreservedStateFingerprint(row);
}
