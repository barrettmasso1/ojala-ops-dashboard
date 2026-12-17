import { describe, expect, it } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { cameraAuthorizationFailure, scopeCameraQueryInput, selectConfirmedCameraData } from "./cameraQueryData";
import { initialSettledQueryView, resolveSettledQueryView } from "./settledQueryView";

type Confirmed = { storeId: number; deviceId: string; businessDate: string; total: number; observedAt: string };
type Value = Confirmed | null | { availability: "unavailable"; storeId: number; businessDate: string };
const record: Confirmed = { storeId: 1, deviceId: "isolated-device", businessDate: "2026-12-16", total: 2, observedAt: "2026-12-16T19:00:02-07:00" };
const unavailable: Value = { availability: "unavailable", storeId: 1, businessDate: record.businessDate };

function fixture() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const errors: unknown[] = [];
  client.getQueryCache().subscribe(event => { if (event.type === "updated" && event.action.type === "error") errors.push(event.action.error); });
  let data: Value = record;
  const options = (key = "store1:day16") => ({ queryKey: ["camera", key], queryFn: async () => data, select: selectConfirmedCameraData<Value>, retry: false as const });
  const observer = new QueryObserver(client, options());
  const unsubscribe = observer.subscribe(() => {});
  return { client, observer, errors, options, set(value: Value) { data = value; }, close() { unsubscribe(); client.clear(); } };
}

describe("confirmed camera data with a real QueryObserver", () => {
  it("keeps confirmed data on an HTTP-success unavailable DTO without any global cache error", async () => {
    const f = fixture();
    try {
      const first = await f.observer.refetch(); expect(first.data).toEqual(record); expect(first.isSuccess).toBe(true);
      f.set(unavailable);
      const second = await f.observer.refetch();
      expect(second.isError).toBe(true); expect(second.data).toEqual(record);
      expect(second.error?.message).toContain("último dato confirmado");
      expect(f.client.getQueryState(["camera", "store1:day16"])?.status).toBe("success");
      expect(f.errors).toEqual([]);
      f.set({ ...record, total: 3 });
      const recovered = await f.observer.refetch(); expect(recovered.isSuccess).toBe(true); expect(recovered.error).toBeNull(); expect(recovered.data?.total).toBe(3);
    } finally { f.close(); }
  });
  it("initial unavailable has no numeric result; confirmed null remains absent and zero remains explicit", async () => {
    const f = fixture();
    try {
      f.set(unavailable); f.observer.setOptions(f.options("initial-unavailable"));
      const error = await f.observer.refetch(); expect(error.isError).toBe(true); expect(error.data).toBeUndefined();
      f.set(null); const absent = await f.observer.refetch(); expect(absent.isSuccess).toBe(true); expect(absent.data).toBeNull();
      f.set({ ...record, total: 0 }); const zero = await f.observer.refetch(); expect(zero.isSuccess).toBe(true); expect(zero.data?.total).toBe(0);
      expect(f.errors).toEqual([]);
    } finally { f.close(); }
  });
  it("scope changes discard old store/day data even when the new scope is unreadable", async () => {
    const f = fixture();
    try {
      const first = await f.observer.refetch();
      const previous = resolveSettledQueryView("store1:day16", initialSettledQueryView<Confirmed | null, Error>("store1:day16"), first);
      f.set({ availability: "unavailable", storeId: 2, businessDate: "2026-12-17" });
      f.observer.setOptions(f.options("store2:day17")); const second = await f.observer.refetch();
      const filtered = scopeCameraQueryInput(second, { storeId: 2, deviceId: record.deviceId, businessDate: "2026-12-17" });
      const next = resolveSettledQueryView("store2:day17", previous, filtered);
      expect(next.data).toBeUndefined(); expect(next.status).toBe("error"); expect(f.errors).toEqual([]);
    } finally { f.close(); }
  });
  it("does not let a retained select error hide a later real FORBIDDEN failure", async () => {
    const f = fixture();
    try {
      await f.observer.refetch(); f.set(unavailable); await f.observer.refetch();
      const denied = Object.assign(new Error("Access revoked"), { data: { code: "FORBIDDEN" } });
      f.observer.setOptions({ ...f.options(), queryFn: async (): Promise<Value> => { throw denied; } });
      const result = await f.observer.refetch();
      expect(result.error?.message).toContain("último dato confirmado");
      expect(result.failureReason).toBe(denied);
      expect(cameraAuthorizationFailure(result)).toBe(denied);
      expect(f.errors).toContain(denied);
    } finally { f.close(); }
  });
  it("filters retained private data when session store is unavailable", () => {
    const value = scopeCameraQueryInput({ data: record, error: null, isSuccess: true, isError: false, isFetching: false },
      { storeId: undefined, deviceId: record.deviceId, businessDate: record.businessDate });
    expect(value.data).toBeUndefined(); expect(value.isError).toBe(true);
  });
  it("does not suppress actual authorization/network query errors", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const errors: string[] = [];
    client.getQueryCache().subscribe(event => { if (event.type === "updated" && event.action.type === "error") errors.push(String(event.action.error)); });
    const observer = new QueryObserver(client, { queryKey: ["auth-denied"], queryFn: async (): Promise<Value> => { throw new Error("FORBIDDEN"); }, select: selectConfirmedCameraData<Value>, retry: false });
    const unsubscribe = observer.subscribe(() => {});
    try { const result = await observer.refetch(); expect(result.isError).toBe(true); expect(result.data).toBeUndefined(); expect(errors.some(error => error.includes("FORBIDDEN"))).toBe(true); }
    finally { unsubscribe(); client.clear(); }
  });
});
