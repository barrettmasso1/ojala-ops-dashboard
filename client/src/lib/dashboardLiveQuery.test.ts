import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { LIVE_CAMERA_QUERY_OPTIONS, LIVE_CAMERA_REFRESH_MS } from "./dashboardLiveState";

type ReactQueryModule = typeof import("@tanstack/react-query");
let QueryClient: ReactQueryModule["QueryClient"];
let QueryObserver: ReactQueryModule["QueryObserver"];
let onlineManager: ReactQueryModule["onlineManager"];

beforeAll(async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: { addEventListener: () => undefined, removeEventListener: () => undefined } });
  Object.defineProperty(globalThis, "document", { configurable: true, value: { visibilityState: "visible", addEventListener: () => undefined, removeEventListener: () => undefined } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true, addEventListener: () => undefined, removeEventListener: () => undefined } });
  const module = await import("@tanstack/react-query");
  QueryClient = module.QueryClient;
  QueryObserver = module.QueryObserver;
  onlineManager = module.onlineManager;
});

async function flush() { await Promise.resolve(); await Promise.resolve(); }

afterEach(() => { onlineManager.setOnline(true); vi.useRealTimers(); });

const cupConsumers = [
  ["LocalCupLedgerPanel", "localCupLedger"],
  ["GlassObservations", "glassObservations"],
  ["VisibleCupReadingsPanel", "visibleCupReadings"],
  ["BeelinkPickupPanel", "beelinkPickups"],
  ["ShiftCupCountsPanel", "shiftCupCounts"],
  ["CameraSizeBreakdown", "cameraSizeBreakdown"],
  ["ManualCameraComparisonPanel", "manualCameraComparison"],
  ["ComparisonSourcesPanel", "comparisonSources"],
  ["ComparisonSourcesPanel", "localCupLedger"],
  ["ManagerDashboard", "daily"],
  ["ManagerDashboard", "submissionHistory"],
  ["ManagerDashboard", "handoffVisualEvents"],
  ["ManagerDashboard", "handoffVisualEvidenceOverview"],
  ["ManagerDashboard", "directionalHandoffs"],
  ["ManagerDashboard", "counterPickups"],
] as const;

function consumerOptions(component: string, endpoint: string) {
  const folder = component === "ManagerDashboard" ? "pages" : "components";
  const source = readFileSync(new URL(`../${folder}/${component}.tsx`, import.meta.url), "utf8");
  const tree = ts.createSourceFile(component + ".tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const options: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === `trpc.dashboard.${endpoint}.useQuery`) {
      options.push(node.arguments[1]?.getText(tree) ?? "");
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return options;
}

describe("live dashboard QueryObserver behavior", () => {
  it("uses private no-store caching for tRPC without changing static asset caching", () => {
    const clientSource = readFileSync(new URL("../main.tsx", import.meta.url), "utf8");
    const serverSource = readFileSync(new URL("../../../server/_core/index.ts", import.meta.url), "utf8");
    expect(clientSource).toContain('cache: "no-store"');
    expect(serverSource).toContain('Cache-Control", "private, no-store, no-cache, must-revalidate"');
  });

  it.each(cupConsumers)("%s/%s uses the shared policy and automatically receives new data at one second", async (component, endpoint) => {
    const options = consumerOptions(component, endpoint);
    expect(options).toHaveLength(1);
    expect(options[0]).toContain("LIVE_CAMERA_QUERY_OPTIONS");
    vi.useFakeTimers();
    let calls = 0;
    const client = new QueryClient();
    client.mount();
    const observer = new QueryObserver(client, {
      ...LIVE_CAMERA_QUERY_OPTIONS,
      queryKey: [endpoint, "2026-12-15"],
      queryFn: async () => ({ businessDate: "2026-12-15", sequence: ++calls }),
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch(); await flush();
    expect(observer.getCurrentResult().data?.sequence).toBe(1);
    await vi.advanceTimersByTimeAsync(999); await flush();
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1); await flush();
    expect(calls).toBe(2);
    expect(observer.getCurrentResult().data).toEqual({ businessDate: "2026-12-15", sequence: 2 });
    unsubscribe(); client.unmount(); client.clear();
  });

  it("keeps daily polling in inventory and history, and polls saved history only while its route is visible", () => {
    const daily = consumerOptions("ManagerDashboard", "daily")[0];
    expect(daily).toContain("isAdmin && (isOverviewRoute || isInventoryWorkspaceRoute || isHistoryRoute)");
    const history = consumerOptions("ManagerDashboard", "submissionHistory")[0];
    expect(history).toContain("isAdmin && isHistoryRoute ? LIVE_CAMERA_REFRESH_MS : false");
    expect(history).toContain("enabled: isAdmin");
  });

  it("keeps same-day data visible as stale on error and refetches after reconnect", async () => {
    vi.useFakeTimers();
    let calls = 0, fail = false;
    const client = new QueryClient(); client.mount();
    const observer = new QueryObserver(client, {
      ...LIVE_CAMERA_QUERY_OPTIONS,
      queryKey: ["native-live", "2026-12-15"],
      queryFn: async () => { calls += 1; if (fail) throw new Error("offline"); return { businessDate: "2026-12-15", sequence: calls }; },
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await observer.refetch(); await flush(); fail = true;
    await vi.advanceTimersByTimeAsync(LIVE_CAMERA_REFRESH_MS); await flush();
    expect(observer.getCurrentResult().data).toEqual({ businessDate: "2026-12-15", sequence: 1 });
    expect(observer.getCurrentResult().status).toBe("error");
    expect(observer.getCurrentResult().dataUpdatedAt).toBeGreaterThan(0);
    fail = false; onlineManager.setOnline(false); onlineManager.setOnline(true);
    await vi.advanceTimersByTimeAsync(0); await flush();
    expect(calls).toBeGreaterThanOrEqual(3);
    unsubscribe(); client.unmount(); client.clear();
  });

  it("does not start overlapping reads when a request takes longer than the polling interval", async () => {
    vi.useFakeTimers();
    let calls = 0;
    let resolveRead!: (value: number) => void;
    const client = new QueryClient(); client.mount();
    const observer = new QueryObserver(client, {
      ...LIVE_CAMERA_QUERY_OPTIONS,
      queryKey: ["slow-visible-read", "2026-12-15"],
      queryFn: () => { calls++; return new Promise<number>(resolve => { resolveRead = resolve; }); },
    });
    const unsubscribe = observer.subscribe(() => undefined);
    await flush(); await vi.advanceTimersByTimeAsync(4000); await flush();
    expect(calls).toBe(1);
    resolveRead(10); await flush(); await vi.advanceTimersByTimeAsync(0);
    expect(observer.getCurrentResult().data).toBe(10);
    unsubscribe(); client.unmount(); client.clear();
  });

  it("does not let a late response from the prior business date replace the new query key", async () => {
    let resolveOld!: (value: { businessDate: string; sequence: number }) => void;
    let resolveNew!: (value: { businessDate: string; sequence: number }) => void;
    const oldResponse = new Promise<{ businessDate: string; sequence: number }>(resolve => { resolveOld = resolve; });
    const newResponse = new Promise<{ businessDate: string; sequence: number }>(resolve => { resolveNew = resolve; });
    const client = new QueryClient(); client.mount();
    const observer = new QueryObserver(client, { ...LIVE_CAMERA_QUERY_OPTIONS, queryKey: ["native-live", "2026-12-14"], queryFn: () => oldResponse });
    const unsubscribe = observer.subscribe(() => undefined);
    void observer.refetch();
    observer.setOptions({ ...LIVE_CAMERA_QUERY_OPTIONS, queryKey: ["native-live", "2026-12-15"], queryFn: () => newResponse });
    resolveOld({ businessDate: "2026-12-14", sequence: 1 }); await flush();
    expect(observer.getCurrentResult().data).toBeUndefined();
    resolveNew({ businessDate: "2026-12-15", sequence: 2 }); await flush();
    expect(observer.getCurrentResult().data).toEqual({ businessDate: "2026-12-15", sequence: 2 });
    unsubscribe(); client.unmount(); client.clear();
  });
});
