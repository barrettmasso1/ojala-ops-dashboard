import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { nativeFenceCancellationRouter } from "./nativeFenceCancellationRouter";
import { NATIVE_FENCE_CANCELLATION_ALLOWLIST } from "./nativeFenceCancellation";
import { DEFAULT_OJALA_DEVICE, hashText } from "./localCupLedger";
const state = vi.hoisted(() => ({ dbCalls: 0, queries: [] as any[], locks: [] as string[], ledgerReads: 0, transactions: 0, fetch: vi.fn(),
  rows: [] as any[], dbError: null as Error | null, ledgerError: null as Error | null, backupReads: 0, adapters: 0, writes: vi.fn() }));
vi.mock("./_core/env", () => ({ ENV: Object.freeze({}) }));
vi.mock("./storage", () => ({ storageGetSignedUrl: () => { throw Error("network_forbidden"); } }));
vi.mock("./localCupLedgerStorage", async original => {
  const real = await original<typeof import("./localCupLedgerStorage")>();
  return { ...real, PlatformLocalLedgerStore: class {
    readonly objectFenceCapabilities = { conditionalPutAtOrigin: true, stableObjectIdentity: true };
    constructor() { state.adapters++; }
    async read() { state.ledgerReads++; if (state.ledgerError) throw state.ledgerError; return null; }
    async compareAndPut() { state.writes(); throw Error("unexpected_object_write"); }
  }, PlatformNativeFenceCancellationBackupStore: class {
    readonly objectFenceCapabilities = { conditionalPutAtOrigin: true, stableObjectIdentity: true };
    constructor() { state.adapters++; }
    async read() { state.backupReads++; return null; }
    async compareAndPut() { state.writes(); throw Error("unexpected_object_write"); }
  } };
});
vi.mock("./db", () => ({ getDb: async () => { state.dbCalls++; if (state.dbError) throw state.dbError; return fakeDb; } }));
const fakeDb = {
  select() {
    const chain: any = { from() { return chain; }, where(condition: any) { state.queries.push(new MySqlDialect().sqlToQuery(condition)); return chain; },
      limit() { return chain; }, for(mode: string) { state.locks.push(mode); return chain; },
      then(resolve: any, reject: any) { return Promise.resolve(state.rows).then(resolve, reject); } };
    return chain;
  },
  async transaction(fn: any) { state.transactions++; return fn(fakeDb); },
};
const actor = { id: 99, storeId: 1, role: "admin" };
const scope = { ...NATIVE_FENCE_CANCELLATION_ALLOWLIST[0], deviceId: DEFAULT_OJALA_DEVICE } as const;
const commitInput = { ...scope, cancellationId: "00000000-0000-4000-8000-000000000001", cancelledAt: "2026-12-11T00:00:00.000Z",
  expectedLedgerEtag: '"original"', expectedLedgerSha256: "a".repeat(64), expectedRowFingerprint: "b".repeat(64),
  backupSha256: "c".repeat(64), backupKey: "private/fixture", confirmIndeterminate: true, legacyWritersDrained: true };
const caller = (user: any = actor, storeTimezone: string | undefined = "UTC") => nativeFenceCancellationRouter.createCaller({ user, storeTimezone, req: {} as any, res: {} as any });
beforeEach(() => { state.dbCalls = state.ledgerReads = state.transactions = 0; state.queries = []; state.locks = []; state.fetch.mockClear();
  state.rows = []; state.dbError = state.ledgerError = null; state.backupReads = state.adapters = 0; state.writes.mockClear();
  state.fetch.mockImplementation(() => { throw Error("network_forbidden"); }); vi.stubGlobal("fetch", state.fetch); });
afterEach(() => { expect(state.fetch).not.toHaveBeenCalled(); expect(state.writes).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });
describe("native cancellation admin API strict tenant boundary", () => {
  it.each([null, { ...actor, role: "manager" }, { ...actor, role: "staff" }])("adminProcedure rejects %j before DB/storage", async user => {
    await expect(caller(user).preview(scope)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(user).commit(commitInput as any)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(user).status({ eventId: 1230061 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(user).previewAdditionalEvent({ eventId: 1230061 })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(state.dbCalls).toBe(0); expect(state.ledgerReads).toBe(0);
    expect(state.adapters).toBe(0);
  });
  it("ctx storeId is sole tenant authority, even for another admin", async () => {
    await expect(caller({ ...actor, storeId: 2 }).preview(scope)).rejects.toMatchObject({ code: "CONFLICT", message: "native_cancellation_tenant_not_allowed" });
    await expect(caller({ ...actor, storeId: 2 }).status({ eventId: 1230061 })).rejects.toMatchObject({ code: "CONFLICT", message: "native_cancellation_tenant_not_allowed" });
    await expect(caller({ ...actor, storeId: 2 }).previewAdditionalEvent({ eventId: 1230061 })).rejects.toMatchObject({ code: "CONFLICT", message: "native_cancellation_tenant_not_allowed" });
    expect(state.dbCalls).toBe(0);
    expect(state.adapters).toBe(0);
  });
  it.each([ { ...scope, storeId: 1 }, { ...scope, token: "00000000-0000-4000-8000-000000000001" }, { ...scope, eventIds: [scope.eventId] } ])("rejects forged tenant/token/batch %j before DB", async input => {
    await expect(caller().preview(input as any)).rejects.toThrow(); expect(state.dbCalls).toBe(0);
  });
  it.each([ { ...commitInput, confirmIndeterminate: false }, { ...commitInput, legacyWritersDrained: false },
    { ...commitInput, storeId: 1 }, { ...commitInput, sqlOutcome: "committed" } ])("rejects unsafe commit input before DB", async input => {
    await expect(caller().commit(input as any)).rejects.toMatchObject({ code: "BAD_REQUEST" }); expect(state.dbCalls).toBe(0);
  });
  it("preview SELECT filters exact ctx tenant and event, no transaction or object PUT", async () => {
    await expect(caller().preview(scope)).rejects.toMatchObject({ code: "CONFLICT", message: "native_cancellation_ledger_required" });
    expect(state.transactions).toBe(0); expect(state.locks).toEqual([]);
    expect(state.queries[0].params).toEqual([scope.eventId, 1]);
    expect(state.queries[0].sql).toContain("storeId");
  });
  it("commit SELECTs exact row FOR UPDATE in transaction; has no SQL update API", async () => {
    await expect(caller().commit(commitInput as any)).rejects.toMatchObject({ code: "CONFLICT", message: "native_cancellation_ledger_required" });
    expect(state.transactions).toBe(1); expect(state.locks).toEqual(["update"]);
    expect(state.queries[0].params).toEqual([scope.eventId, 1]); expect(fakeDb).not.toHaveProperty("update");
  });
  it("status/additional preview are queries and only legacy commit is a mutation", () => {
    const procedures = nativeFenceCancellationRouter._def.procedures;
    expect(procedures.status._def.type).toBe("query"); expect(procedures.previewAdditionalEvent._def.type).toBe("query");
    expect(procedures.commit._def.type).toBe("mutation");
  });
  it.each([{ eventId: 0 }, { eventId: 1.2 }, { eventId: 1230061, deviceId: DEFAULT_OJALA_DEVICE }, { eventId: 1230061, businessDate: "2026-12-10" },
    { eventId: 1230061, storeId: 1 }, { eventId: 1230061, backupKey: "arbitrary" }, { eventIds: [1230061] }])("status rejects caller scope %j before DB", async input => {
    await expect(caller().status(input as any)).rejects.toMatchObject({ code: "BAD_REQUEST" }); expect(state.dbCalls).toBe(0); expect(state.adapters).toBe(0);
  });
  it("status SELECTs ctx tenant/event exactly without transactions, locks or writes", async () => {
    const eventId = 1230061, cupEventId = "synthetic-router-cup";
    state.rows = [{ id: eventId, storeId: 1, businessDate: "2026-12-10", cameraName: "handoff", cupEventId,
      sourceDetail: `native_local_cv_only_v1:${hashText(DEFAULT_OJALA_DEVICE + "/handoff/" + cupEventId)}`, evidenceOrigin: "verified_snapshot" }];
    expect(await caller().status({ eventId })).toMatchObject({ state: "none", cancellationId: null });
    expect(state.queries[0].params).toEqual([eventId, 1]); expect(state.queries[0].sql).toContain("storeId");
    expect(state.ledgerReads).toBe(1); expect(state.backupReads).toBe(0); expect(state.transactions).toBe(0); expect(state.locks).toEqual([]);
  });
  it("status returns not_legacy for inbox without any object GET", async () => {
    state.rows = [{ id: 1230061, storeId: 1, sourceDetail: "native_evidence_inbox_v1:synthetic-inbox" }];
    expect(await caller().status({ eventId: 1230061 })).toMatchObject({ state: "not_legacy", sourceNative: "no_legacy" });
    expect(state.ledgerReads).toBe(0); expect(state.backupReads).toBe(0); expect(state.transactions).toBe(0); expect(state.locks).toEqual([]);
  });
  it("status sanitizes DB failure as row_read with no error cause exposed", async () => {
    state.dbError = Error("mysql://user:SECRET@host DATABASE SELECT private/image");
    const result = await caller().status({ eventId: 1230061 });
    expect(result).toEqual({ state: "unverifiable", cancellationId: null, backup: { state: "not_applicable" }, errorCode: "native_fence_status_row_read" });
    expect(JSON.stringify(result)).not.toContain("SECRET"); expect(state.adapters).toBe(0);
  });
  it.each([{ eventId: 1230060 }, { eventId: 1230062 }, { eventId: 1230061, token: "389b618e-4f68-4fbf-8f9d-4c213bf6edbc" }])("additional preview rejects overrides %j before IO", async input => {
    await expect(caller().previewAdditionalEvent(input as any)).rejects.toMatchObject({ code: "BAD_REQUEST" }); expect(state.dbCalls).toBe(0);
  });
  it("additional preview uses exact SELECT only and has no new commit permission", async () => {
    await expect(caller().previewAdditionalEvent({ eventId: 1230061 })).rejects.toMatchObject({ code: "CONFLICT", message: "native_cancellation_ledger_required" });
    expect(state.queries[0].params).toEqual([1230061, 1]); expect(state.transactions).toBe(0); expect(state.locks).toEqual([]);
    state.dbCalls = 0;
    await expect(caller().commit({ ...commitInput, eventId: 1230061, businessDate: "2026-12-10", token: "389b618e-4f68-4fbf-8f9d-4c213bf6edbc" } as any))
      .rejects.toMatchObject({ code: "CONFLICT", message: "native_cancellation_not_allowlisted" });
    expect(state.dbCalls).toBe(0);
  });
});
