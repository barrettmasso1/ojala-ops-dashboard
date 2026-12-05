import type { FrigateCameraZone, FrigateHandoffVisualEvent } from "../drizzle/schema";
import { hashText, type LocalObservation } from "./localCupLedger";
import { handoffCaptureMetadataJson } from "./handoffVisualPayload";
import { validateNativeEvidence, localEvidenceSource } from "./nativeLocalEvidence";

/** Synthetic fixtures only: no production IDs, media, hashes or secrets. */
export function nativeHistoricalRebindFixture() {
  const deviceId = "00000000-0000-4000-8000-000000000001", businessDate = "2026-07-18", event = "fixture-cup-photo-001";
  const points = [{ x: .482, y: .734 }, { x: .83, y: .641 }, { x: .83, y: .76 }, { x: .509, y: .851 }, { x: .483, y: .83 }];
  const originalZone = { coordinate_system: "normalized", membership_rule: "box_bottom_center", name: "handoff_zone",
    polygon: points.map(p => [p.x, p.y]), reference_height: 1080, reference_width: 1920 };
  const originalZoneJson = JSON.stringify(originalZone), at = "2026-07-18T22:03:00.123Z";
  const source = { schema_version: 3, camera: "handoff", cup_zone: "handoff_zone", cup_event_id: event, captured_at_utc: at,
    image_sha256: "a".repeat(64), zone_geometry: originalZone, zone_config_sha256: hashText(originalZoneJson), image_dimensions: { width: 1920, height: 1080 } };
  const sourceJson = JSON.stringify(source), observationId = hashText(deviceId + "/handoff/" + event);
  const observation = { deviceId, observationId, businessDate, cameraName: "handoff", sourceEventId: event,
    startedAt: at, endedAt: null, detectorModelSha256: "c".repeat(64), detectorScore: .8, targetBox: [.1, .2, .2, .2],
    sourceFalsePositive: false, verification: "same_frame_local_cv", sourceDetectorModelHash: null, sourceDetectorType: "local",
    sameFrameEvidence: { imageSha256: source.image_sha256, capturedAt: at, originalSidecarSha256: hashText(sourceJson),
      sourceMetadataSha256: hashText(sourceJson), sourceZoneSha256: hashText(originalZoneJson), targetBox: [.1, .2, .2, .2],
      cupScore: .8, personDetections: 1, gateVersion: "fixture-local", inferenceLocation: "local_beelink", generativeAiUsed: false } } as LocalObservation;
  const upload = { deviceId, businessDate, observationId, imageDataUrl: "data:image/jpeg;base64,/9j/AAAAAAAAAAAA",
    normalizationProof: { adapter: "beelink_object_v3" as const, sourceMetadataJson: sourceJson, sourceMetadataSha256: hashText(sourceJson), sourceZoneCanonicalJson: originalZoneJson },
    capture: { ...source, schema_version: 3 as const, camera: "handoff" as const, cup_zone: "handoff_zone" as const, zone_geometry: points, zone_config_sha256: hashText(JSON.stringify(points)) } };
  const captureMetadataJson = handoffCaptureMetadataJson(validateNativeEvidence(observation, upload, "UTC"));
  const row: FrigateHandoffVisualEvent = { id: 123, storeId: 1, businessDate, cameraName: "handoff", cupEventId: event,
    imageSha256: source.image_sha256, imageKey: "fixture/private-original.jpg", imageMimeType: "image/jpeg", capturedAt: new Date("2026-07-18T22:03:00Z"),
    receivedAt: new Date("2026-07-18T22:04:00Z"), captureMetadataJson, evidenceOrigin: "verified_snapshot", analysisStatus: "pending_review",
    sourceDetail: localEvidenceSource(observation), zoneId: 1, zoneGeometryVersion: 1,
    zoneGeometryJson: JSON.stringify([{ x: .1, y: .2 }, { x: .8, y: .2 }, { x: .8, y: .9 }, { x: .2, y: .8 }]),
    aiSuggestedStatus: null, analysisModel: "platform-default-vision", personPresent: 0, gelatoCupPresent: 0, cupInHandoffZone: 0,
    visibleCupCount: 0, confidence: "low", analysisReason: "fixture unchanged reason", analysisEvidenceJson: null, analysisAttempts: 0,
    nextRetryAt: null, analysisLeaseUntil: null, analysisLeaseToken: null, lastAnalysisError: "fixture old zone blocker",
    reviewedAt: null, reviewedByUserId: null, reviewNotes: "fixture preserved notes", createdAt: new Date("2026-07-18T22:04:00Z"), updatedAt: new Date("2026-07-18T22:05:00Z") };
  const zone: FrigateCameraZone = { id: 1, storeId: 1, cameraName: "handoff", zoneName: "handoff_zone", polygonJson: JSON.stringify(points), geometryVersion: 2, isActive: 1,
    createdAt: new Date("2026-07-17T22:04:00Z"), updatedAt: new Date("2026-07-19T22:04:00Z") };
  return { deviceId, observationId, businessDate, observation, row, zone, upload, now: new Date("2026-07-20T22:04:00Z") };
}
