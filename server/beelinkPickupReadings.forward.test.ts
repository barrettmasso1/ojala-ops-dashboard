import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readBeelinkPickups, saveBeelinkPickups } from "./beelinkPickupReadings";
import { LedgerConflict, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";

const tenant = { id: 1, timezone: "America/Mazatlan" };
const scope = { deviceId: "38395f07-90c9-4ab4-a47e-a8881a3498fb", businessDate: "2026-12-16" };
const identity = (value: string) => createHash("sha256").update("isolated-forward-test/" + value).digest("hex");
const pint = { id: identity("pint-crossing-1"), at: "2026-12-16T19:00:01-07:00", size: "pint" as const };
const glass = { id: identity("glass-crossing-1"), at: "2026-12-16T19:00:02-07:00", size: "unknown" as const };
const report = (events: (typeof pint | typeof glass)[], second: number) => ({
  ...scope,
  observedAt: `2026-12-16T19:00:${String(second).padStart(2, "0")}-07:00`,
  events,
});

function isolatedStore() {
  const documents = new Map<string, BlobRead>();
  let writes = 0;
  let failReadAfterPut = false;
  let failNextRead = false;
  const store: LocalLedgerBlobStore = {
    async read(key) {
      if (failNextRead) { failNextRead = false; throw new Error("isolated transient read failure after persistence"); }
      return documents.get(key) ?? null;
    },
    async compareAndPut(key, text, expected) {
      if ((documents.get(key)?.etag ?? null) !== expected) throw new LedgerConflict("isolated concurrency");
      documents.set(key, { text, etag: JSON.stringify(String(++writes)) });
      if (failReadAfterPut) { failReadAfterPut = false; failNextRead = true; }
    },
  };
  return { store, documents, get writes() { return writes; }, loseNextAcknowledgement() { failReadAfterPut = true; } };
}

describe("forward provisional crossing acceptance with isolated storage", () => {
  it("advances 0 → 1 → 2 for a pint and a glass crossing, including unknown, and preserves exactly two identities on replay", async () => {
    const memory = isolatedStore();
    const zero = await saveBeelinkPickups(memory.store, report([], 0), tenant);
    const one = await saveBeelinkPickups(memory.store, report([pint], 1), tenant);
    const two = await saveBeelinkPickups(memory.store, report([pint, glass], 2), tenant);
    expect([zero.total, one.total, two.total]).toEqual([0, 1, 2]);
    expect(two.events).toEqual([pint, glass]);
    expect(two.authority).toBe("provisional_local_pickups");
    const writes = memory.writes;
    for (let retry = 0; retry < 4; retry++) {
      expect(await saveBeelinkPickups(memory.store, report([pint, glass], 2), tenant)).toEqual(two);
    }
    expect(memory.writes).toBe(writes);
    expect(await readBeelinkPickups(memory.store, scope, tenant)).toEqual(two);
    expect(new Set(two.events.map(event => event.id)).size).toBe(2);
    expect([...memory.documents.keys()]).toEqual([`private/beelink-pickup-readings/v1/store-1/${scope.deviceId}/${scope.businessDate}.json`]);
  });

  it("reconciles a lost acknowledgement after the first crossing and accepts the second without duplicating the first", async () => {
    const memory = isolatedStore();
    memory.loseNextAcknowledgement();
    await expect(saveBeelinkPickups(memory.store, report([pint], 1), tenant)).resolves.toMatchObject({ total: 1, events: [pint] });
    expect(memory.writes).toBe(1);
    const receipt = await readBeelinkPickups(memory.store, scope, tenant);
    expect(receipt).toMatchObject({ total: 1, events: [pint] });
    await expect(saveBeelinkPickups(memory.store, report([pint], 1), tenant)).resolves.toEqual(receipt);
    expect(memory.writes).toBe(1);
    await expect(saveBeelinkPickups(memory.store, report([pint, glass], 2), tenant)).resolves.toMatchObject({ total: 2, events: [pint, glass] });
    expect(memory.writes).toBe(2);
  });

  it("does not derive crossings from stationary/inverse trajectories or visible scene totals: only supplied confirmed crossing identities add rows", async () => {
    const memory = isolatedStore();
    await saveBeelinkPickups(memory.store, report([], 0), tenant);
    await expect(saveBeelinkPickups(memory.store, report([], 3), tenant)).resolves.toMatchObject({ total: 0, events: [] });
    await saveBeelinkPickups(memory.store, report([pint, glass], 4), tenant);
    await expect(saveBeelinkPickups(memory.store, report([], 5), tenant)).resolves.toMatchObject({ total: 2, events: [pint, glass] });
    expect([...memory.documents.keys()].every(key => !key.includes("visible-cup") && !key.includes("local-cup-ledger"))).toBe(true);
  });

  it("keeps tenant/date isolation and refuses a changed size or timestamp for an already-confirmed crossing", async () => {
    const memory = isolatedStore();
    await saveBeelinkPickups(memory.store, report([pint, glass], 2), tenant);
    await expect(readBeelinkPickups(memory.store, scope, { id: 2, timezone: tenant.timezone })).resolves.toBeNull();
    await expect(readBeelinkPickups(memory.store, { ...scope, businessDate: "2026-12-15" }, tenant)).resolves.toBeNull();
    await expect(saveBeelinkPickups(memory.store, { ...report([pint], 3), events: [{ ...pint, size: "litro" }] }, tenant)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(saveBeelinkPickups(memory.store, { ...report([pint], 3), events: [{ ...pint, at: "2026-12-16T19:00:00-07:00" }] }, tenant)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await readBeelinkPickups(memory.store, scope, tenant)).toMatchObject({ total: 2, events: [pint, glass] });
  });
});
