import React from "react";
import { LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
import { trpc } from "@/lib/trpc";

const clock = new Intl.DateTimeFormat("es-MX", { timeZone: "America/Mazatlan", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
export function GlassObservations({ businessDate }: { businessDate: string }) {
  const query = trpc.dashboard.glassObservations.useQuery({ businessDate, deviceId: LOCAL_CAMERA_DEVICE_ID },
    { refetchInterval: 5000, refetchOnWindowFocus: true });
  const data = query.data?.businessDate === businessDate ? query.data : undefined;
  return <section id="copas-de-vidrio" className="my-4 rounded-2xl border border-[#ccd9ce] bg-white p-4">
    <h3 className="font-serif text-xl">Copas de vidrio junto a la vitrina</h3>
    {query.isError && <p role="status" className="text-sm">No se pudo actualizar el historial de vidrio.</p>}
    {!data ? !query.isError && <p className="text-sm">Consultando detecciones…</p> : data.total === 0 ?
      <p className="text-sm">Aún no hay observaciones de vidrio registradas para esta fecha.</p> :
      <><p className="my-2 text-sm">Observaciones de cámara. Las pruebas de calibración están identificadas en el historial.</p>
      <div className="max-h-80 overflow-auto"><table className="w-full text-left text-sm">
        <thead><tr><th>Hora</th><th>Tamaño</th><th>Origen</th></tr></thead>
        <tbody>{data.records.map(row => <tr key={row.eventId} className="border-t border-[#d8e2da]">
          <td className="py-2">{clock.format(new Date(row.observedAt))}</td><td>{row.size === "chico" ? "Chico" : "Mediano"}</td>
          <td>{row.calibration ? "Prueba confirmada" : "Estimación de cámara"}</td></tr>)}</tbody>
      </table></div></>}
  </section>;
}
