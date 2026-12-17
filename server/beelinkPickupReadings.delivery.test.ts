import { describe, expect, it } from "vitest";
import { beelinkPickupRouteError, readBeelinkPickups, saveBeelinkPickups } from "./beelinkPickupReadings";
import { LedgerConflict, LedgerStorageError, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";

const tenant = { id: 1, timezone: "America/Mazatlan" };
const scope = { deviceId: "38395f07-90c9-4ab4-a47e-a8881a3498fb", businessDate: "2026-12-16" };
const pint = { id: "a".repeat(64), at: "2026-12-16T19:00:01-07:00", size: "pint" as const };
const glass = { id: "b".repeat(64), at: "2026-12-16T19:00:02-07:00", size: "unknown" as const };
const extra = { id: "c".repeat(64), at: "2026-12-16T19:00:03-07:00", size: "chico" as const };
type Event = { id: string; at: string; size: "pint" | "unknown" | "chico" | "litro" };
const report = (events: Event[], second: number) => ({ ...scope, events, observedAt: `2026-12-16T19:00:${String(second).padStart(2, "0")}-07:00` });
const location = `private/beelink-pickup-readings/v1/store-1/${scope.deviceId}/${scope.businessDate}.json`;

function memory() {
  const documents = new Map<string, BlobRead>();
  const stats = { reads: 0, putCalls: 0, writes: 0 };
  const flags = { failReadbacks: 0, readStatus: 503, losePutResponse: false, failBeforePut: false,
    afterPut: null as null | (() => void), conflictNext: false, conflictAlways: false, unreadable: false };
  let pendingFailures = 0;
  const store: LocalLedgerBlobStore = {
    async read(key) {
      stats.reads++;
      if (flags.unreadable || pendingFailures > 0) {
        pendingFailures = Math.max(0, pendingFailures - 1);
        throw new LedgerStorageError(`ledger_storage_read_failed_${flags.readStatus}`, "object_get", flags.readStatus);
      }
      return documents.get(key) ?? null;
    },
    async compareAndPut(key, text, expected) {
      stats.putCalls++;
      if (flags.conflictAlways || flags.conflictNext) { flags.conflictNext = false; throw new LedgerConflict("isolated CAS conflict"); }
      if (flags.failBeforePut) throw new Error("isolated unknown PUT result");
      if ((documents.get(key)?.etag ?? null) !== expected) throw new LedgerConflict("isolated ETag mismatch");
      documents.set(key, { text, etag: JSON.stringify(String(++stats.writes)) });
      pendingFailures = flags.failReadbacks;
      flags.afterPut?.();
      if (flags.losePutResponse) throw new Error("isolated PUT response lost after persistence");
    },
  };
  function replace(events: Event[], second: number) {
    documents.set(location, { text: JSON.stringify({ ...report(events, second), protocol: "ojala_beelink_pickup_readings_v1", storeId: 1 }), etag: '"concurrent"' });
  }
  return { store, documents, stats, flags, replace };
}

describe("pickup delivery confirmation with independent isolated storage", () => {
  it.each([1, 2])("recovers %i transient readbacks after persistence with exactly one PUT", async failures => {
    const m = memory(); m.flags.failReadbacks = failures;
    await expect(saveBeelinkPickups(m.store, report([pint], 1), tenant)).resolves.toMatchObject({ total: 1, events: [pint] });
    expect(m.stats.putCalls).toBe(1); expect(m.stats.reads).toBeLessThanOrEqual(4);
  });
  it("recovers lost PUT reply plus failed readbacks without repeating the write", async () => {
    const m = memory(); m.flags.losePutResponse = true; m.flags.failReadbacks = 2;
    await expect(saveBeelinkPickups(m.store, report([pint], 1), tenant)).resolves.toMatchObject({ total: 1, events: [pint] });
    expect(m.stats).toEqual({ reads: 4, putCalls: 1, writes: 1 });
  });
  it("exhausts three GETs without ACK or another PUT, then reconciles exact replay independently", async () => {
    const m = memory(); m.flags.failReadbacks = 3;
    await expect(saveBeelinkPickups(m.store, report([pint], 1), tenant)).rejects.toThrow("ledger_storage_read_failed_503");
    expect(m.stats).toEqual({ reads: 4, putCalls: 1, writes: 1 });
    m.flags.failReadbacks = 0;
    const first = await readBeelinkPickups(m.store, scope, tenant);
    await expect(saveBeelinkPickups(m.store, report([pint], 1), tenant)).resolves.toEqual(first);
    expect(m.stats.putCalls).toBe(1);
    await expect(saveBeelinkPickups(m.store, report([glass], 2), tenant)).resolves.toMatchObject({ total: 2, events: [pint, glass] });
  });
  it("rejects readback dropping any prior event from the whole candidate union", async () => {
    const m = memory(); await saveBeelinkPickups(m.store, report([pint], 1), tenant);
    m.flags.afterPut = () => m.replace([glass, extra], 3);
    await expect(saveBeelinkPickups(m.store, report([glass], 2), tenant)).rejects.toThrow("beelink_pickup_readback_unconfirmed");
    expect(m.stats.putCalls).toBe(2);
  });
  it.each(["size", "at"] as const)("rejects changed prior %s, not only changed incoming evidence", async field => {
    const m = memory(); await saveBeelinkPickups(m.store, report([pint], 1), tenant);
    const changed: Event = field === "size" ? { ...pint, size: "litro" } : { ...pint, at: "2026-12-16T19:00:00-07:00" };
    m.flags.afterPut = () => m.replace([changed, glass], 3);
    await expect(saveBeelinkPickups(m.store, report([glass], 2), tenant)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(m.stats.putCalls).toBe(2);
  });
  it("checks candidate observation time, including the newer previously persisted time", async () => {
    const m = memory(); await saveBeelinkPickups(m.store, report([pint], 10), tenant);
    m.flags.afterPut = () => m.replace([pint, glass], 3);
    await expect(saveBeelinkPickups(m.store, report([glass], 2), tenant)).rejects.toThrow("beelink_pickup_readback_unconfirmed");
    expect(m.stats.putCalls).toBe(2);
  });
  it("accepts a legitimate strict append retaining every candidate identity and evidence", async () => {
    const m = memory(); await saveBeelinkPickups(m.store, report([pint], 1), tenant);
    m.flags.afterPut = () => m.replace([pint, glass, extra], 3);
    await expect(saveBeelinkPickups(m.store, report([glass], 2), tenant)).resolves.toMatchObject({ total: 3, events: [pint, glass, extra] });
    expect(m.stats.putCalls).toBe(2);
  });
  it("retries only definite CAS conflict and bounds those attempts", async () => {
    const m = memory(); m.flags.conflictNext = true;
    await expect(saveBeelinkPickups(m.store, report([pint], 1), tenant)).resolves.toMatchObject({ total: 1 });
    expect(m.stats.putCalls).toBe(2); expect(m.stats.writes).toBe(1);
    const n = memory(); n.flags.conflictAlways = true;
    await expect(saveBeelinkPickups(n.store, report([pint], 1), tenant)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(n.stats.putCalls).toBe(3); expect(n.stats.writes).toBe(0);
  });
  it("never repeats an uncertain PUT that has no readable persisted result", async () => {
    const m = memory(); m.flags.failBeforePut = true;
    await expect(saveBeelinkPickups(m.store, report([pint], 1), tenant)).rejects.toThrow("beelink_pickup_readback_unconfirmed");
    expect(m.stats.putCalls).toBe(1); expect(m.stats.writes).toBe(0);
  });
  it.each([401, 403])("does not retry or fabricate absence after a post-write HTTP %i", async status => {
    const m = memory(); m.flags.failReadbacks = 1; m.flags.readStatus = status;
    await expect(saveBeelinkPickups(m.store, report([pint], 1), tenant)).rejects.toThrow(`ledger_storage_read_failed_${status}`);
    expect(m.stats).toEqual({ reads: 2, putCalls: 1, writes: 1 });
  });
  it.each(["missing", "weak_etag", "corrupt", "tenant", "date"])("refuses %s readback without another PUT", async failure => {
    const m = memory();
    m.flags.afterPut = () => {
      const actual = m.documents.get(location)!;
      if (failure === "missing") m.documents.delete(location);
      if (failure === "weak_etag") m.documents.set(location, { ...actual, etag: 'W/"weak"' });
      if (failure === "corrupt") m.documents.set(location, { ...actual, text: "not JSON" });
      if (failure === "tenant" || failure === "date") m.documents.set(location, { ...actual, text: JSON.stringify({ ...JSON.parse(actual.text), ...(failure === "tenant" ? { storeId: 2 } : { businessDate: "2026-12-15" }) }) });
    };
    await expect(saveBeelinkPickups(m.store, report([pint], 1), tenant)).rejects.toThrow();
    expect(m.stats.putCalls).toBe(1);
  });
  it("sanitizes storage details but retains safe machine diagnostic and no-confirmation message", () => {
    const secret = "https://private.invalid/photo?token=PRIVATE_TEST_VALUE";
    const error = beelinkPickupRouteError(new Error(secret), "receipt");
    expect(error.message).not.toContain(secret); expect(error.message).not.toContain("PRIVATE_TEST_VALUE");
    expect(error.message).toContain("no receipt confirmed");
    expect(beelinkPickupRouteError(new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403), "submit").message)
      .toContain("stage=object_get; blocker=ledger_storage_read_failed; upstream_status=403");
  });
});
