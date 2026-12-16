import { describe, expect, it } from "vitest";
import { readBeelinkPickups, saveBeelinkPickups } from "./beelinkPickupReadings";
import { LedgerConflict, LedgerStorageError, type BlobRead } from "./localCupLedgerStorage";

const tenant = { id: 1, timezone: "America/Mazatlan" };
const scope = { businessDate: "2025-04-20", deviceId: "459a9172-f3fc-46e6-b958-f4074b1dd7fe" };
const pint = { id: "a".repeat(64), at: "2025-04-20T19:00:00-07:00", size: "pint" as const };
const report = { ...scope, observedAt: "2025-04-20T19:01:00-07:00", events: [pint] };

function storage() {
  const documents = new Map<string, BlobRead>();
  let serial = 0;
  const options = { obscureAbsence: false, loseWriteReply: false };
  return {
    options,
    get writes() { return serial; },
    async read(key: string) {
      if (options.obscureAbsence && !documents.has(key)) throw new LedgerStorageError("denied", "object_get", 403);
      return documents.get(key) ?? null;
    },
    async compareAndPut(key: string, text: string, expected: string | null) {
      if ((documents.get(key)?.etag ?? null) !== expected) throw new LedgerConflict("changed");
      documents.set(key, { text, etag: JSON.stringify(String(++serial)) });
      if (options.loseWriteReply) throw new Error("response lost after persistence");
    },
  };
}

describe("Beelink provisional pickups", () => {
  it("accepts exact retries and later observations without counting the same pickup twice", async () => {
    const store = storage();
    await expect(saveBeelinkPickups(store, report, tenant)).resolves.toMatchObject({ total: 1 });
    await expect(saveBeelinkPickups(store, report, tenant)).resolves.toMatchObject({ total: 1 });
    expect(store.writes).toBe(1);
    const fresh = { ...report, observedAt: "2025-04-20T19:02:00-07:00", events: [] };
    await expect(saveBeelinkPickups(store, fresh, tenant)).resolves.toMatchObject({
      total: 1, observedAt: fresh.observedAt, events: [pint],
    });
    await expect(readBeelinkPickups(store, scope, tenant)).resolves.toMatchObject({ total: 1 });
    await expect(readBeelinkPickups(store, scope, { ...tenant, id: 2 })).resolves.toBeNull();
  });

  it("confirms a write whose reply was lost using exact persisted identity", async () => {
    const store = storage();
    store.options.obscureAbsence = true;
    store.options.loseWriteReply = true;
    await expect(saveBeelinkPickups(store, report, tenant)).resolves.toMatchObject({ total: 1, events: [pint] });
    expect(store.writes).toBe(1);
  });

  it("rejects a changed event under the same identity and a different business date", async () => {
    const store = storage();
    await saveBeelinkPickups(store, report, tenant);
    await expect(saveBeelinkPickups(store, { ...report, events: [{ ...pint, size: "litro" }] }, tenant))
      .rejects.toMatchObject({ code: "CONFLICT" });
    await expect(saveBeelinkPickups(store, { ...report, businessDate: "2025-04-19" }, tenant))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(store.writes).toBe(1);
  });
});
