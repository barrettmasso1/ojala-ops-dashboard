import React from "react";
import { LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
import { trpc } from "@/lib/trpc";

const clock = new Intl.DateTimeFormat("es-MX", { timeZone: "America/Mazatlan", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const glassLabels = { chico: "Chico", mediano: "Mediano" } as const;
export function GlassObservations({ businessDate }: { businessDate: string }) {
  const query = trpc.dashboard.glassObservations.useQuery({ businessDate, deviceId: LOCAL_CAMERA_DEVICE_ID },
    { refetchInterval: 5000, refetchOnWindowFocus: true, refetchOnReconnect: true, refetchIntervalInBackground: true, retry: false });
  const candidate = query.data;
  const wrongDate = Boolean(candidate && candidate.businessDate !== businessDate);
  // Missing or malformed results must never become a zero count or a guessed glass size.
  const valid = Boolean(candidate && !wrongDate && Number.isSafeInteger(candidate.total) && candidate.total >= 0
    && Array.isArray(candidate.records) && candidate.records.length === Math.min(candidate.total, 50)
    && candidate.records.every(row => typeof row.eventId === "string" && row.eventId.length > 0
      && (row.size === "chico" || row.size === "mediano") && typeof row.calibration === "boolean"
      && Number.isFinite(Date.parse(row.observedAt))));
  const data = valid ? candidate : undefined;
  return <section id="copas-de-vidrio" className="my-4 rounded-2xl border border-[#ccd9ce] bg-white p-4">
    <h3 className="font-serif text-xl">Copas de vidrio junto a la vitrina</h3>
    {query.isError && <p role="status" className="text-sm">No se pudo actualizar el historial de vidrio.{data ? " Se conservan los últimos datos recibidos de esta fecha; no es una lectura actualizada." : " No se presenta como cero copas."}</p>}
    {!data ? !query.isError && <p role="status" className="text-sm">{query.isLoading && !candidate ? "Consultando detecciones…"
      : wrongDate ? "La respuesta de vidrio corresponde a otra fecha; no se mezclan jornadas."
      : candidate ? "La respuesta de vidrio no es verificable; no se asignan tamaños ni se sustituye por cero."
      : "Sin historial de vidrio recibido para esta fecha. Esto no significa cero copas."}</p> : data.total === 0 ?
      <p className="text-sm">Aún no hay observaciones de vidrio registradas para esta fecha.</p> :
      <><p className="my-2 text-sm">Observaciones de cámara. Las pruebas de calibración están identificadas en el historial.</p>
      <div className="max-h-80 overflow-auto"><table className="w-full text-left text-sm">
        <thead><tr><th>Hora</th><th>Tamaño</th><th>Origen</th></tr></thead>
        <tbody>{data.records.map(row => <tr key={row.eventId} className="border-t border-[#d8e2da]">
          <td className="py-2">{clock.format(new Date(row.observedAt))}</td><td>{glassLabels[row.size]}</td>
          <td>{row.calibration ? "Prueba confirmada" : "Estimación de cámara"}</td></tr>)}</tbody>
      </table></div></>}
  </section>;
}
