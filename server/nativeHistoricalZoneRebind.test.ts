import { describe, expect, it } from "vitest";
import { getTableColumns } from "drizzle-orm";
import { frigateHandoffVisualEvents } from "../drizzle/schema";
import { nativeHistoricalRebindFixture } from "./nativeHistoricalZoneRebind.fixture";
import { appendNativeHistoricalZoneAudit, planNativeHistoricalZoneRebind, nativeHistoricalRebindPreviewInput,
  nativeHistoricalRebindCommitInput, requireNativeRebindAdministrator, isExactNativeRebindReplay } from "./nativeHistoricalZoneRebind";
import { NATIVE_REBIND_ROW_COLUMNS, nativeRebindRowFingerprint, nativeRebindImmutableFingerprint, readNativeHistoricalZoneAudit } from "./nativeHistoricalZoneAudit";
import { buildNativeAutomaticValidationProof, nativeEvidenceReceipt, parseNativeAutomaticValidationProof } from "./nativeLocalEvidence";
const plan = (f: ReturnType<typeof nativeHistoricalRebindFixture>) => planNativeHistoricalZoneRebind({ ...f, timeZone: "UTC" });
function rebound(f: ReturnType<typeof nativeHistoricalRebindFixture>) {
  const p = plan(f), audit = appendNativeHistoricalZoneAudit(p, f.row, 99, f.now);
  return { p, audit, row: { ...p.candidate, analysisEvidenceJson: JSON.stringify({ historicalZoneRebindAudit: audit }) } };
}
describe("historical native snapshot rebind proof boundary", () => {
  it("dry-run constructs only an in-memory configured snapshot and leaves original evidence unchanged", () => {
    const f = nativeHistoricalRebindFixture(), before = structuredClone(f);
    const p = plan(f); expect(f).toEqual(before); expect(p.status).toBe("eligible");
    expect(p.candidate.zoneGeometryJson).toBe(f.zone.polygonJson);
    expect(p.candidate.captureMetadataJson).toBe(f.row.captureMetadataJson);
    expect(p.receipt).toMatchObject({ eventId: 123, analysisStatus: "pending_review", externalAiInvoked: false, physicalDeliveryCountCreated: false, countsAreSales: false });
  });
  it("fingerprint includes every raw schema column including hidden description JSON", () => {
    expect([...NATIVE_REBIND_ROW_COLUMNS].sort()).toEqual(Object.keys(getTableColumns(frigateHandoffVisualEvents)).sort());
    const f = nativeHistoricalRebindFixture(), h = nativeRebindRowFingerprint(f.row);
    for (const k of NATIVE_REBIND_ROW_COLUMNS) {
      const v = f.row[k], changed = v instanceof Date ? new Date(v.getTime() + 1000) : typeof v === "number" ? v + 1 : `${v}changed`;
      expect(nativeRebindRowFingerprint({ ...f.row, [k]: changed } as any)).not.toBe(h);
    }
  });
  it.each(["approved_by_manager", "discarded_by_manager", "approved_by_ai", "discarded"])("never rebinds %s", status => {
    const f = nativeHistoricalRebindFixture(); f.row.analysisStatus = status as any; expect(() => plan(f)).toThrow("pending_required");
  });
  it.each(["reviewedAt", "reviewedByUserId"])("rejects even partial human marker %s", k => {
    const f = nativeHistoricalRebindFixture(); (f.row as any)[k] = k === "reviewedAt" ? f.now : 99; expect(() => plan(f)).toThrow("pending_required");
  });
  it.each([1, 2, -1])("rejects attempts %s", attempts => { const f = nativeHistoricalRebindFixture(); f.row.analysisAttempts = attempts; expect(() => plan(f)).toThrow("pending_required"); });
  it("preserves existing human notes and annotations without treating them as permission", () => {
    const f = nativeHistoricalRebindFixture(); f.row.reviewNotes = '{"notes":"unchanged","annotation":{"items":[]}}';
    expect(plan(f).candidate.reviewNotes).toBe(f.row.reviewNotes);
  });
  it.each(["live", "expired-token", "whitespace-token"])("rejects leases %s", mode => {
    const f = nativeHistoricalRebindFixture(); f.row.analysisLeaseUntil = mode === "live" ? new Date(f.now.getTime() + 1000) : new Date(f.now.getTime() - 1000);
    f.row.analysisLeaseToken = mode === "live" ? null : mode === "expired-token" ? "expired-but-owned" : " "; expect(() => plan(f)).toThrow(/lease/);
  });
  it("permits expired lease only with empty token and preserves it", () => { const f = nativeHistoricalRebindFixture(); f.row.analysisLeaseUntil = new Date(f.now.getTime() - 1000); f.row.analysisLeaseToken = ""; expect(plan(f).candidate.analysisLeaseUntil).toEqual(f.row.analysisLeaseUntil); });
  it.each(["storeId", "businessDate", "cameraName", "cupEventId", "imageSha256", "sourceDetail", "imageKey", "capturedAt", "evidenceOrigin"])("rejects wrong original identity %s", k => {
    const f = nativeHistoricalRebindFixture(); (f.row as any)[k] = k === "storeId" ? 2 : k === "capturedAt" ? f.now : k === "imageKey" ? null : "wrong"; expect(() => plan(f)).toThrow();
  });
  it.each(["deviceId", "observationId", "businessDate"])("rejects ledger %s mismatch", k => { const f = nativeHistoricalRebindFixture(); (f.observation as any)[k] = "wrong"; expect(() => plan(f)).toThrow(); });
  it.each(["missing", "noncup", "rejected"])("rejects unavailable/ineligible original ledger %s", mode => {
    const f = nativeHistoricalRebindFixture(); if (mode === "missing") f.observation = null as any; else if (mode === "noncup") f.observation.ownerSizeReview = { label: "not_cup" } as any; else f.observation.sourceFalsePositive = true; expect(() => plan(f)).toThrow();
  });
  it("cannot use capture geometry as independently configured target", () => { const f = nativeHistoricalRebindFixture(); f.zone.polygonJson = f.row.zoneGeometryJson!; expect(() => plan(f)).toThrow("zone_mismatch"); });
  it.each(["missing", "original-bytes", "original-polygon", "audit-hash", "capture-polygon", "dimensions"])("revalidates original normalization %s", mode => {
    const f = nativeHistoricalRebindFixture(), saved = JSON.parse(f.row.captureMetadataJson);
    if (mode === "missing") delete saved.normalization_audit;
    if (mode === "original-bytes") saved.normalization_audit.sourceMetadataJson += " ";
    if (mode === "original-polygon") saved.normalization_audit.sourceZoneCanonicalJson = "{}";
    if (mode === "audit-hash") saved.normalization_audit.normalizedZoneConfigSha256 = "b".repeat(64);
    if (mode === "capture-polygon") saved.zone_geometry[0].x = .1;
    if (mode === "dimensions") saved.image_dimensions.width = 640;
    f.row.captureMetadataJson = JSON.stringify(saved); expect(() => plan(f)).toThrow();
  });
  it("requires matching authenticated tenant business day", () => { const f = nativeHistoricalRebindFixture(); expect(() => planNativeHistoricalZoneRebind({ ...f, timeZone: "Asia/Tokyo" })).toThrow("capture_mismatch"); });
  it("preserves original immutable fingerprint and attributable before/after audit", () => {
    const f = nativeHistoricalRebindFixture(), r = rebound(f); expect(nativeRebindImmutableFingerprint(r.row)).toBe(nativeRebindImmutableFingerprint(f.row));
    expect(readNativeHistoricalZoneAudit(r.row)).toEqual(r.audit); expect(r.audit.entries[0]).toMatchObject({ administratorUserId: 99, before: { geometryVersion: 1 }, after: { geometryVersion: 2 } });
  });
  it("audit survives server-built finalization proof and terminal manager receipt", () => {
    const f = nativeHistoricalRebindFixture(), r = rebound(f), proof = buildNativeAutomaticValidationProof(f.observation, r.row, "UTC", f.now);
    expect(proof.historicalZoneRebindAudit).toEqual(r.audit);
    const final = { ...r.row, analysisStatus: "discarded_by_manager", analysisAttempts: 1, analysisModel: proof.analysisModel,
      analysisEvidenceJson: JSON.stringify(proof), reviewedAt: f.now, reviewedByUserId: 99 };
    expect(nativeEvidenceReceipt(final, f.observation, 1)).toMatchObject({ historicalZoneRebindAudit: r.audit, analysisStatus: "discarded_by_manager", unreviewed: false });
  });
  it("old strict native proof remains valid; arbitrary audit keys never pass", () => {
    const f = nativeHistoricalRebindFixture(), r = rebound(f), old = buildNativeAutomaticValidationProof(f.observation, { ...r.row, analysisEvidenceJson: null }, "UTC", f.now);
    expect(parseNativeAutomaticValidationProof(old)).toEqual(old);
    expect(() => parseNativeAutomaticValidationProof({ ...old, clientApproval: true })).toThrow();
    expect(() => parseNativeAutomaticValidationProof({ ...old, historicalZoneRebindAudit: { ...r.audit, clientApproval: true } })).toThrow();
  });
  it("exact lost-response replay is idempotent but changed review/analysis state is stale", () => {
    const f = nativeHistoricalRebindFixture(), r = rebound(f); f.row = r.row;
    const p = plan(f); expect(isExactNativeRebindReplay(p, f.row, r.p.commitInput)).toBe(true);
    f.row.reviewNotes += "changed"; expect(isExactNativeRebindReplay(plan(f), f.row, r.p.commitInput)).toBe(false);
  });
  it.each(["eventId", "imageSha256", "immutableFingerprint", "after"])("rejects foreign/corrupt persisted audit %s", mode => {
    const f = nativeHistoricalRebindFixture(), r = rebound(f), audit = structuredClone(r.audit);
    if (mode === "after") audit.entries[0].after.geometryVersion++;
    else (audit as any)[mode] = mode === "eventId" ? 999 : "b".repeat(64);
    expect(() => readNativeHistoricalZoneAudit({ ...r.row, analysisEvidenceJson: JSON.stringify({ historicalZoneRebindAudit: audit }) })).toThrow();
  });
  it.each([{ id: 99, storeId: 2, role: "admin" }, { id: 99, storeId: 1, role: "user" }, { id: 0, storeId: 1, role: "admin" }])("restricts actor %j", actor => expect(() => requireNativeRebindAdministrator(actor)).toThrow("forbidden"));
  it("bounds preview and rejects client tenant, polygon, proof, upload or counts", () => {
    const f = nativeHistoricalRebindFixture();
    expect(() => nativeHistoricalRebindPreviewInput.parse({ deviceId: f.deviceId, eventIds: [123, 123] })).toThrow();
    expect(() => nativeHistoricalRebindPreviewInput.parse({ deviceId: f.deviceId, eventIds: Array.from({ length: 26 }, (_, i) => i + 1) })).toThrow();
    for (const key of ["storeId", "polygon", "proof", "imageDataUrl", "sourceDetail", "cupsDetected", "approve"]) {
      expect(() => nativeHistoricalRebindCommitInput.parse({ ...plan(f).commitInput, [key]: "forbidden" })).toThrow();
    }
  });
});
