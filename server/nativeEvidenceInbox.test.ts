import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { hashText, type LocalObservation } from "./localCupLedger";
import { handoffCaptureMetadataJson } from "./handoffVisualPayload";
import { isDeferredAnalysisDue, isDeferredHandoffSource, type PersistedHandoffRow } from "./handoffDurableReceipt";
import { createNativeInboxTask } from "./nativeInboxAnalysis";
import { isNativeLocalEvidenceSource, localEvidenceSource } from "./nativeLocalEvidence";
import {
  ingestNativeEvidenceInbox,
  readNativeEvidenceInboxReceipt,
  nativeEvidenceInboxReceiptInput,
  isNativeEvidenceInboxSource,
  nativeEvidenceInboxInput,
  nativeInboxReceipt,
  NATIVE_EVIDENCE_INBOX_RECEIPT,
  NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX,
  requireNativeInboxRowIdentity,
  validateNativeInboxEnvelope,
  type NativeEvidenceInboxInput,
  type NativeInboxDependencies,
} from "./nativeEvidenceInbox";

// Synthetic transport bytes only. These tests neither run CV nor certify a cup.
const now = new Date("2026-07-20T22:04:00Z");
function fixture(event = "fixture-inbox-photo-001") {
  const deviceId = "00000000-0000-4000-8000-000000000001";
  const businessDate = "2026-07-18", at = "2026-07-18T22:03:00.123Z";
  const image = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3, 4, 5, 6, 7]);
  const imageSha256 = createHash("sha256").update(image).digest("hex");
  const points = [{ x: .1, y: .2 }, { x: .8, y: .2 }, { x: .8, y: .9 }];
  const originalZone = { coordinate_system: "normalized", membership_rule: "box_bottom_center", name: "handoff_zone",
    polygon: points.map(p => [p.x, p.y]), reference_height: 1080, reference_width: 1920 };
  const originalZoneJson = JSON.stringify(originalZone);
  const source = { schema_version: 3, camera: "handoff", cup_zone: "handoff_zone", cup_event_id: event,
    captured_at_utc: at, image_sha256: imageSha256, zone_geometry: originalZone,
    zone_config_sha256: hashText(originalZoneJson), image_dimensions: { width: 1920, height: 1080 } };
  const sourceJson = JSON.stringify(source), observationId = hashText(`${deviceId}/handoff/${event}`);
  const observation: LocalObservation = {
    schema: "ojala_local_cup_observation_v1", deviceId, observationId, businessDate,
    cameraName: "handoff", sourceEventId: event, startedAt: at, endedAt: null,
    detectorModelSha256: "c".repeat(64), detectorScore: .8, targetBox: [.1, .2, .2, .2],
    enteredHandoffZone: true, sourceFalsePositive: false, verification: "same_frame_local_cv",
    size: "unknown", sizeBasis: "local_model_has_no_size_classes", physicalDeliveryConfirmed: false, salesCreated: false,
    sameFrameEvidence: { imageSha256, capturedAt: at, originalSidecarSha256: hashText(sourceJson),
      sourceMetadataSha256: hashText(sourceJson), sourceZoneSha256: hashText(originalZoneJson),
      targetBox: [.1, .2, .2, .2], cupScore: .8, personDetections: 1,
      gateVersion: "fixture-only-not-certified", inferenceLocation: "local_beelink", generativeAiUsed: false },
  };
  const input: NativeEvidenceInboxInput = {
    apiKey: "fixture-no-real-credentials", deviceId, businessDate, observationId,
    imageDataUrl: `data:image/jpeg;base64,${image.toString("base64")}`,
    sourceObservationJson: JSON.stringify(observation),
    normalizationProof: { adapter: "beelink_object_v3", sourceMetadataJson: sourceJson,
      sourceMetadataSha256: hashText(sourceJson), sourceZoneCanonicalJson: originalZoneJson },
    capture: { ...source, schema_version: 3, camera: "handoff", cup_zone: "handoff_zone",
      zone_geometry: points, zone_config_sha256: hashText(JSON.stringify(points)) },
  };
  const envelope = validateNativeInboxEnvelope(input, "UTC", now);
  const row: PersistedHandoffRow = {
    id: 123, storeId: 1, businessDate, cameraName: "handoff", cupEventId: event,
    imageSha256, imageKey: "fixture/private-inbox.jpg", capturedAt: new Date("2026-07-18T22:03:00Z"),
    receivedAt: new Date("2026-07-18T22:04:00Z"), captureMetadataJson: handoffCaptureMetadataJson(envelope.metadata),
    evidenceOrigin: "verified_snapshot", analysisStatus: "pending_review", sourceDetail: envelope.sourceDetail,
    analysisModel: "platform-default-vision", analysisAttempts: 0, analysisEvidenceJson: null,
    reviewedAt: null, reviewedByUserId: null, zoneId: null, zoneGeometryVersion: null, zoneGeometryJson: null,
  };
  return { input, observation, envelope, row };
}
const store = { id: 1, timezone: "UTC" };
function dependencies(row: PersistedHandoffRow, initial: PersistedHandoffRow | null = null) {
  const readCapture = vi.fn(async () => initial);
  const readById = vi.fn(async () => row);
  const process = vi.fn(async () => ({ eventId: row.id }));
  const deps: NativeInboxDependencies = { readCapture, readById, process };
  return { deps, readCapture, readById, process };
}
function changeObservation(input: NativeEvidenceInboxInput, change: (value: LocalObservation) => void) {
  const observation = JSON.parse(input.sourceObservationJson) as LocalObservation;
  change(observation);
  input.sourceObservationJson = JSON.stringify(observation);
}

describe("native inbox sender envelope only", () => {
  it("accepts a matching JPEG and normalization without certifying the sender's CV", () => {
    const f = fixture();
    expect(nativeEvidenceInboxInput.parse(f.input)).toEqual(f.input);
    expect(f.envelope.sourceObservationSha256).toBe(hashText(f.input.sourceObservationJson));
    expect(f.envelope.sourceDetail).toBe(`${NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX}${f.input.deviceId}:${f.input.observationId}:${hashText(f.input.sourceObservationJson)}`);
  });
  it("rejects client tenant and source overrides", () => {
    const f = fixture();
    expect(() => nativeEvidenceInboxInput.parse({ ...f.input, storeId: 2 })).toThrow();
    expect(() => nativeEvidenceInboxInput.parse({ ...f.input, sourceDetail: "verified_snapshot" })).toThrow();
  });
  it("requires a strict sourceObservationJson", () => {
    const f = fixture();
    f.input.sourceObservationJson = JSON.stringify({ ...f.observation, certifiedCv: true });
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow("Invalid inbox");
    f.input.sourceObservationJson = "null";
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow("Invalid inbox");
  });
  it.each(["deviceId", "businessDate", "observationId"] as const)("binds sender observation %s", key => {
    const f = fixture();
    if (key === "deviceId") f.input.deviceId = "00000000-0000-4000-8000-000000000002";
    if (key === "businessDate") f.input.businessDate = "2026-07-17";
    if (key === "observationId") f.input.observationId = "b".repeat(64);
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow("Invalid inbox");
  });
  it("recomputes device/camera/event observation identity", () => {
    const f = fixture();
    f.input.observationId = "b".repeat(64);
    changeObservation(f.input, o => { o.observationId = f.input.observationId; });
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow("Invalid inbox");
  });
  it("validates JPEG hash even for an already persisted replay", async () => {
    const f = fixture(), d = dependencies(f.row, f.row);
    f.input.imageDataUrl = `data:image/jpeg;base64,${Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5, 6]).toString("base64")}`;
    await expect(ingestNativeEvidenceInbox(f.input, store, d.deps, now)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(d.readCapture).not.toHaveBeenCalled();
    expect(d.process).not.toHaveBeenCalled();
  });
  it("rejects non-JPEG bytes and corrupted bytes", () => {
    const f = fixture();
    f.input.imageDataUrl = "data:image/jpeg;base64,AAAAAAAAAAAAAAAA";
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow();
    f.input.imageDataUrl = "data:image/png;base64,iVBORw0KGgoAAAAAAAAAAA==";
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow();
  });
  it.each(["sourceMetadataJson", "sourceZoneCanonicalJson"] as const)("rejects substituted %s", key => {
    const f = fixture();
    f.input.normalizationProof[key] += " ";
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow();
  });
  it("rejects capture timestamp replacement", () => {
    const f = fixture();
    f.input.capture.captured_at_utc = "2026-07-18T22:03:01.123Z";
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow();
  });
  it("uses authenticated store timezone and rejects future evidence", () => {
    const f = fixture();
    expect(() => validateNativeInboxEnvelope(f.input, "Asia/Tokyo", now)).toThrow();
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", new Date("2026-07-17T00:00:00Z"))).toThrow();
  });
  it("binds capture to observation start/end", () => {
    const f = fixture();
    changeObservation(f.input, o => { o.startedAt = "2026-07-18T22:04:00Z"; });
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow();
    f.input.sourceObservationJson = JSON.stringify(f.observation);
    changeObservation(f.input, o => { o.endedAt = "2026-07-18T21:00:00Z"; });
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow();
  });
  it("rejects raw detector-only or rejected claims without fabricating missing CV evidence", () => {
    const f = fixture();
    changeObservation(f.input, o => { o.verification = "detector_track_only"; o.sameFrameEvidence = null; });
    expect(() => validateNativeInboxEnvelope(f.input, "UTC", now)).toThrow();
  });
});

describe("native inbox read-before-process and confirmed receipt", () => {
  it.each(["fixture-inbox-photo-B", "fixture-inbox-photo-C"])("persists %s only through deferred ingestion", async event => {
    const f = fixture(event), d = dependencies(f.row);
    const result = await ingestNativeEvidenceInbox(f.input, store, d.deps, now);
    expect(d.readCapture).toHaveBeenCalledWith({ storeId: 1, businessDate: f.input.businessDate,
      cameraName: "handoff", cupEventId: event });
    expect(d.process).toHaveBeenCalledOnce();
    expect(d.process).toHaveBeenCalledWith({ storeId: 1, storeTimeZone: "UTC", metadata: f.envelope.metadata,
      imageDataUrl: f.input.imageDataUrl, evidenceOrigin: "verified_snapshot", sourceDetail: f.envelope.sourceDetail,
      requiredSourceDetail: f.envelope.sourceDetail, deferAnalysis: true });
    expect(d.readById).toHaveBeenCalledWith({ storeId: 1, id: f.row.id });
    expect(result).toMatchObject({ success: true, disposition: "evidence_persisted", retryable: false,
      receipt: { protocol: NATIVE_EVIDENCE_INBOX_RECEIPT, status: "recibido_sin_validar", authority: "ingestion_only",
        eventId: 123, imageSha256: f.row.imageSha256, provenance: "inbox", analysisStatus: "pending_review",
        sourceObservationAuthority: "sender_supplied_envelope_only", automaticValidation: null,
        nativeProofCreated: false, externalAiInvoked: false, physicalDeliveryCountCreated: false, countsAreSales: false } });
    expect(result.receipt).not.toHaveProperty("objectFence");
  });
  it("does not enter the processor for existing native A or change its decision", async () => {
    const f = fixture("fixture-original-native-A");
    f.row.sourceDetail = localEvidenceSource(f.observation);
    f.row.analysisStatus = "approved_by_ai";
    f.row.analysisModel = "ojala_local_cv_proof_v1";
    f.row.analysisAttempts = 1;
    f.row.analysisEvidenceJson = '{"fixture":"preexisting-original-proof"}';
    f.row.reviewNotes = "preserve all prior notes";
    const original = structuredClone(f.row), d = dependencies(f.row, f.row);
    const result = await ingestNativeEvidenceInbox(f.input, store, d.deps, now);
    expect(d.process).not.toHaveBeenCalled();
    expect(f.row).toEqual(original);
    expect(result.receipt).toMatchObject({ eventId: original.id, imageSha256: original.imageSha256,
      provenance: "original_native", analysisStatus: "approved_by_ai", authority: "ingestion_only", automaticValidation: null });
  });
  it.each(["approved_by_manager", "discarded_by_manager"])("replays %s without touching a decision", async status => {
    const f = fixture();
    f.row.analysisStatus = status; f.row.reviewedAt = now; f.row.reviewedByUserId = 42;
    const original = structuredClone(f.row), d = dependencies(f.row, f.row);
    const result = await ingestNativeEvidenceInbox(f.input, store, d.deps, now);
    expect(result.receipt).toMatchObject({ analysisStatus: status, reviewedByUserId: 42, unreviewed: false });
    expect(d.process).not.toHaveBeenCalled();
    expect(f.row).toEqual(original);
  });
  it.each(["storeId", "businessDate", "cameraName", "cupEventId", "imageSha256", "evidenceOrigin", "sourceDetail"])("rejects mismatched initial %s before the processor", async key => {
    const f = fixture();
    const initial = { ...f.row, [key]: key === "storeId" ? 2 : "other-provenance" };
    const d = dependencies(f.row, initial);
    await expect(ingestNativeEvidenceInbox(f.input, store, d.deps, now)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(d.process).not.toHaveBeenCalled();
  });
  it("binds same-event replay to original sender JSON bytes", async () => {
    const f = fixture(), d = dependencies(f.row, f.row);
    f.input.sourceObservationJson += " ";
    await expect(ingestNativeEvidenceInbox(f.input, store, d.deps, now)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(d.process).not.toHaveBeenCalled();
  });
  it("only resumes incomplete pending inbox rows with exact provenance", async () => {
    const f = fixture(), d = dependencies(f.row, { ...f.row, imageKey: null });
    await ingestNativeEvidenceInbox(f.input, store, d.deps, now);
    expect(d.process).toHaveBeenCalledOnce();
  });
  it("does not complete an image-less original native row", async () => {
    const f = fixture(), initial = { ...f.row, imageKey: null, sourceDetail: localEvidenceSource(f.observation) };
    const d = dependencies(f.row, initial);
    await expect(ingestNativeEvidenceInbox(f.input, store, d.deps, now)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(d.process).not.toHaveBeenCalled();
  });
  it("rejects missing SQL readback or missing stored image", async () => {
    const f = fixture(), d = dependencies(f.row);
    d.deps.readById = vi.fn(async () => null);
    await expect(ingestNativeEvidenceInbox(f.input, store, d.deps, now)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    d.deps.readById = vi.fn(async () => ({ ...f.row, imageKey: null }));
    await expect(ingestNativeEvidenceInbox(f.input, store, d.deps, now)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
  it("rejects a readback with substituted content", async () => {
    const f = fixture(), d = dependencies({ ...f.row, imageSha256: "e".repeat(64) });
    await expect(ingestNativeEvidenceInbox(f.input, store, d.deps, now)).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("requires readback even for existing evidence", async () => {
    const f = fixture(), d = dependencies(f.row, f.row);
    d.deps.readById = vi.fn(async () => null);
    await expect(ingestNativeEvidenceInbox(f.input, store, d.deps, now)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(d.process).not.toHaveBeenCalled();
  });
  it("deduplicates an original native row that wins the reservation race without rewriting it", async () => {
    const f = fixture(), native = { ...f.row, sourceDetail: localEvidenceSource(f.observation), analysisStatus: "approved_by_manager",
      reviewedAt: now, reviewedByUserId: 42 };
    const d = dependencies(native);
    d.deps.readCapture = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(native);
    d.deps.process = vi.fn(async () => { throw Error("native_evidence_source_conflict"); });
    const result = await ingestNativeEvidenceInbox(f.input, store, d.deps, now);
    expect(result.receipt).toMatchObject({ eventId: native.id, imageSha256: native.imageSha256,
      provenance: "original_native", analysisStatus: "approved_by_manager" });
  });
  it("does not acknowledge a conflicting winner after processor failure", async () => {
    const f = fixture(), conflict = { ...f.row, sourceDetail: "different-route" }, d = dependencies(conflict);
    d.deps.readCapture = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(conflict);
    d.deps.process = vi.fn(async () => { throw Error("source_conflict"); });
    await expect(ingestNativeEvidenceInbox(f.input, store, d.deps, now)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(d.readById).not.toHaveBeenCalled();
  });
});

describe("native inbox cannot acquire CV or worker authority", () => {
  it("uses a distinct source that is excluded by the deferred worker selector", () => {
    const { envelope, row } = fixture();
    expect(isNativeEvidenceInboxSource(envelope.sourceDetail)).toBe(true);
    expect(isNativeLocalEvidenceSource(envelope.sourceDetail)).toBe(false);
    expect(isDeferredHandoffSource(envelope.sourceDetail)).toBe(false);
    expect(isNativeEvidenceInboxSource(localEvidenceSource(fixture().observation))).toBe(false);
    expect(isDeferredAnalysisDue({ ...row, imageKey: row.imageKey, zoneId: 1, zoneGeometryVersion: 1,
      zoneGeometryJson: "[]", analysisAttempts: 0, analysisLeaseUntil: null, nextRetryAt: null }, now)).toBe(false);
  });
  it.each(["analysisAttempts", "analysisEvidenceJson", "analysisModel", "analysisStatus"])("rejects unexpected inbox machine authority in %s", key => {
    const f = fixture();
    const value = { analysisAttempts: 1, analysisEvidenceJson: "{}", analysisModel: "ojala_local_cv_proof_v1", analysisStatus: "approved_by_ai" }[key];
    expect(() => requireNativeInboxRowIdentity({ ...f.row, [key]: value }, f.envelope, 1)).toThrow("automatic analysis authority");
  });
  it("verifies saved normalization rather than acknowledging the hash alone", () => {
    const f = fixture(), saved = JSON.parse(f.row.captureMetadataJson!);
    saved.normalization_audit.sourceMetadataJson += " ";
    expect(() => nativeInboxReceipt({ ...f.row, captureMetadataJson: JSON.stringify(saved) }, f.envelope, 1)).toThrow("normalization provenance");
  });
  it("rejects an inconsistent existing manager identity", () => {
    const f = fixture();
    expect(() => nativeInboxReceipt({ ...f.row, reviewedAt: now, reviewedByUserId: null }, f.envelope, 1)).toThrow("review identity");
  });
  it.each(["validated", "requires_review"] as const)("reconciles a processed %s task without upload, reset or native proof", async status => {
    const f = fixture();
    const task = { ...createNativeInboxTask({ storeId: 1, eventId: f.row.id, imageSha256: f.row.imageSha256!,
      sourceDetail: f.row.sourceDetail!, captureMetadataJson: f.row.captureMetadataJson! }, now), status, attempts: 2 };
    f.row.analysisAttempts = 2; f.row.analysisEvidenceJson = JSON.stringify({ nativeInboxTask: task,
      cupDescriptions: [{ slot: 1, size: "unknown", source: "unknown", note: "" }] });
    const original = structuredClone(f.row), d = dependencies(f.row, f.row);
    const result = await ingestNativeEvidenceInbox(f.input, store, d.deps, now);
    expect(result.receipt).toMatchObject({ automaticProcessingRequested: true, inboxProcessing: { status, attempts: 2 }, automaticValidation: null, nativeProofCreated: false });
    expect(d.process).not.toHaveBeenCalled(); expect(f.row).toEqual(original);
  });
  it.each(["storeId", "eventId", "imageSha256", "captureMetadataJsonSHA", "attempts"])("rejects task substitution in %s", key => {
    const f = fixture(), task = createNativeInboxTask({ storeId: 1, eventId: f.row.id, imageSha256: f.row.imageSha256!,
      sourceDetail: f.row.sourceDetail!, captureMetadataJson: f.row.captureMetadataJson! }, now);
    Object.assign(task, { [key]: ["storeId", "eventId", "attempts"].includes(key) ? 99 : "f".repeat(64) });
    f.row.analysisEvidenceJson = JSON.stringify({ nativeInboxTask: task });
    expect(() => nativeInboxReceipt(f.row, f.envelope, 1)).toThrow("automatic analysis authority");
  });
});


describe("metadata-only photo receipt reconciliation", () => {
  const receiptInput = () => { const f = fixture(); const { imageDataUrl, ...input } = f.input; return { f, input }; };
  it("reads a persisted photo without image bytes, processing, ledger or finalization", async () => {
    const { f, input } = receiptInput(), d = dependencies(f.row, f.row);
    expect(nativeEvidenceInboxReceiptInput.safeParse(input).success).toBe(true);
    const result = await readNativeEvidenceInboxReceipt(input, store, d.deps, now);
    expect(result).toMatchObject({ eventId: 123, authority: "ingestion_only", automaticValidation: null, persisted: true });
    expect(d.process).not.toHaveBeenCalled(); expect(d.readById).toHaveBeenCalledOnce();
  });
  it("forbids hidden image bytes or tenant overrides in read-only input", () => {
    const { f, input } = receiptInput();
    expect(nativeEvidenceInboxReceiptInput.safeParse(f.input).success).toBe(false);
    expect(nativeEvidenceInboxReceiptInput.safeParse({ ...input, storeId: 2 }).success).toBe(false);
  });
  it("returns absent only for absent SQL row or incomplete image", async () => {
    const { f, input } = receiptInput(), d = dependencies(f.row);
    await expect(readNativeEvidenceInboxReceipt(input, store, d.deps, now)).resolves.toBeNull();
    d.readCapture.mockResolvedValueOnce({ ...f.row, imageKey: null });
    await expect(readNativeEvidenceInboxReceipt(input, store, d.deps, now)).resolves.toBeNull();
    expect(d.process).not.toHaveBeenCalled();
  });
  it("keeps failed SQL read as an error, not absence", async () => {
    const { f, input } = receiptInput(), d = dependencies(f.row);
    d.readCapture.mockRejectedValueOnce(Error("fixture SQL unavailable"));
    await expect(readNativeEvidenceInboxReceipt(input, store, d.deps, now)).rejects.toThrow("SQL unavailable");
  });
  it("rejects a concurrent identity change on independent readback", async () => {
    const { f, input } = receiptInput(), d = dependencies({ ...f.row, imageSha256: "f".repeat(64) }, f.row);
    await expect(readNativeEvidenceInboxReceipt(input, store, d.deps, now)).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("reconciles the original native A while retaining its source and review", async () => {
    const { f, input } = receiptInput(); f.row.sourceDetail = localEvidenceSource(f.observation);
    const saved = structuredClone(f.row), d = dependencies(f.row, f.row);
    await expect(readNativeEvidenceInboxReceipt(input, store, d.deps, now)).resolves.toMatchObject({ provenance: "original_native", eventId: f.row.id });
    expect(f.row).toEqual(saved); expect(d.process).not.toHaveBeenCalled();
  });
});
