import { describe, expect, it } from "vitest";
import calibration from "./counterSizeCalibration.json";
import { hashText, LOCAL_LEDGER_PROTOCOL, parseLocalLedger, summarizeLocalLedger } from "./localCupLedger";

const day = "2026-12-05";
const at = "2026-12-05T20:48:58+00:00";
const binding = calibration.binding;
function observation(index: number, size: "chico" | "mediano" | "pint" | "litro" | "unknown") {
  const sourceEventId = `1796503738.064402-test${index}`;
  const imageSha256 = hashText(`fixture-image-${index}`);
  const box = [.48, .75, .025, .05] as [number, number, number, number];
  const reference = calibration.references.find(ref => ref.size === size);
  return {
    schema: "ojala_local_cup_observation_v1", observationId: hashText(binding.deviceId + "/handoff/" + sourceEventId),
    deviceId: binding.deviceId, cameraName: "handoff", sourceEventId, businessDate: day, startedAt: at, endedAt: null,
    detectorModelSha256: binding.detectorModelSha256, detectorScore: .8, targetBox: box,
    enteredHandoffZone: true, sourceFalsePositive: false, verification: "same_frame_local_cv", size,
    sizeBasis: size === "unknown" ? "local_model_has_no_size_classes" : "local_reference_estimate",
    ...(reference ? { sizeAssessment: {
      size, status: "classified", basis: "local_reference_estimate", reason: "matched_owner_labeled_local_references",
      classifierVersion: "ojala_counter_references_v1", modelSha256: calibration.modelSha256, imageSha256,
      referenceImageSha256: reference.image, referenceCropSha256: reference.crop, detectorSha256: calibration.detectorSha256,
      zoneSha256: binding.zoneSha256, matchedBox: box, localizationScore: .7, targetIoU: 1, distance: .12, margin: .08,
      provisional: true, generalizationValidated: false, externalAiUsed: false, notACertifiedVolume: true,
    } } : {}),
    physicalDeliveryConfirmed: false, salesCreated: false, sameFrameEvidence: {
      imageSha256, capturedAt: "2026-12-05T20:48:59+00:00", sourceMetadataSha256: hashText(`metadata-${index}`),
      sourceZoneSha256: binding.zoneSha256, targetBox: box, cupScore: .8, personDetections: 1,
      gateVersion: "isolated-size-test", inferenceLocation: "local_beelink", generativeAiUsed: false,
    },
  };
}
function parse(rows: ReturnType<typeof observation>[]) {
  const documentJson = JSON.stringify({ schemaVersion: 1, protocol: LOCAL_LEDGER_PROTOCOL,
    deviceId: binding.deviceId, cameraName: "handoff", businessDate: day, records: rows.map(row => {
      const payloadJson = JSON.stringify(row);
      return { revision: 1, payloadJson, payloadSha256: hashText(payloadJson) };
    }) });
  return parseLocalLedger({ sequence: 1, documentJson, documentSha256: hashText(documentJson) },
    "America/Mazatlan", new Date("2026-12-06T00:00:00Z"));
}

describe("existing counter calibration is not a server-side relabeling step", () => {
  it("preserves all four accepted existing-calibration sizes and source unknowns verbatim", () => {
    const rows = (["chico", "mediano", "pint", "litro", "unknown"] as const).map((size, i) => observation(i, size));
    const parsed = parse(rows);
    expect(parsed.observations.map(row => row.size)).toEqual(rows.map(row => row.size));
    const view = summarizeLocalLedger(parsed, "2026-12-05T23:12:06Z");
    expect(view.sizeBreakdown).toEqual({ chico: 1, mediano: 1, pint: 1, litro: 1, unknown: 1 });
    expect(view.provisionalSizeTargets).toBe(4);
    expect(view.records.slice(0, 4).every(row => row.sizeProvisional)).toBe(true);
    expect(view.uniquePhysicalDeliveries).toBeNull();
  });
  it("keeps one calibrated Mediano and seven usable source unknowns exactly, without inferred labels", () => {
    const rows = [observation(0, "mediano"), ...Array.from({ length: 7 }, (_, i) => observation(i + 1, "unknown"))];
    const parsed = parse(rows), view = summarizeLocalLedger(parsed, "2026-12-05T23:12:06Z");
    expect(view.sizeBreakdown).toEqual({ chico: 0, mediano: 1, pint: 0, litro: 0, unknown: 7 });
    expect(view.locallyVerifiedTargets).toBe(8);
    expect(view.provisionalSizeTargets).toBe(1);
    expect(parsed.observations.slice(1).every(row => row.size === "unknown" && row.sizeAssessment === undefined)).toBe(true);
    expect(parsed.observations.every(row => row.salesCreated === false && row.physicalDeliveryConfirmed === false)).toBe(true);
  });
});
