import { createHash } from "node:crypto";
import { hashText, type LocalObservation } from "../localCupLedger";
import type { NativeEvidenceInboxInput } from "../nativeEvidenceInbox";
export const fixtureNativeZone = [{ x: .1, y: .2 }, { x: .8, y: .2 }, { x: .8, y: .9 }];
/** Test-only sender envelope. No real device, private capture or CV certification. */
export function fixtureNativeInboxInput(event: string, image: Buffer): NativeEvidenceInboxInput {
  const deviceId = "00000000-0000-4000-8000-000000000001", businessDate = "2026-07-18", at = "2026-07-18T22:03:00.123Z";
  const imageSha256 = createHash("sha256").update(image).digest("hex"), points = fixtureNativeZone;
  const originalZone = { coordinate_system: "normalized", membership_rule: "box_bottom_center", name: "handoff_zone",
    polygon: points.map(p => [p.x, p.y]), reference_height: 1080, reference_width: 1920 };
  const originalZoneJson = JSON.stringify(originalZone);
  const source = { schema_version: 3 as const, camera: "handoff" as const, cup_zone: "handoff_zone" as const, cup_event_id: event,
    captured_at_utc: at, image_sha256: imageSha256, zone_geometry: originalZone,
    zone_config_sha256: hashText(originalZoneJson), image_dimensions: { width: 1920, height: 1080 } };
  const sourceJson = JSON.stringify(source), observationId = hashText(`${deviceId}/handoff/${event}`);
  const observation: LocalObservation = { schema: "ojala_local_cup_observation_v1", deviceId, observationId, businessDate,
    cameraName: "handoff", sourceEventId: event, startedAt: at, endedAt: null, detectorModelSha256: "c".repeat(64),
    detectorScore: .8, targetBox: [.1, .2, .2, .2], enteredHandoffZone: true, sourceFalsePositive: false,
    verification: "same_frame_local_cv", size: "unknown", sizeBasis: "local_model_has_no_size_classes",
    physicalDeliveryConfirmed: false, salesCreated: false,
    sameFrameEvidence: { imageSha256, capturedAt: at, originalSidecarSha256: hashText(sourceJson),
      sourceMetadataSha256: hashText(sourceJson), sourceZoneSha256: hashText(originalZoneJson), targetBox: [.1, .2, .2, .2],
      cupScore: .8, personDetections: 1, gateVersion: "fixture-only-not-certified", inferenceLocation: "local_beelink", generativeAiUsed: false } };
  return { apiKey: "fixture-machine-key-not-production", deviceId, businessDate, observationId,
    imageDataUrl: `data:image/jpeg;base64,${image.toString("base64")}`, sourceObservationJson: JSON.stringify(observation),
    normalizationProof: { adapter: "beelink_object_v3", sourceMetadataJson: sourceJson, sourceMetadataSha256: hashText(sourceJson),
      sourceZoneCanonicalJson: originalZoneJson },
    capture: { ...source, zone_geometry: points, zone_config_sha256: hashText(JSON.stringify(points)) } };
}
