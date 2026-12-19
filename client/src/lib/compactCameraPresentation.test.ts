import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_CAMERA_QUERY_OPTIONS } from "./dashboardLiveState";
import { selectConfirmedCameraData } from "./cameraQueryData";
import { LOCAL_CAMERA_DEVICE_ID } from "./localLedgerPresentation";
import {
  anchoredCameraHistory,
  buildCompactCameraPresentation,
  cameraObservationMatchesDate,
  cameraReportMatchesScope,
  compactCameraScopeKey,
  compactCameraStatus,
  compareCameraTimes,
  filterCameraRows,
  sortAndDeduplicateCameraRows,
  type CompactCameraRow,
  type CompactCameraScope,
  type CompactPickupReport,
  type CompactVisibleReading,
  type CompactVisibleReport,
} from "./compactCameraPresentation";

type Query<T> = {
  data?: T | null;
  error?: Error | null;
  isLoading?: boolean;
  isFetching?: boolean;
};
const state = vi.hoisted(() => ({
  visible: {} as Query<CompactVisibleReport>,
  pickups: {} as Query<CompactPickupReport>,
  session: {} as Query<{ storeId: number }>,
  visibleHook: vi.fn(),
  pickupHook: vi.fn(),
  sessionHook: vi.fn(),
}));
// External RPC/session transport only. No backend, network, DB, or credential access.
vi.mock("@/lib/trpc", () => ({
  trpc: {
    auth: { me: { useQuery: state.sessionHook } },
    dashboard: {
      visibleCupReadings: { useQuery: state.visibleHook },
      beelinkPickups: { useQuery: state.pickupHook },
    },
  },
}));
import { CompactCameraPanel } from "../components/CompactCameraPanel";

const scope: CompactCameraScope = {
  businessDate: "2026-12-16",
  deviceId: LOCAL_CAMERA_DEVICE_ID,
  storeId: 1,
  timeZone: "America/Mazatlan",
};
function scene(
  id = "scene-1",
  total: number | null = 3,
  labels = ["chico", "pint", "unknown"],
  at = "2026-12-16T19:00:00-07:00"
): CompactVisibleReading {
  return {
    id,
    visibleCups: total,
    labels,
    observedAt: at,
    receivedAt: "2026-12-17T02:00:03.000Z",
    sourceLineSha256: "original-line-sha",
  };
}
function visible(records = [scene()]): CompactVisibleReport {
  return {
    ...scope,
    storeId: 1,
    source: "beelink_visible_cups_jsonl",
    authority: "visible_snapshot_only",
    records,
    latest: records.at(-1) ?? null,
    lastReadAt: "2026-12-17T02:00:04.000Z",
  };
}
function pickups(
  events: CompactPickupReport["events"] = [
    { id: "pickup-1", at: "2026-12-16T18:58:00-07:00", size: "mediano" },
    { id: "pickup-2", at: "2026-12-16T19:01:00-07:00", size: "unknown" },
  ]
): CompactPickupReport {
  return {
    ...scope,
    storeId: 1,
    protocol: "ojala_beelink_pickup_readings_v1",
    authority: "provisional_local_pickups",
    observedAt: "2026-12-16T19:02:00-07:00",
    total: events.length,
    events,
  };
}
function build(
  v: CompactVisibleReport | null = visible(),
  p: CompactPickupReport | null = pickups(),
  active = scope
) {
  return buildCompactCameraPresentation({
    scope: active,
    visible: v,
    pickups: p,
  });
}
function render(active = scope) {
  return renderToStaticMarkup(
    React.createElement(CompactCameraPanel, {
      businessDate: active.businessDate,
      timeZone: active.timeZone,
    })
  );
}
function total(html: string) {
  return html.match(/data-testid="compact-visible-total"[^>]*>([^<]*)<\/p>/)?.[1];
}
function rows(count = 35): CompactCameraRow[] {
  return Array.from({ length: count }, (_, index) => ({
    key: `visible:${index}`,
    source: "visible",
    id: `${index}`,
    at: `2026-12-16T19:00:${String(59 - index).padStart(2, "0")}-07:00`,
    receivedAt: null,
    total: index,
    labels: [],
    size: null,
    authority: "visible_snapshot_only",
    sourceLineSha256: null,
    protocol: null,
  }));
}
beforeEach(() => {
  state.visible = { data: visible(), isLoading: false, isFetching: false };
  state.pickups = { data: pickups(), isLoading: false, isFetching: false };
  state.session = { data: { storeId: 1 }, isLoading: false };
  state.visibleHook.mockReset().mockImplementation(() => ({ ...state.visible, error: state.visible.error ?? null, isSuccess: !state.visible.error && !state.visible.isLoading, isError: Boolean(state.visible.error), isFetching: Boolean(state.visible.isFetching) }));
  state.pickupHook.mockReset().mockImplementation(() => ({ ...state.pickups, error: state.pickups.error ?? null, isSuccess: !state.pickups.error && !state.pickups.isLoading, isError: Boolean(state.pickups.error), isFetching: Boolean(state.pickups.isFetching) }));
  state.sessionHook.mockReset().mockImplementation(() => state.session);
});

describe("compact camera totals, evidence and identity", () => {
  it("uses only the latest scene: 10 + 10 remains 10, then 5 becomes 5", () => {
    const tenA = scene("a", 10, [], "2026-12-16T18:00:00-07:00");
    const tenB = scene("b", 10, [], "2026-12-16T18:01:00-07:00");
    expect(build(visible([tenA, tenB])).visibleTotal).toBe(10);
    expect(build(visible([tenA, tenB, scene("c", 5)])).visibleTotal).toBe(5);
    expect(build(visible([tenA, tenB])).pickupTotal).toBe(2);
  });
  it("takes newest observation time rather than input order or reception time", () => {
    const newer = scene("newer", 5),
      older = scene("older", 10, [], "2026-12-16T18:00:00-07:00");
    older.receivedAt = "2026-12-17T05:00:00.000Z";
    expect(build(visible([newer, older])).latest?.id).toBe("newer");
  });
  it("does not reconstruct missing totals or convert absence to zero", () => {
    expect(
      build(visible([scene("missing", null, ["chico"])]), null).visibleTotal
    ).toBeNull();
    expect(build(null, null).visibleTotal).toBeNull();
    expect(build(null, null).pickupTotal).toBeNull();
    const p = pickups();
    p.total = null;
    expect(build(null, p).pickupTotal).toBeNull();
  });
  it("preserves explicit zeros of each independent report", () => {
    const view = build(visible([scene("zero", 0, [])]), pickups([]));
    expect(view.visibleTotal).toBe(0);
    expect(view.pickupTotal).toBe(0);
    expect(view.visibleBreakdown).toEqual({
      chico: 0,
      mediano: 0,
      pint: 0,
      litro: 0,
      unknown: 0,
    });
  });
  it("includes missing labels and all unknown names without inventing classification", () => {
    const record = scene("labels", 8, [
      "CHICO",
      "mediano",
      "pint",
      "litro",
      "sin etiqueta",
      "unknown",
      "pint sin calibrar",
    ]);
    const p = pickups([
      { id: "u", at: "2026-12-16T19:01:00-07:00", size: "no identificado" },
    ]);
    const before = JSON.stringify({ record, p });
    const view = build(visible([record]), p);
    expect(view.visibleBreakdown).toEqual({
      chico: 1,
      mediano: 1,
      pint: 1,
      litro: 1,
      unknown: 4,
    });
    expect(view.pickupBreakdown.unknown).toBe(1);
    expect(JSON.stringify({ record, p })).toBe(before);
    expect(view.rows.find(row => row.source === "visible")?.labels).toEqual(
      record.labels
    );
  });
  it("deduplicates only source+ID and keeps original IDs and timestamps", () => {
    const same = scene("same");
    const p = pickups([
      { id: "same", at: "2026-12-16T19:00:00-07:00", size: "unknown" },
      { id: "same", at: "2026-12-16T19:00:00-07:00", size: "unknown" },
    ]);
    const result = build(visible([same, same]), p);
    expect(result.rows.map(row => row.key)).toEqual([
      "pickup:same",
      "visible:same",
    ]);
    expect(result.rows.map(row => row.id)).toEqual(["same", "same"]);
    expect(result.rows.find(row => row.source === "visible")?.receivedAt).toBe(
      same.receivedAt
    );
    expect(
      result.rows.find(row => row.source === "pickup")?.receivedAt
    ).toBeNull();
    expect(result.rows.find(row => row.source === "pickup")?.total).toBeNull();
  });
  it("sorts newest-first stably and retains sub-millisecond precision", () => {
    expect(
      compareCameraTimes(
        "2026-12-17T02:00:00.000002Z",
        "2026-12-16T19:00:00.000001-07:00"
      )
    ).toBeGreaterThan(0);
    expect(
      compareCameraTimes(
        "2026-12-17T02:00:00.120Z",
        "2026-12-16T19:00:00.12-07:00"
      )
    ).toBe(0);
    const input = rows(3).reverse();
    expect(
      sortAndDeduplicateCameraRows([...input, input[0]]).map(row => row.key)
    ).toEqual(["visible:0", "visible:1", "visible:2"]);
    expect(
      sortAndDeduplicateCameraRows([{ ...input[0], at: "invalid" }])
    ).toEqual([]);
  });
  it.each([null, -1, 1.5, Number.NaN])(
    "rejects invalid scene total %s rather than presenting zero",
    value => {
      expect(build(visible([scene("invalid", value)])).visibleTotal).toBeNull();
    }
  );
  it("uses an allowlisted row projection, not raw storage documents", () => {
    const record = {
      ...scene(),
      sourceLine: "PRIVATE_RAW_DOCUMENT",
      apiKey: "SECRET_KEY",
      signedUrl: "https://private.example/signed",
    };
    const view = build(visible([record]));
    const projected = JSON.stringify(view.rows);
    expect(projected).not.toContain("PRIVATE_RAW_DOCUMENT");
    expect(projected).not.toContain("SECRET_KEY");
    expect(projected).not.toContain("signedUrl");
    expect(projected).toContain("original-line-sha");
  });
});

describe("scope and date privacy", () => {
  it.each([
    { storeId: 2 },
    { deviceId: "another-device" },
    { businessDate: "2026-12-15" },
  ])("rejects another report scope %j", patch => {
    const v = { ...visible(), ...patch },
      p = { ...pickups(), ...patch };
    expect(cameraReportMatchesScope(v, scope)).toBe(false);
    expect(build(v, p).rows).toEqual([]);
    expect(build(v, p).visibleRejected).toBe(true);
  });
  it("requires a known positive session tenant", () => {
    for (const storeId of [undefined, null, 0, -1])
      expect(build(visible(), pickups(), { ...scope, storeId }).rows).toEqual(
        []
      );
  });
  it("validates observations using the store-local date, not UTC date", () => {
    expect(cameraObservationMatchesDate("2026-12-17T02:00:00Z", scope)).toBe(
      true
    );
    expect(cameraObservationMatchesDate("2026-12-17T08:00:00Z", scope)).toBe(
      false
    );
    expect(cameraObservationMatchesDate("invalid", scope)).toBe(false);
    expect(
      cameraObservationMatchesDate(scene().observedAt, {
        ...scope,
        timeZone: "invalid",
      })
    ).toBe(false);
  });
  it("rejects a mismatched scene or crossing instead of hiding it inside daily totals", () => {
    expect(
      build(
        visible([scene("wrong", 10, [], "2026-12-15T19:00:00-07:00")]),
        null
      ).visibleTotal
    ).toBeNull();
    const p = pickups([
      { id: "wrong", size: "pint", at: "2026-12-15T19:00:00-07:00" },
    ]);
    expect(build(null, p).pickupTotal).toBeNull();
  });
  it("rejects wrong authority and distinguishes every cache/history scope", () => {
    expect(
      build(
        { ...visible(), authority: "physical_deliveries" },
        { ...pickups(), authority: "sales" }
      ).rows
    ).toEqual([]);
    const key = compactCameraScopeKey(scope);
    expect(
      compactCameraScopeKey({ ...scope, businessDate: "2026-12-15" })
    ).not.toBe(key);
    expect(compactCameraScopeKey({ ...scope, storeId: 2 })).not.toBe(key);
    expect(compactCameraScopeKey({ ...scope, timeZone: "UTC" })).not.toBe(key);
  });
});

describe("anchored available history", () => {
  it("preserves page row IDs and anchor when newer rows arrive", () => {
    const initial = rows();
    const keys = initial.map(row => row.key);
    const before = anchoredCameraHistory({
      rows: initial,
      anchorKeys: keys,
      filter: "all",
      page: 1,
    });
    const newest = {
      ...initial[0],
      id: "new",
      key: "visible:new",
      at: "2026-12-16T19:02:00-07:00",
    };
    const updated = anchoredCameraHistory({
      rows: [newest, ...initial],
      anchorKeys: keys,
      filter: "all",
      page: 1,
    });
    expect(updated.rows.map(row => row.key)).toEqual(
      before.rows.map(row => row.key)
    );
    expect(updated.anchorId).toBe("visible:10");
    expect(updated.page).toBe(1);
    expect(updated.newCount).toBe(1);
    expect([newest, ...initial].slice(0, 5)[0].id).toBe("new");
  });
  it("also anchors first page and accepts new rows only on explicit rebase", () => {
    const original = rows(15),
      newer = { ...original[0], key: "pickup:new", source: "pickup" as const };
    const all = [newer, ...original],
      keys = original.map(row => row.key);
    expect(
      anchoredCameraHistory({
        rows: all,
        anchorKeys: keys,
        filter: "all",
        page: 0,
      }).rows[0].key
    ).toBe("visible:0");
    expect(
      anchoredCameraHistory({
        rows: all,
        anchorKeys: all.map(row => row.key),
        filter: "all",
        page: 0,
      }).rows[0].key
    ).toBe("pickup:new");
  });
  it("can fill a formerly empty anchored history through Ver nuevas", () => {
    const current = rows(2);
    const old = anchoredCameraHistory({
      rows: current,
      anchorKeys: [],
      filter: "all",
      page: 0,
    });
    expect(old.rows).toEqual([]);
    expect(old.newCount).toBe(2);
    expect(
      anchoredCameraHistory({
        rows: current,
        anchorKeys: null,
        filter: "all",
        page: 0,
      }).rows
    ).toHaveLength(2);
  });
  it("paginates all available data at 10 or 20 without source aggregation", () => {
    const current = rows(35);
    expect(
      anchoredCameraHistory({
        rows: current,
        anchorKeys: null,
        filter: "all",
        page: 0,
      }).rows
    ).toHaveLength(10);
    expect(
      anchoredCameraHistory({
        rows: current,
        anchorKeys: null,
        filter: "all",
        page: 1,
        pageSize: 20,
      }).rows
    ).toHaveLength(15);
    expect(
      anchoredCameraHistory({
        rows: current,
        anchorKeys: null,
        filter: "all",
        page: 99,
      }).page
    ).toBe(3);
    expect(
      anchoredCameraHistory({
        rows: [],
        anchorKeys: [],
        filter: "all",
        page: 99,
      }).pageCount
    ).toBe(1);
  });
  it("retains all 5000 receiver events and can reach the last history page", () => {
    const events = Array.from({ length: 5000 }, (_, index) => ({
      id: `original-crossing-${index}`,
      at: "2026-12-16T19:01:00-07:00",
      size: index % 2 ? "pint" : "unknown",
    }));
    const view = build(null, pickups(events));
    expect(view.rows).toHaveLength(5000);
    expect(view.pickupTotal).toBe(5000);
    expect(view.pickupBreakdown.unknown).toBe(2500);
    const page = anchoredCameraHistory({
      rows: view.rows,
      anchorKeys: null,
      filter: "pickup",
      page: 499,
    });
    expect(page.rows).toHaveLength(10);
    expect(page.pageCount).toBe(500);
    expect(
      page.rows.every(row => row.id.startsWith("original-crossing-"))
    ).toBe(true);
  });
  it("updates evidence for anchored IDs without changing page membership", () => {
    const original = rows(15),
      updated = original.map(row => ({
        ...row,
        receivedAt: "2026-12-17T02:00:03Z",
      }));
    const page = anchoredCameraHistory({
      rows: updated,
      anchorKeys: original.map(row => row.key),
      filter: "all",
      page: 0,
    });
    expect(page.rows[0].receivedAt).toBe("2026-12-17T02:00:03Z");
    expect(page.newCount).toBe(0);
  });
  it("filters sources without merging equal IDs", () => {
    const current = build().rows;
    expect(
      filterCameraRows(current, "pickup").every(row => row.source === "pickup")
    ).toBe(true);
    expect(filterCameraRows(current, "visible")).toHaveLength(1);
    expect(filterCameraRows(current, "all")).toHaveLength(3);
  });
});


describe("visible cups on the overview", () => {
  it("shows the visible count and all sizes without requesting delivery observations", () => {
    state.visible.data = visible([scene("all", 5, ["chico", "mediano", "pint", "litro", "unknown"])]);
    const html = render();
    expect(total(html)).toBe("5");
    expect(html).toContain("Copas a la vista");
    for (const name of ["Chico", "Mediano", "Pint", "Litro", "Sin clasificar"]) {
      expect(html).toMatch(new RegExp(`>${name}</dt><dd[^>]*>1</dd>`));
    }
    expect(html).not.toContain("provisionales");
    expect(html).not.toContain("Actividad reciente");
    expect(state.pickupHook).not.toHaveBeenCalled();
    expect(state.visibleHook).toHaveBeenCalledWith({
      businessDate: scope.businessDate,
      deviceId: LOCAL_CAMERA_DEVICE_ID,
    }, { ...LIVE_CAMERA_QUERY_OPTIONS, enabled: true, select: selectConfirmedCameraData });
    expect(LIVE_CAMERA_QUERY_OPTIONS.refetchInterval).toBe(1000);
  });

  it("leaves layout identical during an unchanged refresh", () => {
    const before = render();
    state.visible.isFetching = true;
    expect(render()).toBe(before);
    expect(before).not.toMatch(/spinner|animate-spin/);
  });

  it("keeps a confirmed scene during a transient failure without showing error details", () => {
    state.visible.error = new Error("PRIVATE_DIAGNOSTIC");
    const html = render();
    expect(total(html)).toBe("3");
    expect(html).toContain("Último dato confirmado");
    expect(html).toContain(scene().observedAt);
    expect(html).not.toContain("PRIVATE_DIAGNOSTIC");
  });

  it("shows empty counts for absence or failure and preserves a confirmed zero", () => {
    state.visible.data = null;
    expect(total(render())).toBe("—");
    state.visible.error = new Error("PRIVATE_DIAGNOSTIC");
    expect(total(render())).toBe("—");
    state.visible.data = visible([scene("zero", 0, [])]);
    expect(total(render())).toBe("0");
  });

  it("rejects a report or latest scene outside the selected scope", () => {
    for (const patch of [
      { businessDate: "2026-12-15" },
      { deviceId: "other" },
      { storeId: 2 },
      { authority: "other" },
      { latest: scene("wrong-day", 77, [], "2026-12-15T15:00:00-07:00") },
    ]) {
      state.visible.data = { ...visible(), ...patch };
      expect(total(render())).toBe("—");
    }
    state.session.data = null;
    state.visible.data = visible();
    expect(total(render())).toBe("—");
    expect(state.visibleHook.mock.calls.at(-1)?.[1].enabled).toBe(false);
  });
});
