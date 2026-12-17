import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import ts from "typescript";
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
function total(html: string, name: "visible" | "pickup") {
  return html.match(
    new RegExp(`data-testid="compact-${name}-total"[^>]*>([^<]*)</p>`)
  )?.[1];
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

describe("SSR compact camera states and layout contract", () => {
  it("renders separate totals, original evidence, newest-first five slots and a mounted collapsed history", () => {
    const html = render();
    expect(total(html, "visible")).toBe("3");
    expect(total(html, "pickup")).toBe("2");
    expect(html).toContain("Copas visibles ahora");
    expect(html).toContain("Entregas provisionales · Beelink");
    expect(html.match(/data-testid="compact-recent-row"/g)).toHaveLength(5);
    expect(html.indexOf('data-camera-key="pickup:pickup-2"')).toBeLessThan(
      html.indexOf('data-camera-key="visible:scene-1"')
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toMatch(/hidden=""/);
    expect(html).toContain('data-testid="compact-history-scroll"');
    expect(html).toContain("height:360px");
    expect(html).toContain("provisional_local_pickups");
    expect(html).toContain("visible_snapshot_only");
    expect(html).toContain("No disponible en esta fuente");
    expect(html).toContain("original-line-sha");
    expect(html).toContain("2026-12-17T02:00:03.000Z");
  });
  it("uses the shared one-second polling policy, original query scope and session tenant guard", () => {
    render();
    const expected = {
      businessDate: scope.businessDate,
      deviceId: LOCAL_CAMERA_DEVICE_ID,
    };
    expect(state.visibleHook).toHaveBeenCalledWith(expected, {
      ...LIVE_CAMERA_QUERY_OPTIONS,
      enabled: true,
      select: selectConfirmedCameraData,
    });
    expect(state.pickupHook).toHaveBeenCalledWith(expected, {
      ...LIVE_CAMERA_QUERY_OPTIONS,
      enabled: true,
      select: selectConfirmedCameraData,
    });
    expect(LIVE_CAMERA_QUERY_OPTIONS.refetchInterval).toBe(1000);
  });
  it("keeps last data and its observation time during errors without showing private diagnostics", () => {
    state.visible.error = new Error(
      "SECRET_TOKEN https://private.example/signed?token=PRIVATE"
    );
    state.pickups.error = new Error("PRIVATE_DOCUMENT");
    const html = render();
    expect(total(html, "visible")).toBe("3");
    expect(total(html, "pickup")).toBe("2");
    expect(html).toContain("Retrasado");
    expect(html).toContain(scene().observedAt);
    expect(html).not.toContain("SECRET_TOKEN");
    expect(html).not.toContain("private.example");
    expect(html).not.toContain("PRIVATE_DOCUMENT");
  });
  it.each(["loading", "absent", "error"])(
    "keeps cards, status slots and five rows mounted for %s without fabricated zeros",
    condition => {
      state.visible = {
        data: condition === "loading" ? undefined : null,
        isLoading: condition === "loading",
        error: condition === "error" ? new Error("private") : null,
      };
      state.pickups = { ...state.visible } as Query<CompactPickupReport>;
      const html = render();
      expect(total(html, "visible")).toBe("—");
      expect(total(html, "pickup")).toBe("—");
      expect(html.match(/data-testid="compact-recent-row"/g)).toHaveLength(5);
      expect(html).toContain('data-testid="compact-visible-status"');
      expect(html).toContain('data-testid="compact-pickup-status"');
      expect(html).toContain("min-h-[320px]");
      expect(html).not.toMatch(/spinner|animate-spin|role="progressbar"/);
      if (condition === "error") expect(html).toContain("Retrasado");
      if (condition === "loading") expect(html).toContain("Consultando");
      if (condition === "absent")
        expect(html).toContain("Sin observación recibida");
    }
  );
  it("preserves an explicit scene zero and daily zero through fetching or errors", () => {
    state.visible = {
      data: visible([scene("zero", 0, [])]),
      isFetching: true,
      error: new Error("private"),
    };
    state.pickups = { data: pickups([]), isFetching: true };
    const html = render();
    expect(total(html, "visible")).toBe("0");
    expect(total(html, "pickup")).toBe("0");
    expect(html).toContain("Cero explícito");
    expect(html).toContain("Retrasado");
  });
  it("never renders cached data of another date, device or session store", () => {
    for (const patch of [
      { businessDate: "2026-12-15" },
      { deviceId: "wrong" },
      { storeId: 2 },
    ]) {
      state.visible.data = {
        ...visible([scene("PRIVATE_OTHER_SCENE", 77)]),
        ...patch,
      };
      state.pickups.data = {
        ...pickups([
          {
            id: "PRIVATE_OTHER_CROSSING",
            size: "litro",
            at: "2026-12-16T19:01:00-07:00",
          },
        ]),
        ...patch,
      };
      const html = render();
      expect(total(html, "visible")).toBe("—");
      expect(total(html, "pickup")).toBe("—");
      expect(html).not.toContain("PRIVATE_OTHER_SCENE");
      expect(html).not.toContain("PRIVATE_OTHER_CROSSING");
    }
  });
  it("disables camera requests and rejects all cached camera data without a session store", () => {
    state.session.data = null;
    const html = render();
    expect(total(html, "visible")).toBe("—");
    expect(state.visibleHook.mock.calls[0][1].enabled).toBe(false);
    expect(state.pickupHook.mock.calls[0][1].enabled).toBe(false);
    expect(html).not.toContain('data-camera-key="visible:scene-1"');
  });
  it("keeps known tenant cache on transient auth read errors and marks it delayed", () => {
    state.session.error = new Error("private-auth-failure");
    const html = render();
    expect(total(html, "visible")).toBe("3");
    expect(html).toContain("Retrasado");
  });
  it("does not serialize raw source lines, signed URLs or extra private report fields", () => {
    state.visible.data = visible([
      { ...scene(), sourceLine: "SECRET_SOURCE_LINE" } as CompactVisibleReading,
    ]);
    Object.assign(state.visible.data!, {
      apiKey: "SECRET_KEY",
      url: "https://private.example/signed",
    });
    const html = render();
    expect(html).not.toContain("SECRET_SOURCE_LINE");
    expect(html).not.toContain("SECRET_KEY");
    expect(html).not.toContain("private.example");
    expect(html).toContain("unknown");
  });
  it("reserves stable slots through fetching without adding spinners or full-history live announcements", () => {
    const before = render();
    state.visible.isFetching = true;
    state.pickups.isFetching = true;
    const after = render();
    for (const html of [before, after]) {
      expect(html.match(/data-testid="compact-recent-row"/g)).toHaveLength(5);
      expect(html).toContain("tabular-nums");
      expect(html).toContain("line-clamp-2");
      expect(html).toContain("h-5");
      expect(html).not.toContain('aria-live="polite"');
      expect(html).not.toMatch(/spinner|animate-spin/);
    }
    expect(total(after, "visible")).toBe(total(before, "visible"));
    expect(after).toBe(before);
    expect(after).not.toContain("Actualizando");
  });
});

describe("persistent AST polling and mounted-history contract", () => {
  it("uses the shared policy, source-prefixed keys and no conditional fetching/history remount", () => {
    const source = readFileSync(
      new URL("../components/CompactCameraPanel.tsx", import.meta.url),
      "utf8"
    );
    const ast = ts.createSourceFile(
      "CompactCameraPanel.tsx",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    const cameraCalls: ts.CallExpression[] = [],
      keys: string[] = [];
    let hasSharedPolicy = false,
      hasMountedHiddenHistory = false;
    const remountConditions: string[] = [];
    function visit(node: ts.Node) {
      if (
        ts.isSpreadAssignment(node) &&
        node.expression.getText(ast) === "LIVE_CAMERA_QUERY_OPTIONS"
      )
        hasSharedPolicy = true;
      if (
        ts.isCallExpression(node) &&
        /trpc\.dashboard\.(visibleCupReadings|beelinkPickups)\.useQuery/.test(
          node.expression.getText(ast)
        )
      )
        cameraCalls.push(node);
      if (ts.isJsxAttribute(node) && node.name.getText(ast) === "key")
        keys.push(node.initializer?.getText(ast) ?? "");
      if (
        ts.isJsxAttribute(node) &&
        node.name.getText(ast) === "hidden" &&
        node.initializer?.getText(ast) === "{!history.open}"
      )
        hasMountedHiddenHistory = true;
      if (
        ts.isConditionalExpression(node) &&
        /isFetching|isLoading|history\.open/.test(node.condition.getText(ast))
      ) {
        const branches = [node.whenTrue, node.whenFalse];
        if (
          branches.some(
            branch =>
              ts.isJsxElement(branch) ||
              ts.isJsxSelfClosingElement(branch) ||
              ts.isJsxFragment(branch)
          )
        )
          remountConditions.push(node.getText(ast));
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    expect(cameraCalls).toHaveLength(2);
    for (const call of cameraCalls) {
      expect(call.arguments[0].getText(ast)).toBe("input");
      const options = call.arguments[1];
      expect(ts.isObjectLiteralExpression(options)).toBe(true);
      expect(options.getText(ast)).toMatch(/\.\.\.options/);
      expect(options.getText(ast)).toMatch(/select:\s*selectConfirmedCameraData/);
    }
    expect(hasSharedPolicy).toBe(true);
    expect(hasMountedHiddenHistory).toBe(true);
    expect(keys).toContain("{row.key}");
    expect(
      keys.every(key => !/Fetching|Loading|UpdatedAt|Date\.now/.test(key))
    ).toBe(true);
    expect(remountConditions).toEqual([]);
    expect(source).not.toMatch(/\{\s*history\.open\s*&&/);
    expect(source).not.toContain("mutate");
    expect(source).not.toContain("setInterval");
    expect(source).toContain('data-testid="compact-history-scroll"');
  });
  it("status transitions never equate a failed or absent reading with zero", () => {
    expect(
      compactCameraStatus({
        hasData: true,
        hasError: true,
        isLoading: false,
        isFetching: false,
      })
    ).toContain("último dato conservado");
    expect(
      compactCameraStatus({
        hasData: false,
        hasError: true,
        isLoading: false,
        isFetching: false,
      })
    ).toContain("no verificada");
    expect(
      compactCameraStatus({
        hasData: false,
        hasError: false,
        isLoading: false,
        isFetching: false,
      })
    ).toBe("Sin observación recibida");
  });
});
