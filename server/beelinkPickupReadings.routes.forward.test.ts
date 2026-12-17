import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "./_core/context";

const state = vi.hoisted(() => ({ documents: new Map<string, { text: string; etag: string }>(), writes: 0,
  readError: null as Error | null, readbacks: 0, afterPutFailures: 0, losePutReply: false }));
const stores = [
  { id: 1, nombre: "Isolated Store 1", timezone: "America/Mazatlan", isActive: 1 },
  { id: 2, nombre: "Isolated Store 2", timezone: "America/Mazatlan", isActive: 1 },
];

vi.mock("./db", async () => {
  const actual = await vi.importActual<typeof import("./db")>("./db");
  return { ...actual,
    getActiveStoreById: vi.fn(async (id: number) => stores.find(store => store.id === id) ?? null),
    resolveActiveStoreCredential: vi.fn(async (input: { secret: string }) => input.secret === "isolated-pickup-test-key" ? { store: stores[0] } : null),
  };
});
vi.mock("./localCupLedgerStorage", async () => {
  const actual = await vi.importActual<typeof import("./localCupLedgerStorage")>("./localCupLedgerStorage");
  class IsolatedStore {
    readonly objectFenceCapabilities = { conditionalPutAtOrigin: true, stableObjectIdentity: true };
    async read(key: string) {
      if (state.readError) throw state.readError;
      if (state.readbacks > 0) { state.readbacks--; throw new actual.LedgerStorageError("ledger_storage_read_failed_503", "object_get", 503); }
      return state.documents.get(key) ?? null;
    }
    async compareAndPut(key: string, text: string, expectedEtag: string | null) {
      if ((state.documents.get(key)?.etag ?? null) !== expectedEtag) throw new actual.LedgerConflict("isolated CAS mismatch");
      state.documents.set(key, { text, etag: JSON.stringify(String(++state.writes)) });
      state.readbacks = state.afterPutFailures;
      if (state.losePutReply) throw new Error("isolated lost PUT reply");
    }
  }
  return { ...actual, PlatformBeelinkPickupReadingsStore: IsolatedStore, PlatformVisibleCupReadingsStore: IsolatedStore };
});

const { appRouter } = await import("./routers");
const { LedgerStorageError } = await import("./localCupLedgerStorage");
const deviceId = "38395f07-90c9-4ab4-a47e-a8881a3498fb";
const businessDate = "2026-12-16";
const scope = { deviceId, businessDate };
const at = (second: number) => `2026-12-16T19:00:${String(second).padStart(2, "0")}-07:00`;
const event = (name: string, second: number, size: "pint" | "unknown") => ({ id: createHash("sha256").update("isolated-real-router/" + name).digest("hex"), at: at(second), size });
const pint = event("pint", 1, "pint"), glass = event("glass", 2, "unknown");
const report = (events: typeof pint[], second: number) => ({ apiKey: "isolated-pickup-test-key", ...scope, observedAt: at(second), events });
function context(role: "admin" | "user" | null, storeId = 1): TrpcContext {
  return { user: role ? { id: 999999, storeId, openId: "isolated-user", name: "Isolated tester", email: "test@example.invalid", loginMethod: "test", role, createdAt: new Date(), updatedAt: new Date(), lastSignedIn: new Date() } : null,
    req: { protocol: "https", headers: { "x-forwarded-for": "127.0.0.93" } } as TrpcContext["req"],
    res: { clearCookie: vi.fn(), cookie: vi.fn() } as unknown as TrpcContext["res"],
  };
}
beforeEach(() => { state.documents.clear(); state.writes = 0; state.readError = null; state.readbacks = 0; state.afterPutFailures = 0; state.losePutReply = false; });

describe("original tRPC provisional pickup routes in isolated acceptance", () => {
  it("receives 0 → 1 → 2 and reads the same two rows through the original dashboard and machine receipt", async () => {
    const machine = appRouter.createCaller(context(null)); const dashboard = appRouter.createCaller(context("admin"));
    expect(await machine.frigate.beelinkPickupCapabilities()).toEqual({ protocol: "ojala_beelink_pickup_readings_v1", authority: "provisional_local_pickups" });
    expect((await machine.frigate.ingestBeelinkPickups(report([], 0))).total).toBe(0);
    expect(await dashboard.dashboard.beelinkPickups(scope)).toMatchObject({ total: 0 });
    expect((await machine.frigate.ingestBeelinkPickups(report([pint], 1))).total).toBe(1);
    expect(await dashboard.dashboard.beelinkPickups(scope)).toMatchObject({ events: [pint] });
    expect((await machine.frigate.ingestBeelinkPickups(report([pint, glass], 2))).total).toBe(2);
    const confirmed = await dashboard.dashboard.beelinkPickups(scope);
    expect(confirmed).toMatchObject({ total: 2, events: [pint, glass], storeId: 1, authority: "provisional_local_pickups" });
    const writes = state.writes;
    await machine.frigate.ingestBeelinkPickups(report([pint, glass], 2)); await machine.frigate.ingestBeelinkPickups(report([pint, glass], 2));
    expect(state.writes).toBe(writes);
    expect((await machine.frigate.beelinkPickupReceipt({ apiKey: "isolated-pickup-test-key", ...scope })).receipt).toEqual(confirmed);
    expect(await dashboard.dashboard.beelinkPickups(scope)).toEqual(confirmed);
    expect([...state.documents.keys()]).toEqual([`private/beelink-pickup-readings/v1/store-1/${deviceId}/${businessDate}.json`]);
  });
  it("retains the published auth/tenant boundary and rejects caller-selected stores", async () => {
    const machine = appRouter.createCaller(context(null));
    await expect(machine.frigate.ingestBeelinkPickups({ ...report([pint], 1), apiKey: "isolated-invalid-key" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await machine.frigate.ingestBeelinkPickups(report([pint], 1));
    for (const role of [null, "user"] as const) {
      const caller = appRouter.createCaller(context(role));
      await expect(caller.dashboard.beelinkPickups(scope)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(caller.dashboard.visibleCupReadings(scope)).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(await appRouter.createCaller(context("admin", 2)).dashboard.beelinkPickups(scope)).toBeNull();
    await expect(machine.frigate.ingestBeelinkPickups({ ...report([pint], 1), storeId: 2 } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(state.writes).toBe(1);
  });
  it("recovers lost PUT reply and transient readbacks through the real machine route with one write", async () => {
    state.losePutReply = true; state.afterPutFailures = 2;
    const caller = appRouter.createCaller(context(null));
    expect(await caller.frigate.ingestBeelinkPickups(report([pint], 1))).toMatchObject({ total: 1, events: [pint] });
    expect(state.writes).toBe(1);
    expect((await caller.frigate.beelinkPickupReceipt({ apiKey: "isolated-pickup-test-key", ...scope })).receipt).toMatchObject({ total: 1 });
  });
  it("reports 403 as scoped unavailable on admin queries but never as null or ACK on machine reads", async () => {
    state.readError = new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403);
    const dashboard = appRouter.createCaller(context("admin"));
    for (const value of [await dashboard.dashboard.beelinkPickups(scope), await dashboard.dashboard.visibleCupReadings(scope)]) {
      expect(value).toEqual({ ...scope, storeId: 1, availability: "unavailable", diagnostic: { stage: "object_get", blockerCode: "ledger_storage_read_failed", upstreamStatus: 403 } });
      expect(value).not.toHaveProperty("total"); expect(value).not.toHaveProperty("events"); expect(value).not.toHaveProperty("records");
    }
    await expect(appRouter.createCaller(context(null)).frigate.beelinkPickupReceipt({ apiKey: "isolated-pickup-test-key", ...scope }))
      .rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: expect.stringContaining("upstream_status=403") });
    expect(state.writes).toBe(0);
  });
  it("confirmed absence remains null; an explicit zero scene remains a real reading and is tenant-isolated", async () => {
    const dashboard = appRouter.createCaller(context("admin"));
    expect(await dashboard.dashboard.visibleCupReadings(scope)).toBeNull();
    const machine = appRouter.createCaller(context(null));
    await machine.frigate.ingestVisibleCupReadings({ apiKey: "isolated-pickup-test-key", deviceId,
      jsonlText: JSON.stringify({ observed_at: at(1), visible_cups: 0, labels: [] }) + "\n" });
    expect(await dashboard.dashboard.visibleCupReadings(scope)).toMatchObject({ latest: { visibleCups: 0 }, authority: "visible_snapshot_only" });
    expect(await appRouter.createCaller(context("admin", 2)).dashboard.visibleCupReadings(scope)).toBeNull();
    expect(state.writes).toBe(1);
  });
  it("does not expose arbitrary private storage details on either machine or optional dashboard routes", async () => {
    const privateDetail = "https://private.invalid/original.jpg?signature=PRIVATE_TEST_VALUE";
    state.readError = new Error(privateDetail);
    const dashboard = appRouter.createCaller(context("admin"));
    expect(JSON.stringify(await dashboard.dashboard.beelinkPickups(scope))).not.toContain(privateDetail);
    expect(JSON.stringify(await dashboard.dashboard.visibleCupReadings(scope))).not.toContain(privateDetail);
    const machine = appRouter.createCaller(context(null));
    for (const action of [() => machine.frigate.beelinkPickupReceipt({ apiKey: "isolated-pickup-test-key", ...scope }), () => machine.frigate.ingestBeelinkPickups(report([pint], 1))]) {
      await expect(action()).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: expect.not.stringContaining("PRIVATE_TEST_VALUE") });
    }
    expect(state.writes).toBe(0);
  });
  it("invalid input is still BAD_REQUEST and cannot masquerade as optional unavailable", async () => {
    await expect(appRouter.createCaller(context("admin")).dashboard.visibleCupReadings({ ...scope, businessDate: "invalid" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(appRouter.createCaller(context("admin")).dashboard.beelinkPickups({ ...scope, storeId: 2 } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(state.writes).toBe(0);
  });
});
