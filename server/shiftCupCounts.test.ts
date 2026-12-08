import { describe, expect, it } from "vitest";
import { LedgerConflict } from "./localCupLedgerStorage";
import { readShiftCupCounts, saveShiftCupCounts, ShiftCupCountConflict } from "./shiftCupCounts";

function memoryStore() {
  const rows = new Map<string, { text: string; etag: string }>();
  let writes = 0;
  return {
    read: async (key: string) => rows.get(key) ?? null,
    compareAndPut: async (key: string, text: string, expected: string | null) => {
      if ((rows.get(key)?.etag ?? null) !== expected) throw new LedgerConflict("conflict");
      rows.set(key, { text, etag: String(++writes) });
    },
    writes: () => writes,
  };
}

const input = { businessDate: "2026-01-07", counts: { chico: 2, mediano: 3, pint: 1, litro: 0 }, expectedRevision: null };

describe("shift cup counts", () => {
  it("reads the four confirmed values from storage without adding a retried submission", async () => {
    const store = memoryStore();
    const result = await saveShiftCupCounts(store, 1, 7, input);
    expect(await saveShiftCupCounts(store, 1, 7, input)).toEqual(result);
    expect(store.writes()).toBe(1);
    expect((await readShiftCupCounts(store, 1, input.businessDate))?.record.counts).toEqual(input.counts);
    expect(await readShiftCupCounts(store, 2, input.businessDate)).toBeNull();
    expect(await readShiftCupCounts(store, 1, "2026-01-08")).toBeNull();
  });

  it("creates a day when the provider denies reads of absent objects and never replaces an existing count on a create", async () => {
    const underlying = memoryStore();
    const store = {
      ...underlying,
      async read(key: string) {
        const found = await underlying.read(key);
        if (!found) throw new Error("provider denied read of absent object");
        return found;
      },
    };
    const first = await saveShiftCupCounts(store, 1, 7, input);
    expect(await saveShiftCupCounts(store, 1, 7, input)).toEqual(first);
    await expect(saveShiftCupCounts(store, 1, 7, {
      ...input, counts: { ...input.counts, chico: 9 },
    })).rejects.toBeInstanceOf(ShiftCupCountConflict);
    expect(await readShiftCupCounts(store, 1, input.businessDate)).toEqual(first);
    expect(underlying.writes()).toBe(1);
  });

  it("guards simultaneous changes and preserves the winning submission", async () => {
    const store = memoryStore();
    const first = await saveShiftCupCounts(store, 1, 7, input);
    const results = await Promise.allSettled([4, 5].map(mediano => saveShiftCupCounts(store, 1, 7, {
      ...input, expectedRevision: first.revision, counts: { ...input.counts, mediano },
    })));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    const failed = results.find(result => result.status === "rejected");
    expect(failed?.reason).toBeInstanceOf(ShiftCupCountConflict);
    expect(store.writes()).toBe(2);
  });
});
