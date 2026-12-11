import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { nativeFenceCancellationRouter } from "./nativeFenceCancellationRouter";
import { NATIVE_FENCE_CANCELLATION_ALLOWLIST } from "./nativeFenceCancellation";
import { DEFAULT_OJALA_DEVICE } from "./localCupLedger";
const state = vi.hoisted(() => ({ dbCalls: 0, queries: [] as any[], locks: [] as string[], ledgerReads: 0, transactions: 0, fetch: vi.fn() }));
vi.mock("./_core/env", () => ({ ENV: Object.freeze({}) }));
vi.mock("./storage", () => ({ storageGetSignedUrl: () => { throw Error("network_forbidden"); } }));
vi.mock("./localCupLedgerStorage", async original => {
  const real = await original<typeof import("./localCupLedgerStorage")>();
  return { ...real, PlatformLocalLedgerStore: class {
    readonly objectFenceCapabilities = { conditionalPutAtOrigin: true, stableObjectIdentity: true };
    async read() { state.ledgerReads++; return null; }
    async compareAndPut() { throw Error("unexpected_object_write"); }
  } };
});
vi.mock("./db", () => ({ getDb: async () => { state.dbCalls++; return fakeDb; } }));
const fakeDb = {
  select() {
    const chain: any = { from() { return chain; }, where(condition: any) { state.queries.push(new MySqlDialect().sqlToQuery(condition)); return chain; },
      limit() { return chain; }, for(mode: string) { state.locks.push(mode); return chain; },
      then(resolve: any, reject: any) { return Promise.resolve([]).then(resolve, reject); } };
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
  state.fetch.mockImplementation(() => { throw Error("network_forbidden"); }); vi.stubGlobal("fetch", state.fetch); });
afterEach(() => { expect(state.fetch).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });
describe("native cancellation admin API strict tenant boundary", () => {
  it.each([null, { ...actor, role: "manager" }, { ...actor, role: "staff" }])("adminProcedure rejects %j before DB/storage", async user => {
    await expect(caller(user).preview(scope)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller(user).commit(commitInput as any)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(state.dbCalls).toBe(0); expect(state.ledgerReads).toBe(0);
  });
  it("ctx storeId is sole tenant authority, even for another admin", async () => {
    await expect(caller({ ...actor, storeId: 2 }).preview(scope)).rejects.toMatchObject({ code: "CONFLICT", message: "native_cancellation_tenant_not_allowed" });
    expect(state.dbCalls).toBe(0);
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
});
