import { describe, expect, it } from "vitest";
import {
  addDemoDelivery,
  createBarrettDemo,
  DEMO_EVENT_LIMIT,
  DEMO_STORAGE_MAX_CHARS,
  demoScopeKey,
  demoSummary,
  parseBarrettDemo,
  serializeBarrettDemo,
  type DemoScope,
} from "@shared/barrettDemo";
import {
  demoBarrettHref,
  formatDemoTimestamp,
  readDemoStorage,
  resetDemoStorage,
  resolveDemoDate,
  writeDemoStorage,
  type DemoStorage,
} from "./barrettDemoStorage";

const scope: DemoScope = { storeId: 1, businessDate: "2026-12-08" };
function storage() {
  const values = new Map<string, string>();
  const api: DemoStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: key => {
      values.delete(key);
    },
  };
  return { values, api };
}
const event = {
  id: "demo-test-1",
  size: "chico" as const,
  simulatedAt: 1_796_784_000_000,
};

describe("Barrett fictitious model", () => {
  it("starts with requested demo values, independent from real photos or server records", () => {
    const state = createBarrettDemo(scope);
    expect(state.sales).toEqual({ chico: 4, mediano: 8, pint: 3, litro: 1 });
    expect(state.openingLiters).toBe(24);
    expect(state.outputLiters).toBe(7.5);
    expect(demoSummary(state)).toMatchObject({
      salesTotal: 16,
      remainingLiters: 16.5,
      deliveries: 0,
    });
  });
  it("repeating the same ID never duplicates an event or increases any count", () => {
    const first = addDemoDelivery(createBarrettDemo(scope), event);
    expect(first.outcome).toBe("added");
    const repeat = addDemoDelivery(first.state, { ...event, size: "litro" });
    expect(repeat.outcome).toBe("duplicate");
    expect(repeat.state).toBe(first.state);
    expect(demoSummary(repeat.state).deliveries).toBe(1);
    expect(repeat.state.events[0].size).toBe("chico");
  });
  it("an unknown size is an unknown delivery, not zero, a sale or a volume change", () => {
    const initial = createBarrettDemo(scope);
    const result = addDemoDelivery(initial, { ...event, size: null });
    expect(result.state.sales).toEqual(initial.sales);
    expect(result.state.outputLiters).toBe(7.5);
    expect(demoSummary(result.state)).toMatchObject({
      deliveries: 1,
      unknown: 1,
      bySize: { chico: 0, mediano: 0, pint: 0, litro: 0 },
    });
    expect(result.state.events[0].size).toBeNull();
  });
  it("caps events without evicting IDs, including deduplication at the cap", () => {
    let state = createBarrettDemo(scope);
    for (let i = 0; i < DEMO_EVENT_LIMIT; i++)
      state = addDemoDelivery(state, { ...event, id: `demo-${i}` }).state;
    expect(addDemoDelivery(state, { ...event, id: "demo-100" }).outcome).toBe(
      "limit"
    );
    expect(addDemoDelivery(state, { ...event, id: "demo-0" }).outcome).toBe(
      "duplicate"
    );
    expect(state.events).toHaveLength(DEMO_EVENT_LIMIT);
    expect(serializeBarrettDemo(state).length).toBeLessThan(
      DEMO_STORAGE_MAX_CHARS
    );
  });
  it("rejects arbitrary/real IDs and invalid event sizes", () => {
    const state = createBarrettDemo(scope);
    expect(
      addDemoDelivery(state, { ...event, id: "private-photo-url" }).outcome
    ).toBe("invalid");
    expect(
      addDemoDelivery(state, { ...event, size: "unknown" as any }).outcome
    ).toBe("invalid");
    expect(addDemoDelivery(state, { ...event, simulatedAt: NaN }).outcome).toBe(
      "invalid"
    );
  });
});

describe("Barrett local persistence", () => {
  it("isolates stores and dates and restores only the current scope", () => {
    const { api } = storage();
    const otherStore = { ...scope, storeId: 2 };
    const otherDate = { ...scope, businessDate: "2026-12-09" };
    const edited = addDemoDelivery(createBarrettDemo(scope), event).state;
    edited.sales.chico = 30;
    expect(writeDemoStorage(api, edited)).toBe(true);
    expect(readDemoStorage(api, scope).state.sales.chico).toBe(30);
    expect(readDemoStorage(api, otherStore).state.sales.chico).toBe(4);
    expect(readDemoStorage(api, otherDate).state.events).toEqual([]);
    expect(new Set([scope, otherStore, otherDate].map(demoScopeKey)).size).toBe(
      3
    );
    expect(
      parseBarrettDemo(serializeBarrettDemo(edited), otherStore)
    ).toBeNull();
    expect(
      parseBarrettDemo(serializeBarrettDemo(edited), otherDate)
    ).toBeNull();
  });
  it("reset removes only the current scope and reloads defaults while preserving other scopes and unrelated data", () => {
    const { api, values } = storage();
    const other = { ...scope, storeId: 2 };
    const otherDate = { ...scope, businessDate: "2026-12-09" };
    for (const target of [scope, other, otherDate])
      writeDemoStorage(
        api,
        addDemoDelivery(createBarrettDemo(target), event).state
      );
    values.set("unrelated", "keep");
    const reset = resetDemoStorage(api, scope);
    expect(reset.persisted).toBe(true);
    expect(reset.state).toEqual(createBarrettDemo(scope));
    expect(values.has(demoScopeKey(scope))).toBe(false);
    expect(readDemoStorage(api, scope).state.events).toEqual([]);
    expect(readDemoStorage(api, other).state.events).toHaveLength(1);
    expect(readDemoStorage(api, otherDate).state.events).toHaveLength(1);
    expect(values.get("unrelated")).toBe("keep");
  });
  it.each([
    "{bad JSON",
    "null",
    "[]",
    "{}",
    '"string"',
    " ".repeat(DEMO_STORAGE_MAX_CHARS + 1),
  ])("handles malformed/oversized local JSON without throwing", raw => {
    const { api, values } = storage();
    values.set(demoScopeKey(scope), raw);
    const restored = readDemoStorage(api, scope);
    expect(restored.status).toBe("invalid");
    expect(restored.state).toEqual(createBarrettDemo(scope));
  });
  it("validates negative/huge numbers, impossible dates, duplicated events, unknown keys and inconsistent liters", () => {
    const initial = createBarrettDemo(scope);
    const malformed = [
      { ...initial, sales: { ...initial.sales, chico: -1 } },
      { ...initial, sales: { ...initial.sales, chico: 10001 } },
      { ...initial, outputLiters: 25 },
      { ...initial, events: [event, event] },
      {
        ...initial,
        events: Array.from({ length: DEMO_EVENT_LIMIT + 1 }, (_, i) => ({
          ...event,
          id: `demo-${i}`,
        })),
      },
      { ...initial, scope: { ...scope, businessDate: "2026-02-30" } },
      { ...initial, imageUrl: "/private-photo" },
      { ...initial, events: [{ ...event, imageUrl: "/private-photo" }] },
    ];
    for (const state of malformed)
      expect(parseBarrettDemo(JSON.stringify(state), scope)).toBeNull();
  });
  it("whitelists serialized simulation fields and never persists private image data", () => {
    const initial = createBarrettDemo(scope);
    const withPrivateData = {
      ...initial,
      imageUrl: "/private-real-photo",
      photos: [{ receivedAt: new Date(), imageUrl: "/private-real-photo" }],
      events: [
        { ...event, imageUrl: "/private-real-photo", receivedAt: new Date() },
      ],
    };
    const serialized = serializeBarrettDemo(withPrivateData);
    expect(serialized).not.toContain("private");
    expect(serialized).not.toContain("imageUrl");
    expect(serialized).not.toContain("receivedAt");
    expect(parseBarrettDemo(serialized, scope)?.events).toEqual([event]);
  });
  it("survives unavailable storage, quota and blocked read/write/reset without clearing another key", () => {
    const blocked: DemoStorage = {
      getItem: () => {
        throw Error("blocked");
      },
      setItem: () => {
        throw Error("quota");
      },
      removeItem: () => {
        throw Error("blocked");
      },
    };
    for (const api of [null, blocked]) {
      expect(readDemoStorage(api, scope).status).toBe("unavailable");
      expect(writeDemoStorage(api, createBarrettDemo(scope))).toBe(false);
      expect(resetDemoStorage(api, scope)).toEqual({
        state: createBarrettDemo(scope),
        persisted: false,
      });
    }
  });
  it("rejects unsafe scope keys", () => {
    for (const invalid of [
      { ...scope, storeId: 0 },
      { ...scope, storeId: -1 },
      { ...scope, storeId: 1.5 },
      { ...scope, businessDate: "../../private" },
    ]) {
      expect(() => demoScopeKey(invalid)).toThrow();
    }
  });
});

describe("Barrett navigation and local timestamps", () => {
  it("always preserves selected date in the link, including store-today", () => {
    expect(demoBarrettHref(scope.businessDate)).toBe(
      "/dashboard/demo-barrett?date=2026-12-08"
    );
  });
  it("reacts to a new search and ignores attempted store overrides", () => {
    expect(
      resolveDemoDate("date=2026-12-08&storeId=999", "2026-12-09").date
    ).toBe("2026-12-08");
    expect(resolveDemoDate("date=2026-12-09", "2026-12-09").date).toBe(
      "2026-12-09"
    );
    expect(resolveDemoDate("", "2026-12-09")).toEqual({
      date: "2026-12-09",
      error: null,
    });
  });
  it.each([
    "date=",
    "date=tomorrow",
    "date=2026-02-30",
    "date=2026-13-08",
    "date=2026-12-08&date=2026-12-09",
    "date=08-12-2026",
  ])("invalid or ambiguous dates do not silently become today", search => {
    const result = resolveDemoDate(search, "2026-12-09");
    expect(result.date).toBeNull();
    expect(result.error).toContain("Fecha inválida");
  });
  it("uses the store timezone rather than browser timezone and preserves distinct receipt/capture times", () => {
    const captured = formatDemoTimestamp(
      "2026-12-08T20:00:00.000Z",
      "America/Mazatlan"
    );
    const received = formatDemoTimestamp(
      "2026-12-08T21:00:00.000Z",
      "America/Mazatlan"
    );
    expect(captured).toContain("13:00:00");
    expect(received).toContain("14:00:00");
    expect(formatDemoTimestamp(null, "America/Mazatlan")).toBe("No disponible");
    expect(formatDemoTimestamp("bad", "America/Mazatlan")).toBe(
      "No disponible"
    );
  });
});
