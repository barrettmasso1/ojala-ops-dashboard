import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { describeCameraCups, encodeCupReviewNotes } from "../shared/cupDescriptions";
import { nativeInboxProcessingView, nativeInboxTaskFromRow, parseNativeInboxTask, nativeInboxTaskMatchesRow } from "../shared/nativeInboxProcessing";
import { createNativeInboxTask, isNativeInboxAnalysisDue, processNativeInboxTask,
  nativeInboxEvidenceWithTask, type NativeInboxAnalysisDependencies } from "./nativeInboxAnalysis";
import { nativeHistoricalRebindFixture } from "./nativeHistoricalZoneRebind.fixture";
import { classifyHandoffVisualResult } from "./handoffVisualAnalysis";
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const bytes = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 0xff, 0xd9]);
function fixture() {
  const f = nativeHistoricalRebindFixture(), row = f.row;
  const capture = JSON.parse(row.captureMetadataJson);
  capture.image_sha256 = sha(bytes);
  const source = JSON.parse(capture.normalization_audit.sourceMetadataJson);
  source.image_sha256 = sha(bytes);
  capture.normalization_audit.sourceMetadataJson = JSON.stringify(source);
  capture.normalization_audit.sourceMetadataSha256 = sha(JSON.stringify(source));
  row.captureMetadataJson = JSON.stringify(capture); row.imageSha256 = sha(bytes);
  row.sourceDetail = `native_evidence_inbox_v1:${f.deviceId}:${f.observationId}:${sha("synthetic-observation")}`;
  row.imageKey = `native-evidence-inbox-images/store-1/handoff/${row.cupEventId}-${row.imageSha256}.jpg`;
  const task = createNativeInboxTask({ storeId: 1, eventId: row.id, imageSha256: row.imageSha256,
    sourceDetail: row.sourceDetail, captureMetadataJson: row.captureMetadataJson }, f.now);
  row.analysisEvidenceJson = JSON.stringify({ nativeInboxTask: task, other: { preserved: true } });
  let current = f.now, serial = 0;
  const analysis = classifyHandoffVisualResult({ person_present: true, gelato_cup_present: true,
    cup_in_handoff_zone: true, visible_cup_count: 2, confidence: "high", ambiguous: false,
    discard_reason: "", review_reason: "", cup_descriptions: [
      { size: "chico", confidence: "high", basis: "printed_capacity", reason: "4 oz impreso" },
      { size: "litro", confidence: "high", basis: "visual_estimate", reason: "parece grande" },
    ] });
  const deps: NativeInboxAnalysisDependencies = {
    readRow: vi.fn(async scope => scope.id === row.id && scope.storeId === row.storeId ? structuredClone(row) : null),
    readStore: vi.fn(async id => id === 1 ? { id: 1, timezone: "UTC" } : null), readZone: vi.fn(async () => f.zone),
    claim: vi.fn(async input => {
      if (JSON.stringify(row) !== JSON.stringify(input.expected) || !isNativeInboxAnalysisDue(row, input.now)) return null;
      Object.assign(row, { analysisEvidenceJson: nativeInboxEvidenceWithTask(row, input.task), analysisAttempts: input.task.attempts,
        analysisLeaseToken: input.token, analysisLeaseUntil: input.leaseUntil, nextRetryAt: null, lastAnalysisError: null });
      return structuredClone(row);
    }),
    commit: vi.fn(async input => {
      if (JSON.stringify(row) !== JSON.stringify(input.expected) || row.reviewedAt || row.reviewedByUserId
          || row.analysisStatus !== "pending_review" || !row.analysisLeaseUntil || row.analysisLeaseUntil <= input.now) return false;
      Object.assign(row, input.patch); return true;
    }),
    readImage: vi.fn(async () => bytes), analyze: vi.fn(async () => structuredClone(analysis)),
    now: () => current, newToken: () => `token-${++serial}`,
  };
  return { ...f, row, task, deps, analysis, advance(ms: number) { current = new Date(current.getTime() + ms); } };
}
const run = (f: ReturnType<typeof fixture>, options = {}) => processNativeInboxTask({ id: f.row.id, storeId: 1 }, f.deps, options);
beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => { throw Error("real network forbidden"); })));
afterEach(() => { expect(fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });
describe("native inbox durable domain", () => {
  it("deterministic task, strict explicit marker and safe UI DTO", () => {
    const f = fixture();
    expect(f.task.taskId).toBe("native-inbox:1:123");
    expect(parseNativeInboxTask(f.row.analysisEvidenceJson)).toEqual(f.task);
    expect(nativeInboxTaskMatchesRow(f.task, f.row)).toBe(true);
    expect(nativeInboxProcessingView(f.row)).toEqual({ taskId: f.task.taskId, status: "received", attempts: 0, nextRetryAt: null, reason: null });
    expect(nativeInboxProcessingView({ ...f.row, storeId: 2 })).toBeNull();
    expect(nativeInboxProcessingView({ ...f.row, sourceDetail: "native_local_cv_only:original" })).toBeNull();
    expect(parseNativeInboxTask("not json")).toBeNull();
    expect(parseNativeInboxTask({ ...f.task, attempts: 6 })).toBeNull();
    expect(() => createNativeInboxTask({ ...f.task, captureMetadataJson: "{}", eventId: -1 }, f.now)).toThrow();
  });
  it("validates original bytes, keeps unknown size and no native/legacy authority", async () => {
    const f = fixture(), original = structuredClone(f.row);
    expect(await run(f)).toMatchObject({ status: "validated", disposition: "processed", retryable: false });
    expect(f.deps.analyze).toHaveBeenCalledWith(expect.objectContaining({ imageUrl: `data:image/jpeg;base64,${bytes.toString("base64")}`,
      handoffZonePolygon: JSON.parse(f.row.captureMetadataJson).zone_geometry }));
    const evidence = JSON.parse(f.row.analysisEvidenceJson!);
    expect(evidence.other).toEqual({ preserved: true });
    expect(evidence.cupDescriptions).toMatchObject([{ size: "chico", source: "ai_suggestion" }, { size: "unknown", source: "unknown" }]);
    expect(describeCameraCups(f.row).map(x => x.size)).toEqual(["chico", "unknown"]);
    expect(evidence.nativeInboxTask.result).toMatchObject({ authority: "visual_evidence_only", nativeProofCreated: false,
      physicalDeliveryCountCreated: false, countsAreSales: false });
    for (const key of ["captureMetadataJson", "imageKey", "sourceDetail", "analysisStatus", "reviewNotes", "reviewedAt"] as const) expect(f.row[key]).toEqual(original[key]);
  });
  it("lost ACK/replay/restart cannot analyze or store a second photo", async () => {
    const f = fixture(); await run(f);
    expect(await run(f)).toMatchObject({ disposition: "skipped" });
    expect(f.deps.analyze).toHaveBeenCalledTimes(1); expect(f.deps.claim).toHaveBeenCalledTimes(1);
  });
  it.each(["legacy", "native", "tenant", "manager", "inactive"])("does not process %s evidence", async mode => {
    const f = fixture();
    if (mode === "legacy") f.row.analysisEvidenceJson = null;
    if (mode === "native") f.row.sourceDetail = "native_local_cv_only:original";
    if (mode === "tenant") f.row.storeId = 2;
    if (mode === "manager") f.row.analysisStatus = "approved_by_manager";
    if (mode === "inactive") f.deps.readStore = vi.fn(async () => null);
    expect(await run(f)).toMatchObject({ disposition: "skipped" }); expect(f.deps.analyze).not.toHaveBeenCalled();
  });
  it.each(["audit", "scope", "time", "zone", "sha", "jpeg", "key"])("invalid %s requires review before analyzer", async mode => {
    const f = fixture();
    if (["audit", "scope", "time"].includes(mode)) {
      const metadata = JSON.parse(f.row.captureMetadataJson);
      if (mode === "audit") metadata.normalization_audit.sourceMetadataJson += " ";
      if (mode === "scope") metadata.cup_event_id = "other-event-123";
      if (mode === "time") metadata.captured_at_utc = "2026-07-17T22:03:00Z";
      f.row.captureMetadataJson = JSON.stringify(metadata);
      f.task.captureMetadataJsonSHA = sha(f.row.captureMetadataJson);
      f.row.analysisEvidenceJson = JSON.stringify({ nativeInboxTask: f.task });
    }
    if (mode === "zone") f.zone.polygonJson = JSON.stringify([{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }]);
    if (mode === "sha") f.deps.readImage = vi.fn(async () => Buffer.from([0xff, 0xd8, 0xff, 77]));
    if (mode === "jpeg") f.deps.readImage = vi.fn(async () => Buffer.from("not jpeg"));
    if (mode === "key") f.row.imageKey = "native-evidence-inbox-images/store-2/handoff/photo.jpg";
    expect(await run(f)).toMatchObject({ status: "requires_review", retryable: false });
    expect(f.deps.analyze).not.toHaveBeenCalled();
    expect(f.row.nextRetryAt).toBeNull();
  });
  it.each(["medium", "low", "ambiguous"])("%s perception is terminal review, not an automatic approval", async mode => {
    const f = fixture();
    if (mode === "ambiguous") f.analysis.status = "pending_review";
    else f.analysis.confidence = mode as "medium" | "low";
    expect(await run(f)).toMatchObject({ status: "requires_review" });
    expect(f.row.analysisStatus).toBe("pending_review"); expect(f.row.aiSuggestedStatus).toBe("pending_review");
  });
  it("retry transient outages with same photo, capped attempts, no raw errors", async () => {
    const f = fixture(), originalKey = f.row.imageKey;
    f.deps.analyze = vi.fn(async () => { throw Error("secret-token https://private/signed?password=secret"); });
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(await run(f)).toMatchObject({ status: attempt < 4 ? "received" : "requires_review", retryable: attempt < 4 });
      expect(nativeInboxTaskFromRow(f.row)?.attempts).toBe(attempt); expect(f.row.imageKey).toBe(originalKey);
      expect(f.row.analysisEvidenceJson).not.toMatch(/secret|password/);
      if (attempt < 4) { expect(await run(f)).toMatchObject({ disposition: "skipped" }); f.advance(60_000 * 2 ** (attempt - 1)); }
    }
    expect(await run(f)).toMatchObject({ disposition: "skipped" }); expect(f.deps.analyze).toHaveBeenCalledTimes(4);
  });
  it("expired last attempt after process crash is terminal without another model invocation", async () => {
    const f = fixture();
    Object.assign(f.task, { status: "in_validation", attempts: 4 });
    f.row.analysisEvidenceJson = JSON.stringify({ nativeInboxTask: f.task }); f.row.analysisAttempts = 4;
    f.row.analysisLeaseToken = "crashed"; f.row.analysisLeaseUntil = new Date(f.now.getTime() - 1000);
    expect(await run(f)).toMatchObject({ status: "requires_review" }); expect(f.deps.analyze).not.toHaveBeenCalled();
    expect(nativeInboxTaskFromRow(f.row)?.attempts).toBe(4);
  });
  it.each(["manager", "descriptions", "expired", "new_token"])("completion never wins a %s race", async mode => {
    const f = fixture();
    f.deps.analyze = vi.fn(async () => {
      if (mode === "manager") { f.row.analysisStatus = "approved_by_manager"; f.row.reviewedAt = f.now; f.row.reviewedByUserId = 99; }
      if (mode === "descriptions") f.row.reviewNotes = encodeCupReviewNotes("humano", [{ slot: 1, size: "litro", note: "manual" }], 99, f.now.toISOString());
      if (mode === "expired") f.advance(120_001);
      if (mode === "new_token") f.row.analysisLeaseToken = "newer-token";
      return f.analysis;
    });
    expect(await run(f)).toMatchObject({ disposition: "lost_claim" });
    expect(nativeInboxTaskFromRow(f.row)?.status).toBe("in_validation");
    if (mode === "descriptions") expect(describeCameraCups(f.row)[0]).toMatchObject({ size: "litro", source: "manual" });
  });
  it("timeout retry cannot late-complete or mutate evidence", async () => {
    const f = fixture(); let resolve!: (value: typeof f.analysis) => void;
    f.deps.analyze = vi.fn(() => new Promise<typeof f.analysis>(r => { resolve = r; }));
    expect(await run(f, { operationTimeoutMs: 5 })).toMatchObject({ status: "received", retryable: true });
    const snapshot = JSON.stringify(f.row); resolve(f.analysis); await new Promise(r => setTimeout(r, 0));
    expect(JSON.stringify(f.row)).toBe(snapshot); expect(f.deps.commit).toHaveBeenCalledTimes(1);
  });
  it("preserves existing autoCupSizes provenance without reusing its visual estimates", async () => {
    const f = fixture(), evidence = JSON.parse(f.row.analysisEvidenceJson!);
    evidence.autoCupSizes = { original: "visual_estimate", signature: "untouched" };
    f.row.analysisEvidenceJson = JSON.stringify(evidence); await run(f);
    expect(JSON.parse(f.row.analysisEvidenceJson!).autoCupSizes).toEqual(evidence.autoCupSizes);
  });
  it("high-confidence empty scene is validated negative evidence, never a physical count", async () => {
    const f = fixture(); Object.assign(f.analysis, { status: "discarded", personPresent: false,
      gelatoCupPresent: false, cupInHandoffZone: false, visibleCupCount: 0 });
    expect(await run(f)).toMatchObject({ status: "validated" });
    expect(nativeInboxTaskFromRow(f.row)?.result).toMatchObject({ status: "discarded", countsAreSales: false });
    expect(f.row.analysisStatus).toBe("pending_review");
  });
  it("contradictory positive classification is never validated", async () => {
    const f = fixture(); f.analysis.personPresent = false;
    expect(await run(f)).toMatchObject({ status: "requires_review" });
  });
  it("lowered retry cap after restart cannot decrement persisted attempts", async () => {
    const f = fixture(); Object.assign(f.task, { status: "in_validation", attempts: 5 });
    f.row.analysisEvidenceJson = JSON.stringify({ nativeInboxTask: f.task }); f.row.analysisAttempts = 5;
    expect(await run(f)).toMatchObject({ status: "requires_review" });
    expect(nativeInboxTaskFromRow(f.row)?.attempts).toBe(5); expect(f.deps.analyze).not.toHaveBeenCalled();
  });
  it("concurrent size endpoint edit is never overwritten by completion", async () => {
    const f = fixture(); f.deps.analyze = vi.fn(async () => {
      const evidence = JSON.parse(f.row.analysisEvidenceJson!); evidence.autoCupSizes = { provenance: "concurrent" };
      f.row.analysisEvidenceJson = JSON.stringify(evidence); return f.analysis;
    });
    expect(await run(f)).toMatchObject({ disposition: "lost_claim" });
    expect(JSON.parse(f.row.analysisEvidenceJson!).autoCupSizes).toEqual({ provenance: "concurrent" });
  });
  it("late private read after timeout cannot start a new model invocation", async () => {
    const f = fixture(); let resolve!: (value: Buffer) => void;
    f.deps.readImage = vi.fn(() => new Promise<Buffer>(r => { resolve = r; }));
    expect(await run(f, { operationTimeoutMs: 5 })).toMatchObject({ status: "received" });
    resolve(bytes); await new Promise(r => setTimeout(r, 0));
    expect(f.deps.analyze).not.toHaveBeenCalled(); expect(f.deps.commit).toHaveBeenCalledTimes(1);
  });
});
