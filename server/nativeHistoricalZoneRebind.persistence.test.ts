import { beforeEach, afterEach, afterAll, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { frigateCameraZones, frigateHandoffVisualEvents } from "../drizzle/schema";
import { nativeHistoricalRebindFixture } from "./nativeHistoricalZoneRebind.fixture";
import { planNativeHistoricalZoneRebind } from "./nativeHistoricalZoneRebind";
import { nativeRebindRowFingerprint } from "./nativeHistoricalZoneAudit";
import { buildNativeAutomaticValidationProof, nativeEvidenceReceipt } from "./nativeLocalEvidence";
import { hashText, parseLocalLedger, storedLedger, ledgerStorageKey, LOCAL_LEDGER_PROTOCOL } from "./localCupLedger";
import { LedgerConflict, saveLocalLedger, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";

const state = vi.hoisted(() => ({ row: null as any, zone: null as any, writes: [] as any[], locks: [] as string[], queries: [] as any[],
  store: null as any, transactionHook: null as null | (() => void | Promise<void>), corruptReadback: false, affected: 1, ledgerRead: vi.fn(), ledgerWrite: vi.fn(), upload: vi.fn(), ai: vi.fn(), fetch: vi.fn() }));
vi.mock("./localCupLedgerStorage", async importOriginal => {
  const real = await importOriginal<typeof import("./localCupLedgerStorage")>();
  state.ledgerRead.mockImplementation(real.readLocalEvidenceObservation);
  return { ...real, PlatformLocalLedgerStore: class { constructor() { return state.store; } }, readLocalEvidenceObservation: state.ledgerRead };
});
vi.mock("./_core/env", () => ({ ENV: Object.freeze({}) }));
vi.mock("./storage", () => ({ storageGetSignedUrl: vi.fn(() => { throw Error("network forbidden"); }), storagePut: state.upload }));
vi.mock("./_core/llm", () => ({ invokeLLM: state.ai }));
vi.mock("drizzle-orm/mysql2", () => ({ drizzle: () => fakeDb }));
class FixtureLedgerStore implements LocalLedgerBlobStore {
  // Adapter contract is defined by this server-owned fixture, never API input.
  readonly objectFenceCapabilities = { conditionalPutAtOrigin: true, stableObjectIdentity: true } as const;
  current: BlobRead | null = null;
  failRelease = false;
  read = vi.fn(async (key: string) => {
    expect(key).toBe(ledgerStorageKey(1, f.deviceId, f.businessDate));
    return this.current ? { ...this.current } : null;
  });
  compareAndPut = vi.fn(async (key: string, text: string, expectedEtag: string | null) => {
    expect(key).toBe(ledgerStorageKey(1, f.deviceId, f.businessDate));
    if ((this.current?.etag ?? null) !== expectedEtag) throw new LedgerConflict("fixture_origin_cas_conflict");
    if (this.failRelease && JSON.parse(text).serverFence?.state === "released") throw Error("fixture_release_timeout");
    this.current = { text, etag: `"${hashText(text)}"` };
  });
}
function fixtureLedger(observation = f.observation, sequence = 1, revision = 1) {
  const payloadJson = JSON.stringify(observation), documentJson = JSON.stringify({ schemaVersion: 1,
    protocol: LOCAL_LEDGER_PROTOCOL, deviceId: f.deviceId, cameraName: "handoff", businessDate: f.businessDate,
    records: [{ revision, payloadJson, payloadSha256: hashText(payloadJson) }] });
  return storedLedger(parseLocalLedger({ sequence, documentJson, documentSha256: hashText(documentJson) }, "UTC", f.now), 1, f.now);
}
async function publishObservation(observation: typeof f.observation) {
  const next = fixtureLedger(observation, 2, 2);
  return saveLocalLedger(state.store, parseLocalLedger(next, "UTC", f.now), 1, "UTC");
}
function ledgerEnvelope() { return JSON.parse(state.store.current.text); }
function expectHeld() {
  expect(ledgerEnvelope().serverFence).toMatchObject({ state: "held", token: expect.any(String) });
}
function expectLedgerPreserved(before: ReturnType<typeof fixtureLedger>) {
  const actual = ledgerEnvelope();
  for (const key of ["documentJson", "documentSha256", "sequence", "receivedAt"] as const) expect(actual[key]).toBe(before[key]);
}
async function expectUnconfirmedRepair(input: ReturnType<typeof request>) {
  const before = ledgerEnvelope();
  await expect(commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC")).rejects.toMatchObject({
    blockerCode: "native_rebind_sql_outcome_unconfirmed_fenced", fenceToken: expect.any(String),
  });
  expectHeld(); expectLedgerPreserved(before);
  expect(state.ledgerWrite.mock.calls.at(-1)?.[1]).toBe(state.store.current.text);
}
const dialect = new MySqlDialect();
function select() {
  let table: any, condition: any;
  const chain: any = {
    from(t: any) { table = t; return chain; }, where(c: any) { condition = c; return chain; }, limit() { return chain; },
    for(mode: string) { state.locks.push(table === frigateCameraZones ? `zone:${mode}` : `row:${mode}`); return chain; },
    then(resolve: any, reject: any) {
      try {
        const query = dialect.sqlToQuery(condition); state.queries.push(query);
        let row = table === frigateCameraZones ? state.zone : state.row;
        if (row && table === frigateHandoffVisualEvents && (!query.params.includes(row.id) || !query.params.includes(row.storeId))) row = null;
        if (row && table === frigateCameraZones && (row.storeId !== 1 || row.isActive !== 1)) row = null;
        const result = row ? [{ ...row }] : [];
        if (state.corruptReadback && state.writes.length && table === frigateHandoffVisualEvents && result[0]) result[0].captureMetadataJson += "tampered";
        return Promise.resolve(result).then(resolve, reject);
      } catch (e) { return Promise.reject(e).then(resolve, reject); }
    },
  }; return chain;
}
const fakeDb = {
  select,
  update(table: any) { return { set(change: any) { return { async where(condition: any) {
    if (table !== frigateHandoffVisualEvents) throw Error("non-photo mutation forbidden");
    expectHeld();
    state.queries.push(dialect.sqlToQuery(condition)); state.writes.push({ ...change });
    if (state.affected === 1) state.row = { ...state.row, ...change }; return [{ affectedRows: state.affected }];
  } }; } }; },
  async transaction<T>(fn: (tx: typeof fakeDb) => Promise<T>): Promise<T> {
    expectHeld();
    const hook = state.transactionHook; state.transactionHook = null; await hook?.();
    const before = structuredClone(state.row), writeCount = state.writes.length;
    try { return await fn(fakeDb); } catch (e) { state.row = before; state.writes.length = writeCount; throw e; }
  },
};
// A synthetic URL is never used by a real driver: drizzle() above is fully mocked.
const previousUrl = process.env.DATABASE_URL;
process.env.DATABASE_URL = "mysql://fixture.invalid/never-connected";
const { finalizeLocalCupEvidence } = await import("./db");
const { previewNativeHistoricalPhotoZoneRebind, commitNativeHistoricalPhotoZoneRebind } = await import("./nativeHistoricalZoneRebindDb");
const { storeAdminRouter } = await import("./storeAdminRouter");
const actor = { id: 99, storeId: 1, role: "admin" };
let f: ReturnType<typeof nativeHistoricalRebindFixture>;
function request() { return planNativeHistoricalZoneRebind({ ...f, row: state.row, zone: state.zone, timeZone: "UTC" }).commitInput; }
function finalizeRequest() {
  return { id: state.row.id, storeId: 1, sourceDetail: state.row.sourceDetail, imageSha256: state.row.imageSha256,
    timeZone: "UTC",
    expectedRow: { ...state.row }, proof: buildNativeAutomaticValidationProof(f.observation, state.row, "UTC", f.now) };
}
beforeEach(() => {
  vi.clearAllMocks(); f = nativeHistoricalRebindFixture(); state.row = f.row; state.zone = f.zone;
  f.observation = { ...f.observation, schema: "ojala_local_cup_observation_v1", enteredHandoffZone: true,
    size: "unknown", sizeBasis: "local_model_has_no_size_classes", physicalDeliveryConfirmed: false, salesCreated: false };
  state.store = new FixtureLedgerStore();
  const text = JSON.stringify(fixtureLedger()); state.store.current = { text, etag: `"${hashText(text)}"` };
  state.ledgerWrite = state.store.compareAndPut;
  state.writes = []; state.locks = []; state.queries = []; state.affected = 1; state.corruptReadback = false; state.transactionHook = null;
  state.fetch.mockImplementation(() => { throw Error("fetch forbidden"); }); vi.stubGlobal("fetch", state.fetch);
});
afterEach(() => { for (const spy of [state.upload, state.ai, state.fetch]) expect(spy).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });
afterAll(() => { if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl; vi.unstubAllGlobals(); });

describe("historical native transaction persistence", () => {
  it("batch preview derives original row day/source ID, reads scoped ledger with CAS capability, never writes", async () => {
    const before = nativeRebindRowFingerprint(state.row);
    const result = await previewNativeHistoricalPhotoZoneRebind(actor, { deviceId: f.deviceId, eventIds: [123, 999] }, "UTC");
    expect(result.items).toEqual([expect.objectContaining({ eventId: 123, status: "eligible", commitInput: expect.any(Object) }),
      { eventId: 999, status: "blocked", blockerCode: "native_rebind_row_unavailable" }]);
    expect(state.ledgerRead).toHaveBeenCalledWith(expect.anything(), 1, f.deviceId, f.businessDate, f.observationId, "UTC");
    expect(nativeRebindRowFingerprint(state.row)).toBe(before); expect(state.writes).toHaveLength(0); expect(state.locks).toHaveLength(0);
    expect(state.ledgerWrite).not.toHaveBeenCalled(); expect(ledgerEnvelope()).not.toHaveProperty("serverFence");
  });
  it("commit writes snapshot plus audit ONLY and locks active zone before exact original row", async () => {
    const before = structuredClone(state.row), ledgerBefore = fixtureLedger(), originalEtag = state.store.current.etag,
      result = await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC");
    expect(result).toMatchObject({ disposition: "rebound", sqlOutcome: "committed_readback_confirmed", objectFence: { state: "released" }, receipt: { analysisStatus: "pending_review", automaticValidation: null, eventId: 123 } });
    expect(state.locks).toEqual(["zone:update", "row:update"]);
    expect(Object.keys(state.writes[0]).sort()).toEqual(["zoneId", "zoneGeometryVersion", "zoneGeometryJson", "analysisEvidenceJson", "updatedAt"].sort());
    for (const [key, value] of Object.entries(before)) if (!["zoneId", "zoneGeometryVersion", "zoneGeometryJson", "analysisEvidenceJson"].includes(key)) expect(state.row[key]).toEqual(value);
    expect(result.audit?.entries[0]).toMatchObject({ administratorUserId: 99, before: { geometryVersion: 1 }, after: { geometryVersion: 2 } });
    expect(state.ledgerWrite).toHaveBeenCalledTimes(3);
    const [acquire, guard, release] = state.ledgerWrite.mock.calls;
    expect(guard[1]).toBe(acquire[1]); expect(guard[2]).toBe(`"${hashText(acquire[1])}"`);
    expect(acquire[2]).toBe(originalEtag); expect(release[2]).toBe(`"${hashText(acquire[1])}"`);
    expect(JSON.parse(acquire[1]).serverFence).toMatchObject({ state: "held", token: result.objectFence.fenceToken });
    expect(JSON.parse(release[1]).serverFence).toMatchObject({ state: "released", token: result.objectFence.fenceToken });
    expect(result.audit?.entries[0].ledgerVersionBinding).toMatchObject({ observedEtag: originalEtag,
      fencedEtag: release[2], fenceToken: result.objectFence.fenceToken, sequence: 1, recordRevision: 1,
      observationId: f.observationId, documentSha256: ledgerBefore.documentSha256,
      payloadSha256: JSON.parse(ledgerBefore.documentJson).records[0].payloadSha256 });
    expectLedgerPreserved(ledgerBefore); expect(state.row.analysisAttempts).toBe(0);
    expect(state.queries.every(q => q.sql.includes("storeId"))).toBe(true);
  });
  it("lost-response replay rereads ledger and returns same durable audit without a second write", async () => {
    const input = request(), first = await commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC"), again = await commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC");
    expect(again.disposition).toBe("already_repaired"); expect(again.audit).toEqual(first.audit); expect(state.writes).toHaveLength(1);
    expect(state.ledgerRead).not.toHaveBeenCalled(); expect(state.store.read).toHaveBeenCalledTimes(12); expect(state.ledgerWrite).toHaveBeenCalledTimes(6);
    expect(again.objectFence.state).toBe("released"); expect(again.objectFence.fenceToken).not.toBe(first.objectFence.fenceToken); expectLedgerPreserved(fixtureLedger());
  });
  it("a lost-response retry rejects any later preserved timestamp change", async () => {
    const input = request(); await commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC");
    state.row.updatedAt = new Date(state.row.updatedAt.getTime() + 1000);
    await expectUnconfirmedRepair(input);
    expect(state.writes).toHaveLength(1);
  });
  it.each(["reviewNotes", "imageKey", "captureMetadataJson", "lastAnalysisError", "nextRetryAt", "updatedAt", "zoneGeometryVersion"])("rejects concurrent raw row change %s before writing", async key => {
    const input = request(); state.transactionHook = () => { state.row = { ...state.row, [key]: key === "nextRetryAt" || key === "updatedAt" ? new Date() : key === "zoneGeometryVersion" ? 3 : `${state.row[key]}changed` }; };
    await expectUnconfirmedRepair(input); expect(state.writes).toHaveLength(0);
  });
  it.each(["geometryVersion", "polygonJson", "updatedAt", "isActive"])("rejects stale active-zone %s", async key => {
    const input = request(); state.transactionHook = () => { state.zone = { ...state.zone, [key]: key === "geometryVersion" ? 3 : key === "isActive" ? 0 : key === "updatedAt" ? new Date() : f.row.zoneGeometryJson }; };
    await expectUnconfirmedRepair(input); expect(state.writes).toHaveLength(0);
  });
  it("review wins a race before locking: never overwritten", async () => {
    const input = request(); state.transactionHook = () => { state.row.analysisStatus = "approved_by_manager"; state.row.reviewedAt = new Date(); state.row.reviewedByUserId = 99; };
    await expectUnconfirmedRepair(input); expect(state.row.analysisStatus).toBe("approved_by_manager"); expect(state.row.reviewedByUserId).toBe(99); expect(state.row.reviewedAt).toBeInstanceOf(Date); expect(state.writes).toHaveLength(0);
  });
  it("no missing ledger can authorize commit even with exact tokens", async () => { const input = request(); state.store.current = null; await expect(commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC")).rejects.toThrow("ledger_required"); expect(state.writes).toHaveLength(0); expect(state.ledgerWrite).not.toHaveBeenCalled(); expect(state.locks).toHaveLength(0); });
  it("ineligible ledger cannot authorize commit even with exact tokens and retains acquired hold", async () => {
    const input = request(), before = structuredClone(state.row), text = JSON.stringify(fixtureLedger({ ...f.observation, verification: "detector_rejected", sourceFalsePositive: true }));
    state.store.current = { text, etag: `"${hashText(text)}"` };
    await expectUnconfirmedRepair(input); expect(state.writes).toHaveLength(0); expect(state.row).toEqual(before); expect(state.ledgerWrite).toHaveBeenCalledTimes(2);
  });
  it("failed exact readback rolls back snapshot and audit together", async () => {
    const input = request(), before = structuredClone(state.row); state.corruptReadback = true;
    await expectUnconfirmedRepair(input); expect(state.row).toEqual(before); expect(state.writes).toHaveLength(0); expect(state.ledgerWrite).toHaveBeenCalledTimes(2);
  });
  it("no affected row never issues a positive receipt", async () => { const before = structuredClone(state.row); state.affected = 0; await expectUnconfirmedRepair(request()); expect(state.writes).toHaveLength(0); expect(state.row).toEqual(before); expect(state.ledgerWrite).toHaveBeenCalledTimes(2); });
  it("commit changes only ledger fence via CAS; preview never writes and neither uses network/media/AI", async () => {
    const before = fixtureLedger();
    await previewNativeHistoricalPhotoZoneRebind(actor, { deviceId: f.deviceId, eventIds: [123] }, "UTC"); expect(state.ledgerWrite).not.toHaveBeenCalled();
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC"); expect(state.ledgerWrite).toHaveBeenCalledTimes(3); expectLedgerPreserved(before);
    for (const spy of [state.upload, state.ai, state.fetch]) expect(spy).not.toHaveBeenCalled();
  });
  it("adapter without server-owned capability blocks preview/commit before ledger access or SQL", async () => {
    const input = request(), store = state.store; state.store = { read: store.read, compareAndPut: store.compareAndPut };
    const preview = await previewNativeHistoricalPhotoZoneRebind(actor, { deviceId: f.deviceId, eventIds: [123] }, "UTC");
    expect(preview.items).toEqual([{ eventId: 123, status: "blocked", blockerCode: "native_rebind_object_fence_capability_unavailable", commitInput: null, target: undefined }]);
    await expect(commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC")).rejects.toThrow("capability_unavailable");
    expect(store.read).not.toHaveBeenCalled(); expect(store.compareAndPut).not.toHaveBeenCalled(); expect(state.queries).toHaveLength(0); expect(state.writes).toHaveLength(0);
  });
});

describe("durable audit survives existing native finalization", () => {
  it("metadata-only finalizer preserves strict repair audit and terminal receipt", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC"); const audit = JSON.parse(state.row.analysisEvidenceJson).historicalZoneRebindAudit;
    const before = structuredClone(state.row), saved = await finalizeLocalCupEvidence(finalizeRequest());
    expect(saved?.analysisStatus).toBe("approved_by_ai"); expect(JSON.parse(saved!.analysisEvidenceJson!).historicalZoneRebindAudit).toEqual(audit);
    expect(saved).toMatchObject({ nativeSqlOutcome: "committed_readback_confirmed", nativeObjectFence: { state: "released" } });
    expect(JSON.parse(saved!.analysisEvidenceJson!).ledgerVersionBinding).toMatchObject({
      fenceToken: saved!.nativeObjectFence.fenceToken, observationId: f.observationId, sequence: 1, recordRevision: 1 });
    expect(state.ledgerWrite).toHaveBeenCalledTimes(6); expectLedgerPreserved(fixtureLedger());
    for (const key of ["captureMetadataJson", "sourceDetail", "imageKey", "imageSha256", "capturedAt", "receivedAt", "zoneGeometryJson", "reviewNotes"]) expect((saved as any)[key]).toEqual(before[key]);
    state.row.analysisStatus = "approved_by_manager"; state.row.reviewedAt = f.now; state.row.reviewedByUserId = 99;
    expect(nativeEvidenceReceipt(state.row, f.observation, 1)?.historicalZoneRebindAudit).toEqual(audit);
    for (const spy of [state.upload, state.ai, state.fetch]) expect(spy).not.toHaveBeenCalled();
  });
  it("finalizer rereads and carries persisted audit even when internal proof omitted optional audit", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC"); const input = finalizeRequest(); delete input.proof.historicalZoneRebindAudit;
    const saved = await finalizeLocalCupEvidence(input); expect(JSON.parse(saved!.analysisEvidenceJson!).historicalZoneRebindAudit.entries).toHaveLength(1);
  });
  it("a divergent optional audit is rejected before acquiring a fence", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC");
    const input = finalizeRequest(), before = structuredClone(state.row), writes = state.writes.length;
    const objectBefore = { ...state.store.current };
    input.proof.historicalZoneRebindAudit!.entries[0].administratorUserId++;
    await expect(finalizeLocalCupEvidence(input)).rejects.toThrow("native_evidence_audit_conflict");
    expect(state.store.current).toEqual(objectBefore);
    expect(state.row).toEqual(before); expect(state.writes).toHaveLength(writes);
  });
  it.each(["snapshot", "audit", "review", "lease", "image", "notes"])("stale finalizer proof cannot overwrite a concurrent %s change", async mode => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC"); const input = finalizeRequest(), writesBefore = state.writes.length;
    let concurrent: any;
    state.transactionHook = () => {
      if (mode === "snapshot") state.row.zoneGeometryVersion++;
      if (mode === "audit") state.row.analysisEvidenceJson += " ";
      if (mode === "review") { state.row.analysisStatus = "discarded_by_manager"; state.row.reviewedAt = new Date(); state.row.reviewedByUserId = 99; }
      if (mode === "lease") state.row.analysisLeaseToken = "live-owner";
      if (mode === "image") state.row.imageKey += "changed";
      if (mode === "notes") state.row.reviewNotes += "changed";
      concurrent = structuredClone(state.row);
    };
    try {
      expect(await finalizeLocalCupEvidence(input)).toBeNull();
      expect(ledgerEnvelope().serverFence.state).toBe("released");
    } catch (error) {
      expect(error).toMatchObject({ blockerCode: "native_rebind_sql_outcome_unconfirmed_fenced", fenceToken: expect.any(String) });
      expectHeld();
    }
    expect(state.writes).toHaveLength(writesBefore); expect(state.row).toEqual(concurrent); expectLedgerPreserved(fixtureLedger());
  });
  it("idempotent finalizer preserves native proof exactly", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC"); const input = finalizeRequest();
    const first = await finalizeLocalCupEvidence(input), writes = state.writes.length, persisted = state.row.analysisEvidenceJson,
      before = structuredClone(state.row), again = await finalizeLocalCupEvidence(input);
    expect(again?.analysisAttempts).toBe(1); expect(again?.analysisEvidenceJson).toBe(persisted);
    expect(state.writes).toHaveLength(writes); expect(state.row).toEqual(before);
    expect(JSON.parse(again!.analysisEvidenceJson!).ledgerVersionBinding).toEqual(JSON.parse(first!.analysisEvidenceJson!).ledgerVersionBinding);
    expect(again!.nativeObjectFence.state).toBe("released"); expectLedgerPreserved(fixtureLedger());
  });
  it("fresh server validation time in a replay preserves the first durable proof and binding", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC");
    await finalizeLocalCupEvidence(finalizeRequest());
    const before = structuredClone(state.row), writes = state.writes.length, input = finalizeRequest();
    input.proof.validatedAt = new Date(f.now.getTime() + 1000).toISOString();
    const again = await finalizeLocalCupEvidence(input);
    expect(again!.analysisEvidenceJson).toBe(before.analysisEvidenceJson);
    expect(state.row).toEqual(before); expect(state.writes).toHaveLength(writes);
    expect(again!.nativeObjectFence.state).toBe("released");
  });
});

describe("direct native finalizer self-fence regressions", () => {
  it.each(["lease", "review", "attempts"])("known SQL %s blocks before any object reservation", async condition => {
    state.row.zoneGeometryJson = state.zone.polygonJson;
    state.row.zoneGeometryVersion = state.zone.geometryVersion;
    if (condition === "lease") { state.row.analysisLeaseToken = "active-worker"; state.row.analysisLeaseUntil = new Date(Date.now() + 60000); }
    if (condition === "review") { state.row.reviewedAt = new Date(); state.row.reviewedByUserId = 99; }
    if (condition === "attempts") state.row.analysisAttempts = 2;
    const before = ledgerEnvelope();
    await expect(finalizeLocalCupEvidence(finalizeRequest())).rejects.toThrow("native_evidence_finalization_not_ready");
    expect(ledgerEnvelope()).toEqual(before); expect(state.ledgerWrite).not.toHaveBeenCalled();
    expect(state.writes).toHaveLength(0); expect(state.locks).toHaveLength(0);
  });
  it("SQL fingerprint changed before preflight rejects without acquiring a hold", async () => {
    state.row.zoneGeometryJson = state.zone.polygonJson;
    state.row.zoneGeometryVersion = state.zone.geometryVersion;
    const input = finalizeRequest(), before = ledgerEnvelope();
    state.row.reviewNotes = "concurrent note";
    await expect(finalizeLocalCupEvidence(input)).rejects.toThrow("native_evidence_stale_sql_row");
    expect(ledgerEnvelope()).toEqual(before); expect(state.ledgerWrite).not.toHaveBeenCalled();
    expect(state.writes).toHaveLength(0); expect(state.locks).toHaveLength(0);
  });
  it("no-change SQL after a concurrent lease never hides an uncertain fence release", async () => {
    state.row.zoneGeometryJson = state.zone.polygonJson;
    state.row.zoneGeometryVersion = state.zone.geometryVersion;
    const input = finalizeRequest();
    state.store.failRelease = true;
    state.transactionHook = () => { state.row.analysisLeaseToken = "concurrent-worker"; };
    await expect(finalizeLocalCupEvidence(input)).rejects.toMatchObject({
      blockerCode: "native_rebind_fence_release_deferred", fenceToken: expect.any(String),
    });
    expectHeld(); expect(state.writes).toHaveLength(0);
    expect(state.row.analysisStatus).toBe("pending_review"); expect(state.row.analysisAttempts).toBe(0);
    expect(state.store.compareAndPut).toHaveBeenCalledTimes(3);
  });
  it("detector exclusion rejects the stale proof before creating a hold", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC");
    const input = finalizeRequest(), before = structuredClone(state.row), writes = state.writes.length;
    await publishObservation({ ...f.observation, sourceFalsePositive: true, verification: "detector_rejected" });
    const ledgerBefore = ledgerEnvelope(), calls = state.ledgerWrite.mock.calls.length;
    await expect(finalizeLocalCupEvidence(input)).rejects.toThrow();
    expect(ledgerEnvelope()).toEqual(ledgerBefore); expect(state.writes).toHaveLength(writes); expect(state.row).toEqual(before);
    expect(state.row.analysisStatus).toBe("pending_review"); expect(state.row.analysisAttempts).toBe(0);
    expect(state.ledgerWrite.mock.calls).toHaveLength(calls);
  });
  it("CV proof changed before acquire rejects stale JS proof with zero additional SQL and durable audit intact", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC");
    const input = finalizeRequest(), before = structuredClone(state.row), writes = state.writes.length;
    await publishObservation({ ...f.observation, sameFrameEvidence: { ...f.observation.sameFrameEvidence!, cupScore: .81 } });
    const ledgerBefore = ledgerEnvelope();
    await expect(finalizeLocalCupEvidence(input)).rejects.toThrow("native_evidence_stale_ledger_proof");
    expect(ledgerEnvelope()).toEqual(ledgerBefore); expect(state.writes).toHaveLength(writes); expect(state.row).toEqual(before);
    expect(state.row.analysisStatus).toBe("pending_review"); expect(state.row.analysisAttempts).toBe(0);
    expect(JSON.parse(state.row.analysisEvidenceJson).historicalZoneRebindAudit).toEqual(JSON.parse(before.analysisEvidenceJson).historicalZoneRebindAudit);
  });
  it("cooperative writer during held transaction loses origin CAS; pinned finalizer writes exactly once preserving audit", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC");
    const input = finalizeRequest(), before = structuredClone(state.row), writes = state.writes.length, ledgerBefore = ledgerEnvelope();
    const audit = JSON.parse(before.analysisEvidenceJson).historicalZoneRebindAudit;
    state.transactionHook = async () => {
      expectHeld(); const held = { ...state.store.current };
      // Publish through the real cooperative writer; create-only fails origin CAS,
      // then held metadata blocks update before an unconditional PUT is possible.
      await expect(publishObservation({ ...f.observation, sourceFalsePositive: true, verification: "detector_rejected" })).rejects.toThrow("ledger_fenced");
      expect(state.store.current).toEqual(held); expect(state.writes).toHaveLength(writes);
    };
    const saved = await finalizeLocalCupEvidence(input);
    expect(saved).toMatchObject({ analysisStatus: "approved_by_ai", analysisAttempts: 1, nativeSqlOutcome: "committed_readback_confirmed", nativeObjectFence: { state: "released" } });
    expect(state.writes).toHaveLength(writes + 1); expectLedgerPreserved(ledgerBefore);
    expect(JSON.parse(saved!.analysisEvidenceJson!).historicalZoneRebindAudit).toEqual(audit);
    for (const key of ["captureMetadataJson", "sourceDetail", "imageKey", "imageSha256", "capturedAt", "receivedAt", "zoneGeometryJson", "reviewNotes"]) expect((saved as any)[key]).toEqual(before[key]);
    expect(JSON.parse(saved!.analysisEvidenceJson!).ledgerVersionBinding).toMatchObject({ fenceToken: saved!.nativeObjectFence.fenceToken, sequence: 1 });
  });
  it("uncertain release after confirmed SQL reports committed_but_fenced, one approval write and no retry SQL", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC");
    const input = finalizeRequest(), before = structuredClone(state.row), writes = state.writes.length, ledgerBefore = ledgerEnvelope();
    const audit = JSON.parse(before.analysisEvidenceJson).historicalZoneRebindAudit;
    state.store.failRelease = true;
    const saved = await finalizeLocalCupEvidence(input);
    expect(saved).toMatchObject({ analysisStatus: "approved_by_ai", analysisAttempts: 1, nativeSqlOutcome: "committed_readback_confirmed",
      nativeObjectFence: { state: "committed_but_fenced", releaseOutcome: "unconfirmed" } });
    expect(state.writes).toHaveLength(writes + 1); expectHeld(); expectLedgerPreserved(ledgerBefore);
    expect(JSON.parse(saved!.analysisEvidenceJson!).historicalZoneRebindAudit).toEqual(audit);
    const persisted = structuredClone(state.row), calls = state.ledgerWrite.mock.calls.length;
    await expect(finalizeLocalCupEvidence(input)).rejects.toThrow("ledger_fenced");
    expect(state.writes).toHaveLength(writes + 1); expect(state.ledgerWrite.mock.calls).toHaveLength(calls); expect(state.row).toEqual(persisted);
    expectHeld(); expectLedgerPreserved(ledgerBefore);
  });
});

describe("native mutators revalidate origin AFTER acquiring SQL locks", () => {
  it.each(["historical_rebind", "finalize"])("%s rejects cached held read after origin changed to cancelled", async mode => {
    if (mode === "finalize") {
      state.row.zoneGeometryJson = state.zone.polygonJson;
      state.row.zoneGeometryVersion = state.zone.geometryVersion;
    }
    const input = mode === "finalize" ? finalizeRequest() : request(), before = structuredClone(state.row);
    state.transactionHook = async () => {
      const held = { ...state.store.current }, envelope = JSON.parse(held.text);
      // Simulate cancellation winning the SAME row lock while this old handle
      // waits. GET is deliberately stale; only origin If-Match can reject it.
      const text = JSON.stringify({ ...envelope, serverFence: { ...envelope.serverFence, state: "cancelled", sqlOutcome: "indeterminate" } });
      state.store.current = { text, etag: `"${hashText(text)}"` };
      state.store.read.mockImplementation(async () => ({ ...held }));
    };
    const operation = mode === "finalize"
      ? finalizeLocalCupEvidence(input as ReturnType<typeof finalizeRequest>)
      : commitNativeHistoricalPhotoZoneRebind(actor, input as ReturnType<typeof request>, "UTC");
    await expect(operation).rejects.toThrow("sql_outcome_unconfirmed_fenced");
    expect(state.writes).toHaveLength(0); expect(state.row).toEqual(before);
    expect(state.locks).toContain("row:update");
    expect(JSON.parse(state.store.current.text).serverFence.state).toBe("cancelled");
    expect(state.ledgerWrite).toHaveBeenCalledTimes(2); // acquisition + rejected no-op origin CAS.
  });
});

describe("real adminProcedure authorization and strict API", () => {
  function caller(role: string | null = "admin", storeId = 1) { return storeAdminRouter.createCaller({ user: role ? { ...actor, role, storeId } as any : null, storeTimezone: "UTC", req: {} as any, res: {} as any }); }
  it.each([null, "user"])("blocks preview and commit for %s", async role => {
    await expect(caller(role).previewNativeHistoricalPhotoZoneRebind({ deviceId: f.deviceId, eventIds: [123] })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(role).commitNativeHistoricalPhotoZoneRebind(request())).rejects.toMatchObject({ code: "FORBIDDEN" }); expect(state.ledgerRead).not.toHaveBeenCalled();
  });
  it("blocks Store2 administrator before any ledger/photo access", async () => { await expect(caller("admin", 2).previewNativeHistoricalPhotoZoneRebind({ deviceId: f.deviceId, eventIds: [123] })).rejects.toMatchObject({ code: "FORBIDDEN" }); expect(state.ledgerRead).not.toHaveBeenCalled(); });
  it("rejects caller-selected store/polygon/upload at authenticated API boundary", async () => { await expect(caller().commitNativeHistoricalPhotoZoneRebind({ ...request(), storeId: 2, polygon: [], imageDataUrl: "bytes" } as any)).rejects.toMatchObject({ code: "BAD_REQUEST" }); expect(state.ledgerRead).not.toHaveBeenCalled(); });
  it("genuine scoped synthetic caller previews and commits server-owned state without finalization", async () => {
    const p = await caller().previewNativeHistoricalPhotoZoneRebind({ deviceId: f.deviceId, eventIds: [123] }); const item = p.items[0];
    if (!("commitInput" in item) || !item.commitInput) throw Error("fixture preview unavailable");
    const r = await caller().commitNativeHistoricalPhotoZoneRebind(item.commitInput); expect(r.disposition).toBe("rebound"); expect(state.row.analysisAttempts).toBe(0); expect(state.row.analysisStatus).toBe("pending_review");
  });
});
