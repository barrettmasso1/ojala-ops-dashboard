import { useRef } from "react";
import { useSettledQueryView, type QueryViewInput } from "./settledQueryView";

type Unavailable = { availability: "unavailable" };
export type CameraQueryScope = { storeId?: number | null; deviceId: string; businessDate: string };

/** Selection errors affect this observer only, not the global query cache.
 * Null remains confirmed absence; unavailable has no numeric authority. */
export function selectConfirmedCameraData<T>(value: T): Exclude<T, Unavailable> {
  if (value && typeof value === "object" && "availability" in value && value.availability === "unavailable") {
    throw new Error("Lectura de cámara no verificable; se conserva el último dato confirmado.");
  }
  return value as Exclude<T, Unavailable>;
}

export function isCameraAuthorizationError(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { data?: { code?: unknown }; code?: unknown };
  const code = candidate.data?.code ?? candidate.code;
  return code === "FORBIDDEN" || code === "UNAUTHORIZED";
}

/** QueryObserver can retain selectError over a later transport auth failure. */
export function cameraAuthorizationFailure<E>(query: { error: E | null; failureReason?: E | null }): E | null {
  if (isCameraAuthorizationError(query.failureReason)) return query.failureReason ?? null;
  return isCameraAuthorizationError(query.error) ? query.error : null;
}

/** QueryObserver's last selected result can also survive a query-key change.
 * Filter the result against the current scope before the settled display cache. */
export function scopeCameraQueryInput<T, E>(query: QueryViewInput<T, E>, scope?: CameraQueryScope): QueryViewInput<T, E | Error> {
  if (scope && query.data && typeof query.data === "object") {
    const data = query.data as { storeId?: unknown; deviceId?: unknown; businessDate?: unknown };
    if (data.deviceId !== scope.deviceId || data.businessDate !== scope.businessDate ||
        (Object.hasOwn(scope, "storeId") && (scope.storeId == null || data.storeId !== scope.storeId))) {
      return { data: undefined, error: query.error ?? new Error("Lectura fuera de la tienda, dispositivo o fecha seleccionados."),
        isSuccess: false, isError: true, isFetching: false };
    }
  }
  return query;
}

/** Access denial clears private visible results and stays held during retries
 * until an authorized successful result or scope change. Cache errors stay real. */
export function useConfirmedCameraQueryView<T, E>(scope: string,
  query: QueryViewInput<T, E> & { failureReason?: E | null }, expected?: CameraQueryScope) {
  const denied = useRef<{ scope: string; error: E | null }>({ scope, error: null });
  if (denied.current.scope !== scope) denied.current = { scope, error: null };
  const authorization = cameraAuthorizationFailure(query);
  if (authorization) denied.current.error = authorization;
  else if (query.isSuccess) denied.current.error = null;
  const error = denied.current.error;
  return useSettledQueryView(error ? `${scope}:access-denied` : scope, error
    ? { data: undefined, error, isError: true, isSuccess: false, isFetching: false }
    : scopeCameraQueryInput(query, expected));
}
