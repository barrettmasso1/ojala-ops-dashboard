import React, { useId, useRef, useState } from "react";
import { trpc } from "@/lib/trpc";
import { LIVE_CAMERA_QUERY_OPTIONS } from "@/lib/dashboardLiveState";
import { LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
import { selectConfirmedCameraData, useConfirmedCameraQueryView } from "@/lib/cameraQueryData";
import {
  VISIBLE_CUP_SIZES,
  formatVisibleCupTimestamp,
  visibleCupSizeBreakdown,
  visibleCupSizeLabel,
  type VisibleCupSize,
} from "@/lib/visibleCupReadingsPresentation";
import {
  anchoredCameraHistory,
  buildCompactCameraPresentation,
  compactCameraScopeKey,
  compactCameraStatus,
  filterCameraRows,
  type CompactCameraFilter,
  type CompactCameraRow,
} from "@/lib/compactCameraPresentation";

type HistoryState = {
  scopeKey: string;
  open: boolean;
  filter: CompactCameraFilter;
  page: number;
  anchorKeys: string[] | null;
};
const initialHistory = (scopeKey: string): HistoryState => ({
  scopeKey,
  open: false,
  filter: "all",
  page: 0,
  anchorKeys: null,
});
const buttonClass =
  "rounded-lg border border-[#d8e2da] px-3 py-2 text-xs text-[#24332f] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#52665f] disabled:opacity-50";
const count = (value: number | null | undefined) =>
  value == null ? "No informado" : String(value);
const sourceLabel = (row: CompactCameraRow) =>
  row.source === "visible" ? "Escena visible" : "Cruce provisional";

function SizeBreakdown({
  values,
  label,
}: {
  values: Record<VisibleCupSize, number | null> | null;
  label: string;
}) {
  return (
    <dl
      aria-label={label}
      className="mt-3 grid grid-cols-5 gap-2 text-xs tabular-nums"
    >
      {VISIBLE_CUP_SIZES.map(size => (
        <div key={size.key} className="min-w-0">
          <dt
            className="line-clamp-2 h-8 leading-4 text-[#52665f]"
            title={size.label}
          >
            {size.label}
          </dt>
          <dd className="mt-1 h-5 font-medium text-[#24332f]">
            {values?.[size.key] == null ? "—" : values[size.key]}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function CameraCard({
  title,
  origin,
  total,
  at,
  timeZone,
  values,
  status,
  note,
  label,
}: {
  title: string;
  origin: string;
  total: number | null;
  at: string | null | undefined;
  timeZone: string;
  values: Record<VisibleCupSize, number | null> | null;
  status: string;
  note: string;
  label: string;
}) {
  return (
    <article
      aria-label={title}
      className="min-w-0 rounded-2xl border border-[#d8e2da] bg-white p-4"
    >
      <h3 className="line-clamp-2 min-h-7 font-serif text-xl text-[#24332f]">
        {title}
      </h3>
      <p
        className="mt-1 line-clamp-1 h-4 text-xs text-[#52665f]"
        title={origin}
      >
        {origin}
      </p>
      <p
        data-testid={
          label === "Total de la última escena"
            ? "compact-visible-total"
            : "compact-pickup-total"
        }
        aria-label={label}
        className="mt-2 h-11 font-serif text-4xl tabular-nums text-[#24332f]"
      >
        {total == null ? "—" : total}
      </p>
      <p className="mt-1 line-clamp-2 h-10 text-xs leading-5 text-[#52665f]">
        Última observación:{" "}
        <time dateTime={at ?? undefined}>
          {formatVisibleCupTimestamp(at, timeZone)}
        </time>
      </p>
      <SizeBreakdown values={values} label={`Desglose · ${title}`} />
      <p
        data-testid={
          label === "Total de la última escena"
            ? "compact-visible-status"
            : "compact-pickup-status"
        }
        role="status"
        aria-live="off"
        className="mt-2 line-clamp-1 h-5 text-xs leading-5 text-[#805e2f]"
        title={status}
      >
        {status}
      </p>
      <p
        className="mt-1 line-clamp-2 h-8 text-xs leading-4 text-[#66706a]"
        title={note}
      >
        {note}
      </p>
    </article>
  );
}

function recentDetail(row: CompactCameraRow) {
  if (row.source === "pickup")
    return `${visibleCupSizeLabel(row.size ?? "")} · tamaño original: ${row.size ?? "No informado"}`;
  const breakdown = visibleCupSizeBreakdown({
    visibleCups: row.total,
    labels: row.labels ?? [],
  });
  return `${count(row.total)} visibles · ${VISIBLE_CUP_SIZES.map(size => `${size.label} ${count(breakdown[size.key])}`).join(" · ")}`;
}

/** Separate read-only sources. A scene is not a delivery and never a daily sum. */
export function CompactCameraPanel({
  businessDate,
  timeZone,
}: {
  businessDate: string;
  timeZone: string;
}) {
  // Reuse the auth cache without the useAuth hook's localStorage side effect.
  // Response storeId is checked before displaying even cached camera reports.
  const session = trpc.auth.me.useQuery(undefined, {
    retry: false,
    refetchOnWindowFocus: true,
  });
  const storeId = session.data?.storeId;
  const input = { businessDate, deviceId: LOCAL_CAMERA_DEVICE_ID };
  const options = { ...LIVE_CAMERA_QUERY_OPTIONS, enabled: storeId != null };
  const visibleQuery = trpc.dashboard.visibleCupReadings.useQuery(
    input,
    { ...options, select: selectConfirmedCameraData }
  );
  const pickupQuery = trpc.dashboard.beelinkPickups.useQuery(input, { ...options, select: selectConfirmedCameraData });
  const scope = { ...input, timeZone, storeId };
  const scopeKey = compactCameraScopeKey(scope);
  const visibleRead = useConfirmedCameraQueryView(scopeKey, visibleQuery, scope);
  const pickupRead = useConfirmedCameraQueryView(scopeKey, pickupQuery, scope);
  const view = buildCompactCameraPresentation({
    scope,
    visible: visibleRead.data,
    pickups: pickupRead.data,
  });
  const [savedHistory, setSavedHistory] = useState<HistoryState>(() =>
    initialHistory(scopeKey)
  );
  // Scope changes hide the old page immediately, not one effect/render later.
  const history =
    savedHistory.scopeKey === scopeKey
      ? savedHistory
      : initialHistory(scopeKey);
  const historyPage = anchoredCameraHistory({
    rows: view.rows,
    filter: history.filter,
    page: history.page,
    anchorKeys: history.anchorKeys,
  });
  const historyId = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const updateHistory = (change: Partial<HistoryState>) =>
    setSavedHistory(current => ({
      ...(current.scopeKey === scopeKey ? current : initialHistory(scopeKey)),
      ...change,
    }));
  const recent = view.rows.slice(0, 5);
  const visibleStatus = compactCameraStatus({
    hasData: Boolean(view.latest),
    hasError: Boolean(visibleRead.error || session.error),
    isLoading: visibleRead.status === "initial" || session.isLoading,
    isFetching: visibleQuery.isFetching,
    rejected: view.visibleRejected,
  });
  const pickupStatus = compactCameraStatus({
    hasData: Boolean(view.pickups),
    hasError: Boolean(pickupRead.error || session.error),
    isLoading: pickupRead.status === "initial" || session.isLoading,
    isFetching: pickupQuery.isFetching,
    rejected: view.pickupsRejected,
  });
  function toggleHistory() {
    if (!history.open && history.anchorKeys === null) {
      updateHistory({
        open: true,
        anchorKeys: filterCameraRows(view.rows, history.filter).map(
          row => row.key
        ),
      });
    } else updateHistory({ open: !history.open });
  }
  function changePage(page: number) {
    updateHistory({ page });
    // Only a deliberate page/filter change moves the scroll position, never a poll.
    if (scroller.current) scroller.current.scrollTop = 0;
  }
  function changeFilter(filter: CompactCameraFilter) {
    updateHistory({
      filter,
      page: 0,
      anchorKeys: filterCameraRows(view.rows, filter).map(row => row.key),
    });
    if (scroller.current) scroller.current.scrollTop = 0;
  }
  function showNew() {
    updateHistory({
      page: 0,
      anchorKeys: filterCameraRows(view.rows, history.filter).map(
        row => row.key
      ),
    });
    if (scroller.current) scroller.current.scrollTop = 0;
  }

  return (
    <section
      aria-label="Resumen compacto de cámara"
      className="mt-5 text-[#24332f]"
    >
      <div className="grid gap-3 md:grid-cols-2">
        <CameraCard
          title="Copas visibles ahora"
          origin="Escena visible · Beelink"
          label="Total de la última escena"
          total={view.visibleTotal}
          at={view.latest?.observedAt}
          timeZone={timeZone}
          values={view.visibleBreakdown}
          status={visibleStatus}
          note={
            view.visibleTotal === 0
              ? "Cero explícito en la última escena. No es una entrega."
              : "Solo la última escena; no suma escenas ni entregas."
          }
        />
        <CameraCard
          title="Entregas provisionales de hoy"
          origin="Entregas provisionales · Beelink"
          label="Total de entregas provisionales de la fecha"
          total={view.pickupTotal}
          at={view.pickups?.observedAt}
          timeZone={timeZone}
          values={view.pickups ? view.pickupBreakdown : null}
          status={pickupStatus}
          note={
            view.pickupTotal === 0
              ? "Cero explícito del registro provisional de la fecha."
              : "Cruces provisionales de la fecha seleccionada; no ventas ni conteo físico."
          }
        />
      </div>
      <div className="mt-3 rounded-2xl border border-[#d8e2da] bg-white p-4">
        <div className="flex min-h-9 flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium">Cinco entradas más recientes</h3>
          <button
            data-testid="compact-history-toggle"
            type="button"
            className={buttonClass}
            aria-expanded={history.open}
            aria-controls={historyId}
            onClick={toggleHistory}
          >
            {history.open ? "Ocultar historial" : "Ver historial"}
          </button>
        </div>
        <p className="mt-1 text-xs text-[#52665f]">
          Fecha seleccionada: {businessDate} · {timeZone} · Consulta cada
          segundo.
        </p>
        <p className="mt-1 text-xs text-[#66706a]">
          Escenas y cruces son fuentes distintas: no se suman entre sí. Ausencia
          no significa cero.
        </p>
        <div
          aria-label="Entradas recientes de cámara"
          className="mt-3 min-h-[320px]"
        >
          <ol className="tabular-nums">
            {Array.from({ length: 5 }, (_, index) => {
              const row = recent[index];
              return (
                <li
                  data-testid="compact-recent-row"
                  key={row?.key ?? `empty:${index}`}
                  data-camera-key={row?.key}
                  className="flex h-16 min-w-0 items-center gap-3 border-t border-[#d8e2da] py-2 text-xs"
                >
                  <div className="w-32 shrink-0">
                    <p className="line-clamp-1 font-medium">
                      {row ? sourceLabel(row) : "Sin entrada"}
                    </p>
                    <time
                      className="mt-1 block line-clamp-1 text-[#52665f]"
                      dateTime={row?.at}
                      title={row?.at}
                    >
                      {row ? formatVisibleCupTimestamp(row.at, timeZone) : "—"}
                    </time>
                  </div>
                  <div className="min-w-0 flex-1">
                    <p
                      className="line-clamp-2 leading-4"
                      title={row ? recentDetail(row) : undefined}
                    >
                      {row
                        ? recentDetail(row)
                        : "No hay observación confirmada en este espacio."}
                    </p>
                    <p
                      className="mt-1 line-clamp-1 font-mono text-[10px] text-[#66706a]"
                      title={row?.id}
                    >
                      {row?.id ?? "—"}
                    </p>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
        <p
          data-testid="compact-recent-status"
          role="status"
          aria-live="off"
          className="mt-1 line-clamp-1 h-5 text-xs leading-5 text-[#805e2f]"
        >
          {visibleRead.error ||
          pickupRead.error ||
          session.error ||
          view.visibleRejected ||
          view.pickupsRejected
            ? "Retrasado · solo se muestran datos confirmados de esta tienda y fecha."
            : "Últimas entradas recibidas, ordenadas por hora de escena o cruce."}
        </p>
        {/* Keep the subtree and scroll element mounted while collapsed or fetching. */}
        <div
          id={historyId}
          hidden={!history.open}
          className="mt-3 border-t border-[#d8e2da] pt-3"
        >
          <div className="flex min-h-10 flex-wrap items-center gap-3">
            <h4 className="text-sm font-medium">Historial disponible</h4>
            <label className="flex items-center gap-2 text-xs">
              Fuente
              <select
                aria-label="Filtrar historial por fuente"
                value={history.filter}
                onChange={event =>
                  changeFilter(event.target.value as CompactCameraFilter)
                }
                className="rounded-lg border border-[#d8e2da] bg-white p-2"
              >
                <option value="all">Todas</option>
                <option value="visible">Escena visible</option>
                <option value="pickup">Cruce provisional</option>
              </select>
            </label>
            <button
              data-testid="compact-history-new"
              type="button"
              className={buttonClass}
              disabled={historyPage.newCount === 0}
              onClick={showNew}
            >
              Ver nuevas
              {historyPage.newCount > 0 ? ` (${historyPage.newCount})` : ""}
            </button>
          </div>
          <p
            role="status"
            aria-live="off"
            className="mt-1 line-clamp-1 h-5 text-xs leading-5 text-[#52665f]"
          >
            {historyPage.newCount > 0
              ? "Página conservada por ID; las novedades ya aparecen arriba."
              : "10 entradas por página · más recientes primero · página conservada durante la consulta."}
          </p>
          <div
            ref={scroller}
            aria-label="Historial completo de cámara"
            tabIndex={0}
            data-anchor-id={historyPage.anchorId ?? undefined}
            data-testid="compact-history-scroll"
            className="mt-2 h-[360px] overflow-auto rounded-xl border border-[#d8e2da]"
            style={{ height: 360, overflowAnchor: "none" }}
          >
            <table className="w-full min-w-[920px] table-fixed text-left text-xs tabular-nums">
              <thead className="sticky top-0 z-10 bg-[#f4f8f3]">
                <tr>
                  <th scope="col" className="w-40 p-3">
                    Fuente / autoridad
                  </th>
                  <th scope="col" className="w-52 p-3">
                    Identificador original
                  </th>
                  <th scope="col" className="w-44 p-3">
                    Hora de escena / cruce
                  </th>
                  <th scope="col" className="w-52 p-3">
                    Total y tamaños originales
                  </th>
                  <th scope="col" className="w-44 p-3">
                    Recibido
                  </th>
                </tr>
              </thead>
              <tbody>
                {historyPage.rows.map(row => (
                  <tr
                    data-testid="compact-history-row"
                    key={row.key}
                    data-camera-key={row.key}
                    className="h-36 border-t border-[#d8e2da] align-top"
                  >
                    <td className="p-3">
                      <p className="font-medium">{sourceLabel(row)}</p>
                      <p className="mt-2 break-all">{row.authority}</p>
                      {row.protocol && (
                        <p className="mt-2 break-all text-[10px]">
                          {row.protocol}
                        </p>
                      )}
                    </td>
                    <td className="p-3">
                      <code className="block break-all">{row.id}</code>
                      {row.sourceLineSha256 && (
                        <div className="mt-2 text-[10px]">
                          SHA-256 de línea:
                          <code className="block break-all">
                            {row.sourceLineSha256}
                          </code>
                        </div>
                      )}
                    </td>
                    <td className="p-3">
                      <p>{row.source === "visible" ? "Escena" : "Cruce"}</p>
                      <time dateTime={row.at}>
                        {formatVisibleCupTimestamp(row.at, timeZone)}
                      </time>
                      <code className="mt-2 block break-all text-[10px]">
                        {row.at}
                      </code>
                    </td>
                    <td className="p-3">
                      {row.source === "visible" ? (
                        <>
                          <p>{count(row.total)} visibles en esa escena</p>
                          <p
                            className="mt-1 line-clamp-2"
                            title={recentDetail(row)}
                          >
                            {recentDetail(row)}
                          </p>
                          <p className="mt-2">Etiquetas originales:</p>
                          <code className="mt-1 block max-h-16 overflow-auto whitespace-pre-wrap break-all">
                            {JSON.stringify(row.labels)}
                          </code>
                        </>
                      ) : (
                        <>
                          <p>{visibleCupSizeLabel(row.size ?? "")}</p>
                          <p className="mt-2">
                            Tamaño original:{" "}
                            <code className="break-all">{row.size}</code>
                          </p>
                          <p className="mt-2 text-[#66706a]">
                            Sin total individual informado.
                          </p>
                        </>
                      )}
                    </td>
                    <td className="p-3">
                      {row.receivedAt ? (
                        <>
                          <time dateTime={row.receivedAt}>
                            {formatVisibleCupTimestamp(
                              row.receivedAt,
                              timeZone
                            )}
                          </time>
                          <code className="mt-2 block break-all text-[10px]">
                            {row.receivedAt}
                          </code>
                        </>
                      ) : (
                        "No disponible en esta fuente"
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p
              role="status"
              aria-live="off"
              className="h-10 px-3 py-2 text-xs text-[#66706a]"
            >
              {historyPage.rows.length === 0
                ? "Sin entradas confirmadas para esta fuente y fecha. No significa cero."
                : ""}
            </p>
          </div>
          <div className="mt-3 flex min-h-9 flex-wrap items-center gap-3 text-xs tabular-nums">
            <button
              type="button"
              className={buttonClass}
              disabled={historyPage.page === 0}
              onClick={() => changePage(historyPage.page - 1)}
            >
              Anterior
            </button>
            <span>
              Página {historyPage.page + 1} de {historyPage.pageCount} ·{" "}
              {historyPage.total} entradas
            </span>
            <button
              type="button"
              className={buttonClass}
              disabled={historyPage.page + 1 >= historyPage.pageCount}
              onClick={() => changePage(historyPage.page + 1)}
            >
              Siguiente
            </button>
          </div>
          <p className="mt-2 text-xs text-[#66706a]">
            Última lectura del servidor (escenas):{" "}
            {formatVisibleCupTimestamp(view.visible?.lastReadAt, timeZone)}. No
            es hora de recepción ni de cruce.
          </p>
        </div>
      </div>
    </section>
  );
}
