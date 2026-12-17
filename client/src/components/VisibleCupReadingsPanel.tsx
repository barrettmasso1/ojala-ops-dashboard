import React from "react";
import { trpc } from "@/lib/trpc";
import { LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
import { LIVE_CAMERA_QUERY_OPTIONS } from "@/lib/dashboardLiveState";
import { selectConfirmedCameraData, useConfirmedCameraQueryView } from "@/lib/cameraQueryData";
import {
  VISIBLE_CUP_SIZES,
  formatVisibleCupTimestamp,
  visibleCupSizeBreakdown,
  visibleCupSizeLabel,
  visibleCupTotal,
} from "@/lib/visibleCupReadingsPresentation";

export function VisibleCupReadingsPanel({
  businessDate,
  timeZone,
}: {
  businessDate: string;
  timeZone: string;
}) {
  const session = trpc.auth.me.useQuery(undefined, { retry: false, refetchOnWindowFocus: true });
  const storeId = session.data?.storeId;
  const scope = { storeId, businessDate, deviceId: LOCAL_CAMERA_DEVICE_ID };
  const query = trpc.dashboard.visibleCupReadings.useQuery(
    { businessDate, deviceId: LOCAL_CAMERA_DEVICE_ID },
    { ...LIVE_CAMERA_QUERY_OPTIONS, enabled: storeId != null, select: selectConfirmedCameraData }
  );
  const read = useConfirmedCameraQueryView(`${storeId ?? "no-store"}:${businessDate}:${LOCAL_CAMERA_DEVICE_ID}`, query, scope);
  const wrongDate = Boolean(
    read.data && read.data.businessDate !== businessDate
  );
  const wrongDevice = Boolean(
    read.data && read.data.deviceId !== LOCAL_CAMERA_DEVICE_ID
  );
  const data = !wrongDate && !wrongDevice ? read.data : null;
  const latest = data?.latest;
  const latestTotal = visibleCupTotal(latest?.visibleCups);
  const breakdown = latest ? visibleCupSizeBreakdown(latest) : null;
  const preservedDuringError = Boolean(read.error && data);
  const time = (value: string | null | undefined) =>
    formatVisibleCupTimestamp(value, timeZone);

  return (
    <section
      className="mt-5 rounded-2xl border border-[#d8e2da] bg-white p-4"
      aria-label="Lecturas puntuales de copas visibles"
    >
      <h3 className="font-serif text-xl">
        Copas visibles · lecturas de Beelink
      </h3>
      <p className="mt-2 text-sm text-[#52665f]">
        Fecha seleccionada: {businessDate} · Consulta automática cada segundo.
      </p>
      <p className="mt-2 text-xs leading-5 text-[#66706a]">
        Fuente separada: visible-cups.jsonl · ojala_visible_cup_readings_v1.
        Cada lectura describe una escena; no se suman lecturas ni etiquetas como
        entregas físicas, ventas o copas únicas. No sustituye las detecciones
        del inbox ni reclasifica tracks. Sin clasificar se incluye en el total
        de la escena, no en un total diario.
      </p>
      {read.status === "initial" && !data ? (
        <p role="status" className="mt-3 text-sm">
          Consultando lecturas visibles…
        </p>
      ) : read.error && !data ? (
        <p role="status" className="mt-3 text-sm text-[#8a4343]">
          No se pudo verificar la recepción de lecturas visibles para esta
          fecha. No se presenta como cero.
        </p>
      ) : wrongDate || wrongDevice ? (
        <p role="status" className="mt-3 text-sm text-[#805e2f]">
          La respuesta corresponde a otra fecha o dispositivo; no se muestran ni
          se mezclan sus escenas. No significa cero copas.
        </p>
      ) : !data ? (
        <p role="status" className="mt-3 text-sm">
          Sin lecturas visibles confirmadas para esta fecha. No significa cero
          copas.
        </p>
      ) : (
        <>
          {preservedDuringError ? (
            <p role="alert" className="mt-3 text-sm text-[#8a4343]">
              Consulta actual sin confirmar; se conservan las lecturas recibidas
              de esta fecha. El total mostrado es el último dato conservado, no
              una lectura actualizada.
            </p>
          ) : null}
          {latest && breakdown ? (
            <div
              className="mt-4 rounded-2xl border border-[#c4d6c9] bg-[#f4f8f3] p-4"
              aria-label="Resumen de la última escena"
            >
              <h4 className="text-sm font-medium tracking-wide text-[#52665f]">
                TOTAL DE LA ÚLTIMA ESCENA
              </h4>
              <p
                className="mt-2 font-serif text-4xl text-[#24332f]"
                aria-label="Total de la última escena"
              >
                {latestTotal === null ? "No informado" : latestTotal}
              </p>
              <p className="mt-1 text-sm text-[#52665f]">
                {latestTotal === null
                  ? "El total no se reconstruye a partir de etiquetas ni se sustituye por cero."
                  : "Copas visibles, incluidas las que no tienen talla identificada."}
              </p>
              {latestTotal === 0 && (
                <p className="mt-2 text-sm text-[#52665f]">
                  Cero explícito recibido en esta escena; no es ausencia de
                  lecturas.
                </p>
              )}
              <p className="mt-2 text-sm">
                Última escena:{" "}
                <time dateTime={latest.observedAt}>
                  {time(latest.observedAt)}
                </time>
                {" · "}
                {timeZone} · Fecha: {businessDate}.
              </p>
              {preservedDuringError && (
                <p className="mt-2 text-sm text-[#805e2f]">
                  Dato conservado; consulta actual sin confirmar.
                </p>
              )}
              <dl
                className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-5"
                aria-label="Desglose de la última escena"
              >
                {VISIBLE_CUP_SIZES.map(category => (
                  <div
                    key={category.key}
                    className="rounded-xl border border-[#d8e2da] bg-white p-3"
                  >
                    <dt className="text-xs text-[#52665f]">{category.label}</dt>
                    <dd className="mt-1 font-serif text-2xl">
                      {breakdown[category.key] === null
                        ? "No informado"
                        : breakdown[category.key]}
                    </dd>
                  </div>
                ))}
              </dl>
              <p className="mt-2 text-xs leading-5 text-[#66706a]">
                Desglose de etiquetas de esta escena únicamente. Las etiquetas
                desconocidas se presentan como Sin clasificar, sin inventar
                talla. El total es visible_cups recibido, no la suma del
                historial.
              </p>
            </div>
          ) : (
            <p role="status" className="mt-3 text-sm">
              Sin lecturas visibles confirmadas para esta fecha. No significa
              cero copas.
            </p>
          )}
          <p className="mt-3 text-sm">
            {data.records.length} lecturas recibidas · Autoridad: solo escena
            visible.
          </p>
          <p className="mt-2 text-xs text-[#66706a]">
            Última lectura del servidor: {time(data.lastReadAt)}
            {preservedDuringError
              ? " (dato conservado; consulta actual sin confirmar)"
              : ""}
            {" · "}
            {timeZone}. La hora de recepción no es la hora de escena.
          </p>
          <h4 className="mt-4 text-sm font-medium">
            Historial completo de escenas
          </h4>
          <div className="mt-3 overflow-auto">
            <table
              className="w-full text-left text-xs"
              aria-label="Historial de escenas visibles"
            >
              <thead>
                <tr>
                  <th className="p-2">Identificador original</th>
                  <th className="p-2">Hora de escena</th>
                  <th className="p-2">Visibles en esa escena</th>
                  <th className="p-2">Tamaños de etiquetas</th>
                  <th className="p-2">Etiquetas originales del emisor</th>
                  <th className="p-2">Recepción</th>
                </tr>
              </thead>
              <tbody>
                {data.records.map(record => (
                  <tr key={record.id} className="border-t border-[#d8e2da]">
                    <td className="break-all p-2 font-mono">{record.id}</td>
                    <td className="p-2">
                      <time dateTime={record.observedAt}>
                        {time(record.observedAt)}
                      </time>
                    </td>
                    <td className="p-2">
                      {visibleCupTotal(record.visibleCups) ?? "No informado"}
                    </td>
                    <td className="p-2">
                      {record.labels.length
                        ? record.labels.map(visibleCupSizeLabel).join(", ")
                        : visibleCupTotal(record.visibleCups) === 0
                          ? "Sin etiquetas (escena con cero explícito)"
                          : "Sin clasificar; sin etiquetas de talla recibidas"}
                    </td>
                    <td className="p-2">
                      <code className="whitespace-pre-wrap break-all">
                        {JSON.stringify(record.labels)}
                      </code>
                    </td>
                    <td className="p-2">
                      <time dateTime={record.receivedAt}>
                        {time(record.receivedAt)}
                      </time>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
