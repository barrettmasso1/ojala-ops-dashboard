import {
  createBarrettDemo,
  demoScopeKey,
  parseBarrettDemo,
  serializeBarrettDemo,
  type BarrettDemoState,
  type DemoScope,
  isDemoBusinessDate,
} from "@shared/barrettDemo";

export type DemoStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
export type DemoStorageStatus = "ready" | "invalid" | "unavailable";

export function readDemoStorage(
  storage: DemoStorage | null,
  scope: DemoScope
): {
  state: BarrettDemoState;
  status: DemoStorageStatus;
} {
  const state = createBarrettDemo(scope);
  if (!storage) return { state, status: "unavailable" };
  try {
    const raw = storage.getItem(demoScopeKey(scope));
    if (raw === null) return { state, status: "ready" };
    const saved = parseBarrettDemo(raw, scope);
    return saved
      ? { state: saved, status: "ready" }
      : { state, status: "invalid" };
  } catch {
    return { state, status: "unavailable" };
  }
}

export function writeDemoStorage(
  storage: DemoStorage | null,
  state: BarrettDemoState
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(demoScopeKey(state.scope), serializeBarrettDemo(state));
    return true;
  } catch {
    return false;
  }
}

/** Remove exactly the current scope; never clear browser storage or another day/store. */
export function resetDemoStorage(
  storage: DemoStorage | null,
  scope: DemoScope
) {
  let persisted = false;
  try {
    if (storage) {
      storage.removeItem(demoScopeKey(scope));
      persisted = true;
    }
  } catch {
    /* The in-memory reset still works when storage is blocked. */
  }
  return { state: createBarrettDemo(scope), persisted };
}

export function getDemoBrowserStorage(): DemoStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function demoBarrettHref(businessDate: string) {
  return `/dashboard/demo-barrett?date=${encodeURIComponent(businessDate)}`;
}

/** Missing date may use store-today. Invalid/ambiguous dates never silently change. */
export function resolveDemoDate(search: string, today: string) {
  const values = new URLSearchParams(search.replace(/^\?/, "")).getAll("date");
  if (values.length === 0) return { date: today, error: null };
  if (values.length !== 1 || !isDemoBusinessDate(values[0])) {
    return {
      date: null,
      error:
        "Fecha inválida. Usa una fecha real con formato AAAA-MM-DD; no se cambió la fecha ni se consultaron fotos.",
    };
  }
  return { date: values[0], error: null };
}

export function formatDemoTimestamp(
  value: Date | string | number | null | undefined,
  timeZone: string
) {
  if (value == null) return "No disponible";
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "No disponible";
  return new Intl.DateTimeFormat("es-MX", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(date);
}
