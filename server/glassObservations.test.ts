import { describe, expect, it } from "vitest";
import { hashText } from "./localCupLedger";
import { type LocalLedgerBlobStore, LedgerConflict } from "./localCupLedgerStorage";
import calibration from "./glassCalibration.json";
import { glassDayView, saveGlassObservation } from "./glassObservations";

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
