import {
  visibleCupSize,
  visibleCupSizeBreakdown,
  visibleCupTotal,
  type VisibleCupSize,
} from "./visibleCupReadingsPresentation";

/** Public, display-only fields. Never copy storage documents or error bodies. */
export type CompactVisibleReading = {
  id: string;
  observedAt: string;
  receivedAt: string;
  visibleCups: number | null;
  labels: readonly string[];
  sourceLineSha256?: string;
};
export type CompactVisibleReport = {
  storeId: number;
  deviceId: string;
  businessDate: string;
  source: string;
  authority: string;
  records: readonly CompactVisibleReading[];
  latest: CompactVisibleReading | null;
  lastReadAt: string | null;
};
export type CompactPickupEvent = { id: string; at: string; size: string };
export type CompactPickupReport = {
  storeId: number;
  deviceId: string;
  businessDate: string;
  protocol: string;
  authority: string;
  observedAt: string;
  total: number | null;
  events: readonly CompactPickupEvent[];
};
export type CompactCameraScope = {
  businessDate: string;
  deviceId: string;
  storeId: number | null | undefined;
  timeZone: string;
};
export type CompactCameraSource = "visible" | "pickup";
export type CompactCameraFilter = "all" | CompactCameraSource;
export type CompactCameraRow = {
  key: string;
  source: CompactCameraSource;
  id: string;
  at: string;
  receivedAt: string | null;
  total: number | null;
  labels: readonly string[] | null;
  size: string | null;
  authority: string;
  sourceLineSha256: string | null;
  protocol: string | null;
};
export const COMPACT_CAMERA_PAGE_SIZE = 10;

export function compactCameraScopeKey(scope: CompactCameraScope): string {
  return JSON.stringify([
    scope.storeId ?? null,
    scope.deviceId,
    scope.businessDate,
    scope.timeZone,
  ]);
}

export function cameraReportMatchesScope(
  report:
    | { storeId: number; deviceId: string; businessDate: string }
    | null
    | undefined,
  scope: CompactCameraScope
): boolean {
  return Boolean(
    report &&
      Number.isSafeInteger(scope.storeId) &&
      (scope.storeId ?? 0) > 0 &&
      report.storeId === scope.storeId &&
      report.deviceId === scope.deviceId &&
      report.businessDate === scope.businessDate
  );
}

function observationDateChecker(
  scope: CompactCameraScope
): (at: string) => boolean {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: scope.timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    return (at: string) => {
      if (!Number.isFinite(Date.parse(at))) return false;
      const parts = formatter.formatToParts(new Date(at));
      const part = (type: string) =>
        parts.find(item => item.type === type)?.value;
      return (
        `${part("year")}-${part("month")}-${part("day")}` === scope.businessDate
      );
    };
  } catch {
    return () => false;
  }
}

export function cameraObservationMatchesDate(
  at: string,
  scope: CompactCameraScope
): boolean {
  return observationDateChecker(scope)(at);
}

/** Keep sub-millisecond ordering and normalize equivalent UTC offsets. */
function instantKey(at: string): { seconds: string; fraction: string } {
  const iso = new Date(at).toISOString();
  return {
    seconds: iso.slice(0, 19),
    fraction: (at.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/)?.[1] ?? "").replace(
      /0+$/,
      ""
    ),
  };
}
export function compareCameraTimes(left: string, right: string): number {
  const a = instantKey(left),
    b = instantKey(right);
  const seconds = a.seconds.localeCompare(b.seconds);
  const length = Math.max(a.fraction.length, b.fraction.length);
  return (
    seconds ||
    a.fraction.padEnd(length, "0").localeCompare(b.fraction.padEnd(length, "0"))
  );
}

/** Identity belongs to its source; equal IDs across sources must both survive. */
export function sortAndDeduplicateCameraRows(
  rows: readonly CompactCameraRow[]
): CompactCameraRow[] {
  const unique = new Map<string, CompactCameraRow>();
  for (const row of rows) {
    if (!Number.isFinite(Date.parse(row.at))) continue;
    if (!unique.has(row.key)) unique.set(row.key, row);
  }
  return Array.from(unique.values()).sort(
    (a, b) => compareCameraTimes(b.at, a.at) || a.key.localeCompare(b.key)
  );
}

function distinctById<T extends { id: string }>(rows: readonly T[]): T[] {
  const unique = new Map<string, T>();
  for (const row of rows) if (!unique.has(row.id)) unique.set(row.id, row);
  return Array.from(unique.values());
}

export function buildCompactCameraPresentation(input: {
  scope: CompactCameraScope;
  visible: CompactVisibleReport | null | undefined;
  pickups: CompactPickupReport | null | undefined;
}) {
  const { scope } = input;
  const matchesDate = observationDateChecker(scope);
  // A malformed scope/authority is not absence or a zero. The server remains
  // authoritative for tenant authentication and evidence integrity.
  const visible =
    cameraReportMatchesScope(input.visible, scope) &&
    input.visible?.authority === "visible_snapshot_only" &&
    input.visible.records.every(item => matchesDate(item.observedAt)) &&
    (!input.visible.latest || matchesDate(input.visible.latest.observedAt))
      ? input.visible
      : null;
  const pickups =
    cameraReportMatchesScope(input.pickups, scope) &&
    input.pickups?.authority === "provisional_local_pickups" &&
    matchesDate(input.pickups.observedAt) &&
    input.pickups.events.every(item => matchesDate(item.at))
      ? input.pickups
      : null;

  const scenes = distinctById(
    visible
      ? [...visible.records, ...(visible.latest ? [visible.latest] : [])]
      : []
  );
  const latest =
    [...scenes].sort(
      (a, b) =>
        compareCameraTimes(b.observedAt, a.observedAt) ||
        a.id.localeCompare(b.id)
    )[0] ?? null;
  const events = distinctById(pickups?.events ?? []);
  const pickupBreakdown: Record<VisibleCupSize, number | null> = {
    chico: null,
    mediano: null,
    pint: null,
    litro: null,
    unknown: null,
  };
  if (pickups) {
    for (const size of Object.keys(pickupBreakdown) as VisibleCupSize[])
      pickupBreakdown[size] = 0;
    for (const event of events) {
      const size = visibleCupSize(event.size);
      pickupBreakdown[size] = (pickupBreakdown[size] ?? 0) + 1;
    }
  }
  const rows: CompactCameraRow[] = [
    ...scenes.map(scene => ({
      key: `visible:${scene.id}`,
      source: "visible" as const,
      id: scene.id,
      at: scene.observedAt,
      receivedAt: scene.receivedAt,
      total: visibleCupTotal(scene.visibleCups),
      labels: [...scene.labels],
      size: null,
      authority: visible!.authority,
      sourceLineSha256: scene.sourceLineSha256 ?? null,
      protocol: null,
    })),
    ...events.map(event => ({
      key: `pickup:${event.id}`,
      source: "pickup" as const,
      id: event.id,
      at: event.at,
      receivedAt: null,
      total: null,
      labels: null,
      size: event.size,
      authority: pickups!.authority,
      sourceLineSha256: null,
      protocol: pickups!.protocol,
    })),
  ];
  return {
    visible,
    pickups,
    latest,
    visibleTotal: visibleCupTotal(latest?.visibleCups),
    visibleBreakdown: latest ? visibleCupSizeBreakdown(latest) : null,
    // Use the report's daily count. Never add scenes or fabricate an event total.
    pickupTotal: visibleCupTotal(pickups?.total),
    pickupBreakdown,
    rows: sortAndDeduplicateCameraRows(rows),
    visibleRejected: Boolean(input.visible && !visible),
    pickupsRejected: Boolean(input.pickups && !pickups),
  };
}

export function filterCameraRows(
  rows: readonly CompactCameraRow[],
  filter: CompactCameraFilter
) {
  return filter === "all"
    ? [...rows]
    : rows.filter(row => row.source === filter);
}

/** Snapshot IDs anchor every page. Polling updates fields, not page membership,
 * DOM keys or ordering; newly arrived IDs are exposed through “Ver nuevas”. */
export function anchoredCameraHistory(input: {
  rows: readonly CompactCameraRow[];
  anchorKeys: readonly string[] | null;
  filter: CompactCameraFilter;
  page: number;
  pageSize?: number;
}) {
  const filtered = filterCameraRows(input.rows, input.filter);
  const byKey = new Map(filtered.map(row => [row.key, row]));
  const keys = input.anchorKeys ?? filtered.map(row => row.key);
  const known = new Set(keys);
  const retained = keys.filter(key => byKey.has(key));
  const pageSize = input.pageSize === 20 ? 20 : COMPACT_CAMERA_PAGE_SIZE;
  const pageCount = Math.max(1, Math.ceil(retained.length / pageSize));
  const page = Math.min(
    Math.max(0, Math.trunc(input.page) || 0),
    pageCount - 1
  );
  const pageKeys = retained.slice(page * pageSize, (page + 1) * pageSize);
  return {
    rows: pageKeys.map(key => byKey.get(key)!),
    anchorId: pageKeys[0] ?? null,
    page,
    pageCount,
    total: retained.length,
    newCount: filtered.filter(row => !known.has(row.key)).length,
  };
}

export function compactCameraStatus(input: {
  hasData: boolean;
  hasError: boolean;
  isLoading: boolean;
  isFetching: boolean;
  rejected?: boolean;
}): string {
  if (input.hasError || input.rejected)
    return input.hasData
      ? "Retrasado · último dato conservado"
      : "Retrasado · lectura no verificada";
  if (!input.hasData)
    return input.isLoading || input.isFetching
      ? "Consultando…"
      : "Sin observación recibida";
  return input.isFetching ? "Actualizando…" : "Último dato recibido";
}
