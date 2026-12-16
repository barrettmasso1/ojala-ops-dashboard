import { describe, expect, it, vi } from "vitest";
import { hashText } from "./localCupLedger";
import { type LocalLedgerBlobStore, LedgerConflict, LedgerStorageError } from "./localCupLedgerStorage";
import calibration from "./glassCalibration.json";
import { glassDayView, readGlassDayStatus, saveGlassObservation } from "./glassObservations";
import { localLedgerFailureDiagnostic } from "./localLedgerRouteErrors";

function setup() {
  let text: string | null = null, revision = 0;
  const store: LocalLedgerBlobStore = {
    async read() { return text === null ? null : { text, etag: String(revision) }; },
    async compareAndPut(_key, next, etag) {
      if (etag !== (text === null ? null : String(revision))) throw new LedgerConflict("concurrent");
      text = next; revision++;
    },
  };
  const example = (first: string, x = 1180) => {
    const targetBox: [number,number,number,number] = [x, 990, 60, 70];
    return {
      eventId: hashText(calibration.deviceId+"/glass/"+first+"/"+targetBox.join(",")),
      deviceId: calibration.deviceId, cameraName: "handoff" as const, businessDate: "2020-11-30",
      size: "chico" as const, modelSha256: calibration.modelSha256, firstAt: "2020-12-01T03:17:59.000Z",
      observedAt: "2020-12-01T03:18:02.000Z", firstImageSha256: first, secondImageSha256: "b".repeat(64),
      targetBox, minScoreMilli: 823,
    };
  };
  return { store, example };
}
const tz = "America/Mazatlan";
describe("glass observations", () => {
  it("preserves simultaneous sightings and confirms an idempotent retry", async () => {
    const { store, example } = setup();
    const a = example("a".repeat(64)), b = example("c".repeat(64), 1310);
    await Promise.all([a,b].map(record => saveGlassObservation(store, 1, tz, record)));
    expect((await saveGlassObservation(store, 1, tz, a)).record).toEqual(a);
    expect((await glassDayView(store, 1, a.deviceId, a.businessDate, tz)).total).toBe(2);
    await expect(saveGlassObservation(store, 1, tz, { ...a, size: "mediano" })).rejects.toThrow("conflict");
  });
  it("creates conditionally before a fresh read of a new private key", async () => {
    const { store, example } = setup();
    const protectedStore: LocalLedgerBlobStore = {
      ...store,
      async read(key) {
        const result = await store.read(key);
        if (!result) throw new Error("storage_get_403");
        return result;
      },
    };
    const record = example("a".repeat(64));
    expect((await saveGlassObservation(protectedStore, 1, tz, record)).record).toEqual(record);
  });
  it("rejects a repeated image, uncalibrated store and inconsistent business date", async () => {
    const { store, example } = setup(); const a = example("a".repeat(64));
    for (const record of [{ ...a, secondImageSha256: a.firstImageSha256 }, { ...a, businessDate: "2020-12-01" }])
      await expect(saveGlassObservation(store, 1, tz, record)).rejects.toThrow("invalid_glass");
    await expect(saveGlassObservation(store, 2, tz, a)).rejects.toThrow("invalid_glass");
  });
});

describe("optional dashboard glass day status (isolated storage only)", () => {
  const day = "2026-11-30", deviceId = calibration.deviceId;
  const key = `glass-observations/v1/store-1/${deviceId}/${day}.json`;
  const document = (records: unknown[] = []) => ({ version: 1, storeId: 1, deviceId, businessDate: day, records });
  function readOnly(text: string | null) {
    return {
      read: vi.fn(async (_key: string) => text === null ? null : { text, etag: '"private-etag"' }),
      compareAndPut: vi.fn(async () => { throw new Error("read_must_not_write"); }),
    };
  }
  function record(first: string, size: "chico" | "mediano", x: number) {
    const { example } = setup();
    return { ...example(first, x), size, businessDate: day,
      firstAt: "2026-12-01T03:17:59.000Z", observedAt: "2026-12-01T03:18:02.000Z" };
  }
  it("only an explicit adapter null/GET 404 establishes an absent document", async () => {
    const store = readOnly(null);
    expect(await readGlassDayStatus(store, 1, deviceId, day, tz)).toEqual({
      businessDate: day, deviceId, availability: "absent", records: [], total: 0,
    });
    expect(store.read).toHaveBeenCalledTimes(1);
    expect(store.read).toHaveBeenCalledWith(key);
    expect(store.compareAndPut).not.toHaveBeenCalled();
  });
  it("keeps an existing, verified empty document available, not absent or a scene count", async () => {
    const store = readOnly(JSON.stringify(document()));
    expect(await readGlassDayStatus(store, 1, deviceId, day, tz)).toEqual({
      businessDate: day, deviceId, availability: "available", records: [], total: 0,
    });
    expect(store.compareAndPut).not.toHaveBeenCalled();
  });
  it.each([
    new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403),
    new LedgerStorageError("ledger_storage_read_failed_404", "object_get", 404),
    new Error("Storage signed URL failed (403): PRIVATE_DOCUMENT https://signed.invalid/?token=SECRET"),
    new Error("Storage signed URL failed (404): PRIVATE_DOCUMENT https://signed.invalid/?token=SECRET"),
    new Error("ledger_storage_read_failed_500"),
    Object.assign(new Error("PRIVATE_DOCUMENT https://signed.invalid/?token=SECRET"), { name: "AbortError" }),
    new Error("AccessDenied PRIVATE_DOCUMENT https://signed.invalid/?token=SECRET"),
  ])("contains optional read failure without converting it to absence: %s", async error => {
    const store = readOnly(null);
    store.read.mockRejectedValue(error);
    const result = await readGlassDayStatus(store, 1, deviceId, day, tz);
    expect(result).toEqual({ businessDate: day, deviceId, availability: "unavailable", records: null, total: null,
      diagnostic: localLedgerFailureDiagnostic(error) });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_DOCUMENT|https:|SECRET|stack|private-etag/);
    expect(store.read).toHaveBeenCalledTimes(1);
    expect(store.read).toHaveBeenCalledWith(key);
    expect(store.compareAndPut).not.toHaveBeenCalled();
  });
  it.each(["", "{", "null", "{}", JSON.stringify({ ...document(), records: null })])("does not turn corrupt or empty object bytes %s into zero observations", async text => {
    const store = readOnly(text);
    const result = await readGlassDayStatus(store, 1, deviceId, day, tz);
    expect(result).toMatchObject({ businessDate: day, availability: "unavailable", records: null, total: null });
    expect(store.compareAndPut).not.toHaveBeenCalled();
  });
  it("preserves both November 30 observations and the exact legacy projection without writes", async () => {
    const rows = [record("a".repeat(64), "chico", 1180), record("c".repeat(64), "mediano", 1310)];
    const store = readOnly(JSON.stringify(document(rows)));
    const before = await glassDayView(store, 1, deviceId, day, tz);
    const result = await readGlassDayStatus(store, 1, deviceId, day, tz);
    expect(result).toEqual({ ...before, deviceId, availability: "available" });
    expect(result.total).toBe(2);
    expect(result.records?.map(row => row.size)).toEqual(["chico", "mediano"]);
    expect((await readGlassDayStatus(store, 1, deviceId, day, tz))).toEqual(result);
    expect(store.compareAndPut).not.toHaveBeenCalled();
  });
  it("keeps the existing fifty-row limit and full observation total", async () => {
    const rows = Array.from({ length: 51 }, (_, index) => record((index + 1).toString(16).padStart(64, "0"), "chico", 1180));
    const store = readOnly(JSON.stringify(document(rows)));
    const result = await readGlassDayStatus(store, 1, deviceId, day, tz);
    expect(result).toEqual({ ...await glassDayView(store, 1, deviceId, day, tz), deviceId, availability: "available" });
    expect(result.total).toBe(51); expect(result.records).toHaveLength(50);
  });
  it.each([
    { ...document(), storeId: 2 },
    { ...document(), deviceId: "11111111-1111-4111-8111-111111111111" },
    { ...document(), businessDate: "2026-12-01" },
    document([{ ...record("a".repeat(64), "chico", 1180), businessDate: "2026-12-01" }]),
    document([{ ...record("a".repeat(64), "chico", 1180), deviceId: "11111111-1111-4111-8111-111111111111" }]),
    document([{ ...record("a".repeat(64), "chico", 1180), observedAt: "2026-12-01T07:00:00.000Z" }]),
    document([{ ...record("a".repeat(64), "chico", 1180), eventId: "d".repeat(64) }]),
    document([record("a".repeat(64), "chico", 1180), record("a".repeat(64), "chico", 1180)]),
  ])("rejects scope, date, identity and duplicate corruption instead of presenting absence", async content => {
    const store = readOnly(JSON.stringify(content));
    const result = await readGlassDayStatus(store, 1, deviceId, day, tz);
    expect(result).toMatchObject({ businessDate: day, deviceId, availability: "unavailable", records: null, total: null });
    expect(store.read).toHaveBeenCalledTimes(1);
    expect(store.read).toHaveBeenCalledWith(key);
    expect(store.compareAndPut).not.toHaveBeenCalled();
  });
});
