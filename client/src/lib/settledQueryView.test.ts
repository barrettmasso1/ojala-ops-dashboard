import { beforeAll, afterEach, describe, expect, it, vi } from "vitest";
import {
  initialSettledQueryView,
  resolveSettledQueryView,
} from "./settledQueryView";
import { LIVE_CAMERA_QUERY_OPTIONS } from "./dashboardLiveState";

const day = "2026-12-17";
const initial = () => initialSettledQueryView<number | null, Error>(day);
const pending = {
  data: undefined,
  error: null,
  isSuccess: false,
  isError: false,
  isFetching: true,
};
const success = (data: number | null) => ({
  data,
  error: null,
  isSuccess: true,
  isError: false,
  isFetching: false,
});
const failure = (error: Error, data?: number | null) => ({
  data,
  error,
  isSuccess: false,
  isError: true,
  isFetching: false,
});

describe("settled display state, not polling state", () => {
  it("keeps only the first load initial", () => {
    const start = initial();
    expect(resolveSettledQueryView(day, start, pending)).toBe(start);
  });
  it("retains a no-data error when the next request temporarily becomes pending", () => {
    const error = new Error("SYNTHETIC read failed");
    const settled = resolveSettledQueryView(day, initial(), failure(error));
    const retry = resolveSettledQueryView(day, settled, pending);
    expect(retry).toBe(settled);
    expect(retry.status).toBe("error");
    expect(retry.error).toBe(error);
    expect(retry.data).toBeUndefined();
  });
  it("retains a settled error even if error flags remain set while refetching", () => {
    const settled = resolveSettledQueryView(
      day,
      initial(),
      failure(new Error("SYNTHETIC"))
    );
    expect(
      resolveSettledQueryView(day, settled, {
        ...failure(new Error("transient")),
        isFetching: true,
      })
    ).toBe(settled);
  });
  it("mounts an existing cached zero during an in-flight error retry without hiding it", () => {
    const error = new Error("SYNTHETIC cached failure");
    const view = resolveSettledQueryView(day, initial(), {
      ...failure(error, 0),
      isFetching: true,
    });
    expect(view).toMatchObject({ status: "error", data: 0, error });
  });
  it("keeps successful data and object identity during unchanged refetch", () => {
    const settled = resolveSettledQueryView(day, initial(), success(8));
    expect(
      resolveSettledQueryView(day, settled, { ...success(8), isFetching: true })
    ).toBe(settled);
    expect(resolveSettledQueryView(day, settled, pending)).toBe(settled);
  });
  it("accepts new confirmed data without waiting for a reload", () => {
    const settled = resolveSettledQueryView(day, initial(), success(8));
    expect(resolveSettledQueryView(day, settled, success(10))).toMatchObject({
      status: "success",
      data: 10,
      error: null,
    });
  });
  it("retains cached data and error across retries, then clears error on recovery", () => {
    const first = resolveSettledQueryView(day, initial(), success(8));
    const stale = resolveSettledQueryView(
      day,
      first,
      failure(new Error("SYNTHETIC"))
    );
    expect(stale.data).toBe(8);
    expect(resolveSettledQueryView(day, stale, pending)).toBe(stale);
    expect(resolveSettledQueryView(day, stale, success(9))).toMatchObject({
      status: "success",
      data: 9,
      error: null,
    });
  });
  it("preserves explicit null as confirmed absence and explicit zero as data", () => {
    const absent = resolveSettledQueryView(day, initial(), success(null));
    expect(absent).toMatchObject({ status: "success", data: null });
    expect(resolveSettledQueryView(day, absent, pending)).toBe(absent);
    expect(resolveSettledQueryView(day, absent, success(0)).data).toBe(0);
  });
  it("discards all prior data and errors immediately on date or tenant scope change", () => {
    const settled = resolveSettledQueryView(
      day,
      initial(),
      failure(new Error("SYNTHETIC"), 8)
    );
    expect(resolveSettledQueryView("2026-12-18", settled, pending)).toEqual({
      scope: "2026-12-18",
      status: "initial",
      data: undefined,
      error: null,
    });
    expect(
      resolveSettledQueryView("other-store:" + day, settled, pending).data
    ).toBeUndefined();
  });
});

let QueryClient: (typeof import("@tanstack/react-query"))["QueryClient"];
let QueryObserver: (typeof import("@tanstack/react-query"))["QueryObserver"];
beforeAll(async () => {
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  });
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      visibilityState: "visible",
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      onLine: true,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  });
  ({ QueryClient, QueryObserver } = await import("@tanstack/react-query"));
});
afterEach(() => vi.useRealTimers());

it("real QueryObserver reproduces repeated no-data pending/error but the display never returns to initial", async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  client.mount();
  let calls = 0;
  const observer = new QueryObserver(client, {
    ...LIVE_CAMERA_QUERY_OPTIONS,
    queryKey: ["EXCLUSIVE_SYNTHETIC_shift_counts", day],
    queryFn: () => {
      calls++;
      return new Promise<number | null>((_, reject) =>
        setTimeout(() => reject(new Error("SYNTHETIC_500")), 300)
      );
    },
  });
  let display = initial();
  const samples: Array<{ raw: string; fetching: boolean; display: string }> =
    [];
  const unsubscribe = observer.subscribe(result => {
    display = resolveSettledQueryView(day, display, result);
    samples.push({
      raw: result.status,
      fetching: result.isFetching,
      display: display.status,
    });
  });
  try {
    await vi.advanceTimersByTimeAsync(300);
    expect(display.status).toBe("error");
    const afterFirstError = samples.length;
    await vi.advanceTimersByTimeAsync(6500);
    expect(calls).toBeGreaterThanOrEqual(5);
    const retries = samples.slice(afterFirstError);
    expect(
      retries.some(sample => sample.raw === "pending" && sample.fetching)
    ).toBe(true);
    expect(retries.every(sample => sample.display === "error")).toBe(true);
    expect(display.data).toBeUndefined();
  } finally {
    unsubscribe();
    client.unmount();
    client.clear();
  }
});
