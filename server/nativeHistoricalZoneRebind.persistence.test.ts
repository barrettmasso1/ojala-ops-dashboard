import { beforeEach, afterAll, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { frigateCameraZones, frigateHandoffVisualEvents } from "../drizzle/schema";
import { nativeHistoricalRebindFixture } from "./nativeHistoricalZoneRebind.fixture";
import { planNativeHistoricalZoneRebind } from "./nativeHistoricalZoneRebind";
import { nativeRebindRowFingerprint } from "./nativeHistoricalZoneAudit";
import { buildNativeAutomaticValidationProof, nativeEvidenceReceipt } from "./nativeLocalEvidence";

const state = vi.hoisted(() => ({ row: null as any, zone: null as any, writes: [] as any[], locks: [] as string[], queries: [] as any[],
  transactionHook: null as null | (() => void), corruptReadback: false, affected: 1, ledgerRead: vi.fn(), ledgerWrite: vi.fn(), upload: vi.fn(), ai: vi.fn(), fetch: vi.fn() }));
vi.mock("./localCupLedgerStorage", () => ({ PlatformLocalLedgerStore: class {}, readLocalEvidenceObservation: state.ledgerRead }));
vi.mock("./storage", () => ({ storageGetSignedUrl: vi.fn(() => { throw Error("network forbidden"); }), storagePut: state.upload }));
vi.mock("./_core/llm", () => ({ invokeLLM: state.ai }));
vi.mock("drizzle-orm/mysql2", () => ({ drizzle: () => fakeDb }));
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
    state.queries.push(dialect.sqlToQuery(condition)); state.writes.push({ ...change });
    if (state.affected === 1) state.row = { ...state.row, ...change }; return [{ affectedRows: state.affected }];
  } }; } }; },
  async transaction<T>(fn: (tx: typeof fakeDb) => Promise<T>): Promise<T> {
    const hook = state.transactionHook; state.transactionHook = null; hook?.();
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
    expectedRow: { ...state.row }, proof: buildNativeAutomaticValidationProof(f.observation, state.row, "UTC", f.now) };
}
beforeEach(() => {
  vi.clearAllMocks(); f = nativeHistoricalRebindFixture(); state.row = f.row; state.zone = f.zone;
  state.writes = []; state.locks = []; state.queries = []; state.affected = 1; state.corruptReadback = false; state.transactionHook = null;
  state.ledgerRead.mockResolvedValue(f.observation); state.fetch.mockImplementation(() => { throw Error("fetch forbidden"); }); vi.stubGlobal("fetch", state.fetch);
});
afterAll(() => { if (previousUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previousUrl; vi.unstubAllGlobals(); });

describe("historical native transaction persistence", () => {
  it("batch preview derives original row day/source ID, reads authoritative ledger, never writes", async () => {
    const before = nativeRebindRowFingerprint(state.row);
    const result = await previewNativeHistoricalPhotoZoneRebind(actor, { deviceId: f.deviceId, eventIds: [123, 999] }, "UTC");
    expect(result.items).toEqual([expect.objectContaining({ eventId: 123, status: "eligible", commitInput: expect.any(Object) }),
      { eventId: 999, status: "blocked", blockerCode: "native_rebind_row_unavailable" }]);
    expect(state.ledgerRead).toHaveBeenCalledWith(expect.anything(), 1, f.deviceId, f.businessDate, f.observationId, "UTC");
    expect(nativeRebindRowFingerprint(state.row)).toBe(before); expect(state.writes).toHaveLength(0); expect(state.locks).toHaveLength(0);
  });
  it("commit writes snapshot plus audit ONLY and locks active zone before exact original row", async () => {
    const before = structuredClone(state.row), result = await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC");
    expect(result).toMatchObject({ disposition: "rebound", receipt: { analysisStatus: "pending_review", automaticValidation: null, eventId: 123 } });
    expect(state.locks).toEqual(["zone:update", "row:update"]);
    expect(Object.keys(state.writes[0]).sort()).toEqual(["zoneId", "zoneGeometryVersion", "zoneGeometryJson", "analysisEvidenceJson", "updatedAt"].sort());
    for (const [key, value] of Object.entries(before)) if (!["zoneId", "zoneGeometryVersion", "zoneGeometryJson", "analysisEvidenceJson"].includes(key)) expect(state.row[key]).toEqual(value);
    expect(result.audit?.entries[0]).toMatchObject({ administratorUserId: 99, before: { geometryVersion: 1 }, after: { geometryVersion: 2 } });
    expect(state.queries.every(q => q.sql.includes("storeId"))).toBe(true);
  });
  it("lost-response replay rereads ledger and returns same durable audit without a second write", async () => {
    const input = request(), first = await commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC"), again = await commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC");
    expect(again.disposition).toBe("already_repaired"); expect(again.audit).toEqual(first.audit); expect(state.writes).toHaveLength(1); expect(state.ledgerRead).toHaveBeenCalledTimes(2);
  });
  it("a lost-response retry rejects any later preserved timestamp change", async () => {
    const input = request(); await commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC");
    state.row.updatedAt = new Date(state.row.updatedAt.getTime() + 1000);
    await expect(commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC")).rejects.toThrow("stale_row");
    expect(state.writes).toHaveLength(1);
  });
  it.each(["reviewNotes", "imageKey", "captureMetadataJson", "lastAnalysisError", "nextRetryAt", "updatedAt", "zoneGeometryVersion"])("rejects concurrent raw row change %s before writing", async key => {
    const input = request(); state.transactionHook = () => { state.row = { ...state.row, [key]: key === "nextRetryAt" || key === "updatedAt" ? new Date() : key === "zoneGeometryVersion" ? 3 : `${state.row[key]}changed` }; };
    await expect(commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC")).rejects.toThrow(); expect(state.writes).toHaveLength(0);
  });
  it.each(["geometryVersion", "polygonJson", "updatedAt", "isActive"])("rejects stale active-zone %s", async key => {
    const input = request(); state.transactionHook = () => { state.zone = { ...state.zone, [key]: key === "geometryVersion" ? 3 : key === "isActive" ? 0 : key === "updatedAt" ? new Date() : f.row.zoneGeometryJson }; };
    await expect(commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC")).rejects.toThrow(); expect(state.writes).toHaveLength(0);
  });
  it("review wins a race before locking: never overwritten", async () => {
    const input = request(); state.transactionHook = () => { state.row.analysisStatus = "approved_by_manager"; state.row.reviewedAt = new Date(); state.row.reviewedByUserId = 99; };
    await expect(commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC")).rejects.toThrow("pending_required"); expect(state.row.analysisStatus).toBe("approved_by_manager"); expect(state.writes).toHaveLength(0);
  });
  it("no missing/ineligible ledger can authorize commit even with exact tokens", async () => { const input = request(); state.ledgerRead.mockResolvedValue(null); await expect(commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC")).rejects.toThrow("evidence_required"); expect(state.writes).toHaveLength(0); });
  it("failed exact readback rolls back snapshot and audit together", async () => {
    const input = request(), before = structuredClone(state.row); state.corruptReadback = true;
    await expect(commitNativeHistoricalPhotoZoneRebind(actor, input, "UTC")).rejects.toThrow("readback_mismatch"); expect(state.row).toEqual(before); expect(state.writes).toHaveLength(0);
  });
  it("no affected row never issues a positive receipt", async () => { state.affected = 0; await expect(commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC")).rejects.toThrow("write_conflict"); expect(state.writes).toHaveLength(0); });
  it("commit and previews never upload, mutate ledger, call fetch or invoke generative AI", async () => {
    await previewNativeHistoricalPhotoZoneRebind(actor, { deviceId: f.deviceId, eventIds: [123] }, "UTC"); await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC");
    for (const spy of [state.ledgerWrite, state.upload, state.ai, state.fetch]) expect(spy).not.toHaveBeenCalled();
  });
});

describe("durable audit survives existing native finalization", () => {
  it("metadata-only finalizer preserves strict repair audit and terminal receipt", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC"); const audit = JSON.parse(state.row.analysisEvidenceJson).historicalZoneRebindAudit;
    const before = structuredClone(state.row), saved = await finalizeLocalCupEvidence(finalizeRequest());
    expect(saved?.analysisStatus).toBe("approved_by_ai"); expect(JSON.parse(saved!.analysisEvidenceJson!).historicalZoneRebindAudit).toEqual(audit);
    for (const key of ["captureMetadataJson", "sourceDetail", "imageKey", "imageSha256", "capturedAt", "receivedAt", "zoneGeometryJson", "reviewNotes"]) expect((saved as any)[key]).toEqual(before[key]);
    state.row.analysisStatus = "approved_by_manager"; state.row.reviewedAt = f.now; state.row.reviewedByUserId = 99;
    expect(nativeEvidenceReceipt(state.row, f.observation, 1)?.historicalZoneRebindAudit).toEqual(audit);
    for (const spy of [state.upload, state.ai, state.fetch]) expect(spy).not.toHaveBeenCalled();
  });
  it("finalizer rereads and carries persisted audit even when internal proof omitted optional audit", async () => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC"); const input = finalizeRequest(); delete input.proof.historicalZoneRebindAudit;
    const saved = await finalizeLocalCupEvidence(input); expect(JSON.parse(saved!.analysisEvidenceJson!).historicalZoneRebindAudit.entries).toHaveLength(1);
  });
  it.each(["snapshot", "audit", "review", "lease", "image", "notes"])("stale finalizer proof cannot overwrite a concurrent %s change", async mode => {
    await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC"); const input = finalizeRequest(), writesBefore = state.writes.length;
    state.transactionHook = () => {
      if (mode === "snapshot") state.row.zoneGeometryVersion++;
      if (mode === "audit") state.row.analysisEvidenceJson += " ";
      if (mode === "review") { state.row.analysisStatus = "discarded_by_manager"; state.row.reviewedAt = new Date(); state.row.reviewedByUserId = 99; }
      if (mode === "lease") state.row.analysisLeaseToken = "live-owner";
      if (mode === "image") state.row.imageKey += "changed";
      if (mode === "notes") state.row.reviewNotes += "changed";
    };
    try { expect(await finalizeLocalCupEvidence(input)).toBeNull(); } catch (error) { expect((error as Error).message).toMatch(/mismatch|conflict/); }
    expect(state.writes).toHaveLength(writesBefore);
  });
  it("idempotent finalizer preserves native proof exactly", async () => { await commitNativeHistoricalPhotoZoneRebind(actor, request(), "UTC"); const input = finalizeRequest(); await finalizeLocalCupEvidence(input); const writes = state.writes.length; expect((await finalizeLocalCupEvidence(input))?.analysisAttempts).toBe(1); expect(state.writes).toHaveLength(writes); });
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
