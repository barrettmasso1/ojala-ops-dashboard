import { describe, expect, it } from "vitest";
import { MAX_NATIVE_HISTORICAL_REPAIR_IDS, parseNativeHistoricalRepairIds, nativeHistoricalRepairMayContinue } from "./nativeHistoricalRepairPresentation";

describe("explicit native historical repair selection", () => {
  it("retains the exact persisted numeric identities", () => {
    expect(parseNativeHistoricalRepairIds("1200013, 1200021\n1230003")).toEqual([1200013, 1200021, 1230003]);
  });
  it("deduplicates without turning repeated images into additional operations", () => {
    expect(parseNativeHistoricalRepairIds("1200013;1200013 1200021")).toEqual([1200013, 1200021]);
  });
  it.each(["", "0", "-1", "1.5", "1e3", "001", "123x", "9007199254740992"]) ("rejects an unverifiable ID input %s", value => {
    expect(() => parseNativeHistoricalRepairIds(value)).toThrow();
  });
  it("bounds explicit selection to 25 unique rows", () => {
    expect(parseNativeHistoricalRepairIds(Array.from({ length: MAX_NATIVE_HISTORICAL_REPAIR_IDS }, (_, i) => String(i + 1)).join(","))).toHaveLength(25);
    expect(() => parseNativeHistoricalRepairIds(Array.from({ length: 26 }, (_, i) => String(i + 1)).join(","))).toThrow("25");
  });
});

describe("historical repair object-release continuation", () => {
  it("continues only after confirmed SQL and confirmed release", () => {
    expect(nativeHistoricalRepairMayContinue({ sqlOutcome: "committed_readback_confirmed", objectFence: { state: "released" } })).toBe(true);
  });
  it.each([
    {}, { sqlOutcome: "committed_readback_confirmed" },
    { sqlOutcome: "committed_readback_confirmed", objectFence: { state: "committed_but_fenced" } },
    { objectFence: { state: "released" } },
    { sqlOutcome: "unknown", objectFence: { state: "released" } },
  ])("stops rather than repeating or advancing an uncertain operation %j", result => {
    expect(nativeHistoricalRepairMayContinue(result)).toBe(false);
  });
});
