import React from "react";
import { trpc } from "@/lib/trpc";
import { LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
const label=(value:string)=>value==="sin etiqueta"||value==="unknown"?"Sin clasificar":value;
export function VisibleCupReadingsPanel({businessDate,timeZone}:{businessDate:string;timeZone:string}) {
  const query=trpc.dashboard.visibleCupReadings.useQuery({businessDate,deviceId:LOCAL_CAMERA_DEVICE_ID},
    {refetchInterval:5000,refetchIntervalInBackground:true,refetchOnReconnect:true,retry:false});
  const data=query.data?.businessDate===businessDate?query.data:null;
  const time=(value:string)=>new Date(value).toLocaleString("es-MX",{timeZone,hourCycle:"h23"});
  return <section className="mt-5 rounded-2xl border border-[#d8e2da] bg-white p-4" aria-label="Lecturas puntuales de copas visibles">
    <h3 className="font-serif text-xl">Copas visibles · lecturas de Beelink</h3>
    <p className="mt-2 text-xs leading-5 text-[#66706a]">Fuente separada: visible-cups.jsonl. Cada lectura describe una escena; no se suman lecturas ni etiquetas como entregas físicas, ventas o copas únicas. No sustituye las detecciones del inbox.</p>
    {query.isLoading&&!data?<p className="mt-3 text-sm">Consultando lecturas visibles…</p>:
      query.error&&!data?<p role="status" className="mt-3 text-sm">No se pudo verificar la recepción de lecturas visibles. No se presenta como cero.</p>:
      !data?<p role="status" className="mt-3 text-sm">Sin lecturas visibles confirmadas para esta fecha. No significa cero copas.</p>:<>
        {query.error&&<p role="alert" className="mt-3 text-sm">Consulta actual sin confirmar; se conservan las lecturas recibidas.</p>}
        <p className="mt-3 text-sm">{data.records.length} lecturas recibidas · Autoridad: solo escena visible.</p>
        {data.latest&&<p className="mt-2 text-sm">Última escena: {time(data.latest.observedAt)} · {data.latest.visibleCups} copas visibles · Etiquetas recibidas: {data.latest.labels.length?data.latest.labels.map(label).join(", "):"ninguna"}.</p>}
        <p className="mt-2 text-xs">Última lectura del servidor: {time(data.lastReadAt)} · {timeZone}.</p>
        <div className="mt-3 overflow-auto"><table className="w-full text-left text-xs"><thead><tr><th className="p-2">Hora de escena</th><th className="p-2">Visibles en esa escena</th><th className="p-2">Etiquetas del emisor</th><th className="p-2">Recepción</th></tr></thead>
          <tbody>{data.records.map(record=><tr key={record.id} className="border-t border-[#d8e2da]"><td className="p-2">{time(record.observedAt)}</td><td className="p-2">{record.visibleCups}</td><td className="p-2">{record.labels.length?record.labels.map(label).join(", "):"ninguna"}</td><td className="p-2">{time(record.receivedAt)}</td></tr>)}</tbody></table></div>
      </>}
  </section>;
}
