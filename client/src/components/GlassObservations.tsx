import React from "react";
import { LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
import { trpc } from "@/lib/trpc";
import { LIVE_CAMERA_QUERY_OPTIONS } from "@/lib/dashboardLiveState";

const clock = new Intl.DateTimeFormat("es-MX", { timeZone: "America/Mazatlan", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const glassLabels = { chico: "Chico", mediano: "Mediano" } as const;
type GlassViewRecord = { eventId: string; size: keyof typeof glassLabels; observedAt: string; calibration: boolean };
type GlassView =
  | { state: "available"; total: number; records: GlassViewRecord[] }
  | { state: "unavailable"; permissionDenied: boolean }
  | { state: "missing" | "wrong_date" | "wrong_device" | "invalid" | "absent" };
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

/** Validate source availability and scope before ever interpreting counts.
 * Unknown/old DTOs do not establish either availability or an observed zero. */
export function glassObservationsView(candidate: unknown, businessDate: string, deviceId = LOCAL_CAMERA_DEVICE_ID): GlassView {
  if (candidate == null) return { state: "missing" };
  if (!isObject(candidate)) return { state: "invalid" };
  if (candidate.businessDate !== businessDate) return { state: "wrong_date" };
  if (candidate.deviceId !== deviceId) return { state: "wrong_device" };
  if (candidate.availability === "unavailable") {
    return { state: "unavailable", permissionDenied: isObject(candidate.diagnostic) && candidate.diagnostic.upstreamStatus === 403 };
  }
  if (candidate.availability === "absent") {
    return candidate.total === 0 && Array.isArray(candidate.records) && candidate.records.length === 0
      ? { state: "absent" } : { state: "invalid" };
  }
  if (candidate.availability !== "available") return { state: "invalid" };
  const { total, records } = candidate;
  if (typeof total !== "number" || !Number.isSafeInteger(total) || total < 0
    || !Array.isArray(records) || records.length !== Math.min(total, 50)) return { state: "invalid" };
  const seen = new Set<string>();
  for (const row of records) {
    if (!isObject(row) || typeof row.eventId !== "string" || !row.eventId.length || seen.has(row.eventId)
      || (row.size !== "chico" && row.size !== "mediano") || typeof row.calibration !== "boolean"
      || typeof row.observedAt !== "string" || !Number.isFinite(Date.parse(row.observedAt))) return { state: "invalid" };
    seen.add(row.eventId);
  }
  return { state: "available", total, records: records as GlassViewRecord[] };
}

export function GlassObservations({ businessDate }: { businessDate: string }) {
  const query = trpc.dashboard.glassObservations.useQuery({ businessDate, deviceId: LOCAL_CAMERA_DEVICE_ID },
    LIVE_CAMERA_QUERY_OPTIONS);
  const candidate = query.data;
  const view = glassObservationsView(candidate, businessDate);
  const data = view.state === "available" ? view : undefined;
  const queryFailed = Boolean(query.isError || query.error);
  const status = view.state === "wrong_date" ? "La respuesta de vidrio corresponde a otra fecha; no se mezclan jornadas."
    : view.state === "wrong_device" ? "La respuesta de vidrio corresponde a otro dispositivo o no identifica su origen; no se mezclan historiales."
    : view.state === "unavailable" ? view.permissionDenied
      ? "Historial de vidrio no verificable: acceso denegado por el almacenamiento (403). No hay un conteo verificable para esta consulta."
      : "Historial de vidrio no verificable: no se pudo leer o validar el registro. No hay un conteo verificable para esta consulta."
    : view.state === "invalid" ? "La respuesta de vidrio no es verificable; no se asignan tamaños ni se sustituye por cero."
    : queryFailed ? null
    : view.state === "absent" ? "Sin documento de historial de vidrio para esta fecha: la lectura confirmó que no existe. Esto no mide cuántas copas hay en la escena."
    : query.isLoading && !candidate ? "Consultando detecciones…"
    : "Sin historial de vidrio recibido para esta fecha. La consulta no permite verificar observaciones.";
  return <section id="copas-de-vidrio" className="my-4 rounded-2xl border border-[#ccd9ce] bg-white p-4">
    <h3 className="font-serif text-xl">Copas de vidrio junto a la vitrina</h3>
    <p className="mt-2 text-xs text-[#52665f]">Consulta automática cada segundo; se muestran únicamente observaciones recibidas.</p>
    {queryFailed && <p role="status" className="text-sm">No se pudo actualizar el historial de vidrio.{data ? " Se conservan los últimos datos recibidos de esta fecha; no es una lectura actualizada." : " No hay un conteo verificable para esta consulta."}</p>}
    {!data ? status && <p role="status" className="text-sm">{status}</p> : data.total === 0 ?
      <p className="text-sm">Aún no hay observaciones de vidrio registradas en el documento de esta fecha. Esto no mide cuántas copas hay en la escena.</p> :
      <><p className="my-2 text-sm">Observaciones de cámara. Las pruebas de calibración están identificadas en el historial. No son un conteo de copas físicas únicas ni de ventas.</p>
      <div className="max-h-80 overflow-auto"><table className="w-full text-left text-sm">
        <thead><tr><th>Hora</th><th>Tamaño</th><th>Origen</th></tr></thead>
        <tbody>{data.records.map(row => <tr key={row.eventId} className="border-t border-[#d8e2da]">
          <td className="py-2">{clock.format(new Date(row.observedAt))}</td><td>{glassLabels[row.size]}</td>
          <td>{row.calibration ? "Prueba confirmada" : "Estimación de cámara"}</td></tr>)}</tbody>
      </table></div></>}
  </section>;
}
