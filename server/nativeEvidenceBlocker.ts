import type { PersistedHandoffRow } from "./handoffDurableReceipt";
import { parseHandoffCaptureMetadata } from "./handoffVisualPayload";
import { isHandoffCaptureZoneCoherent, parseStoredHandoffZoneGeometry } from "./handoffZoneGeometry";

export const NATIVE_VALIDATION_BLOCKER_PROTOCOL = "ojala_local_validation_blocker_v1";
export type NativeValidationBlockerReason =
  | "awaiting_zone_configuration"
  | "zone_metadata_mismatch"
  | "stored_zone_metadata_invalid";

export type NativeValidationBlocker = {
  protocol: typeof NATIVE_VALIDATION_BLOCKER_PROTOCOL;
  status: "blocked";
  reason: NativeValidationBlockerReason;
  retryable: false;
  actionRequired: "authenticated_store_zone_review";
};

/**
 * Read-only explanation, not a validation proof. Called only after the native
 * receipt has checked source, tenant and original capture identity. Never
 * adopts a capture-side polygon or changes a stored event or human decision.
 */
export function nativeEvidenceZoneBlocker(row: PersistedHandoffRow): NativeValidationBlocker | null {
  if (row.analysisStatus !== "pending_review"
      || row.reviewedAt != null || row.reviewedByUserId != null) return null;
  const blocked = (reason: NativeValidationBlockerReason): NativeValidationBlocker => ({
    protocol: NATIVE_VALIDATION_BLOCKER_PROTOCOL,
    status: "blocked",
    reason,
    retryable: false,
    actionRequired: "authenticated_store_zone_review",
  });
  if (!row.zoneId || !row.zoneGeometryVersion || !row.zoneGeometryJson) {
    return blocked("awaiting_zone_configuration");
  }
  try {
    const saved = JSON.parse(row.captureMetadataJson ?? "{}");
    const metadata = parseHandoffCaptureMetadata({
      camera: saved.camera, cupZone: saved.cup_zone, cupEventId: saved.cup_event_id,
      capturedAtUtc: saved.captured_at_utc, imageSha256: saved.image_sha256,
      schemaVersion: saved.schema_version, zoneGeometry: saved.zone_geometry,
      zoneConfigSha256: saved.zone_config_sha256, imageDimensions: saved.image_dimensions,
    });
    if (metadata.schemaVersion !== 3 || !metadata.capturedZoneGeometry
        || !metadata.capturedZoneConfigSha256) return blocked("stored_zone_metadata_invalid");
    const coherent = isHandoffCaptureZoneCoherent({
      capturedGeometry: metadata.capturedZoneGeometry,
      capturedConfigSha256: metadata.capturedZoneConfigSha256,
      serverGeometry: parseStoredHandoffZoneGeometry(row.zoneGeometryJson),
    });
    return coherent ? null : blocked("zone_metadata_mismatch");
  } catch {
    // Exact allowlist only: no exception text, geometry or credentials returned.
    return blocked("stored_zone_metadata_invalid");
  }
}
