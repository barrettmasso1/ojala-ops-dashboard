import { GlassObservations } from "./GlassObservations";
import { VisibleCupReadingsPanel } from "./VisibleCupReadingsPanel";
import React from "react";
import { cameraReceptionStatus, cameraReceptionDiagnosticLabel, receptionView } from "@/lib/cameraReceptionPresentation";
import { LIVE_CAMERA_QUERY_OPTIONS, liveQueryState } from "@/lib/dashboardLiveState";
import { sizeCategoryValue, LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
import { trpc } from "@/lib/trpc";
const labels={chico:"Chico (4 oz)",mediano:"Mediano (8 oz)",pint:"Pint",litro:"Litro",unknown:"Sin clasificar"} as const;
const verificationLabel=(value:string)=>value==="same_frame_local_cv"?"Copa y persona validadas localmente":value==="detector_rejected"?"Descartado por detector":"Detección pendiente de evidencia de la misma escena";
const unknownSizeNote=(verification:string)=>verification==="same_frame_local_cv"
  ? "Sin resultado del clasificador de tamaños recibido"
  : verification==="detector_rejected" ? "Descartado por detector; tamaño no asignado" : "Sin evidencia de la misma escena para clasificar tamaño";

type CameraReceptionMetadata = {
  source?: "native_evidence_inbox" | "legacy";
  sourceAuthority?: "ingestion_only" | "native_ledger";
  lastReadAt?: string | null;
  inboxAvailability?: "received" | "absent" | "unavailable";
  documentSha256?: string;
};
function formatCameraTimestamp(value:string,timeZone:string) {
  return new Date(value).toLocaleString("es-MX",{timeZone,hourCycle:"h23"});
}

/** This panel never modifies sales, manual records, or certified daily counts. */
export function LocalCupLedgerPanel({businessDate,timeZone="America/Mazatlan",showVisibleReadings=true}:{businessDate:string;timeZone?:string;showVisibleReadings?:boolean}) {
  const query=trpc.dashboard.localCupLedger.useQuery({businessDate,deviceId:LOCAL_CAMERA_DEVICE_ID},LIVE_CAMERA_QUERY_OPTIONS);
  const status=cameraReceptionStatus(query.data,businessDate);
  const diagnosticLabel=cameraReceptionDiagnosticLabel(status.diagnostic);
  const view=receptionView(status.data,businessDate);
  const data=view.data;
  // Optional metadata keeps older ledger DTOs and fixtures readable without claiming inbox confirmation.
  const unclassifiedDetectionRows=data?.records.filter(record=>record.size==="unknown"&&!record.ownerExcluded).length??0;
  const metadata=data as (NonNullable<typeof data> & CameraReceptionMetadata) | null;
  const nativeInbox=metadata?.source==="native_evidence_inbox";
  const confirmedInbox=nativeInbox && metadata?.sourceAuthority==="ingestion_only" && metadata?.inboxAvailability==="received";
  const preservedDuringError=Boolean(query.error && data);
  const queryState=liveQueryState({isLoading:query.isLoading,hasData:Boolean(data),hasError:Boolean(query.error)});
  const lastReadAt=metadata?.lastReadAt??status.lastReadAt;
  const lastReadLabel=lastReadAt==null ? "No informada por el servidor"
    : typeof lastReadAt==="string" && /(?:Z|\+00:00)$/.test(lastReadAt) && Number.isFinite(Date.parse(lastReadAt))
      ? formatCameraTimestamp(lastReadAt,timeZone) : "No verificable";
  return <section id="camera-live-data" aria-label="Registro autónomo de detecciones locales" className="rounded-[1.6rem] border border-[#d8e2da] bg-[#f4f8f3] p-5 md:p-6">
    <p className="text-xs uppercase tracking-[0.2em] text-[#52665f]">Detector local · sin IA generativa</p>
    <h2 className="mt-2 font-serif text-2xl text-[#24332f]">Cámara y tamaños recibidos</h2>
    <p className="mt-3 text-sm leading-6 text-[#56635d]">{businessDate} · Consulta automática cada segundo. La detección y el envío dependen de Beelink; se muestra lo recibido. Estos registros no dependen del cierre manual. Una detección no demuestra una venta ni una entrega única.</p>
    <GlassObservations businessDate={businessDate} />
    {showVisibleReadings && <VisibleCupReadingsPanel businessDate={businessDate} timeZone={timeZone} />}
    {query.isLoading && !data?<p className="mt-4 text-sm">Consultando el registro local recibido…</p>:
     query.error && !data?<p role="status" className="mt-4 text-sm text-[#8a4343]">No se pudo verificar la sincronización del registro. Los datos locales se conservan; no se presentan como cero.</p>:
     !data?<>
      <p role="status" className="mt-4 text-sm text-[#805e2f]">{status.availability==="wrong_date" || view.state==="wrong_date" ? "La respuesta corresponde a otra fecha; no se mezclan jornadas." : status.availability==="unavailable" ? "Registro de cámara no disponible: no se pudo verificar su lectura. No es ausencia de detecciones ni significa cero copas. Los holds y datos locales se conservan." : view.state==="invalid" ? "La respuesta de cámara no es verificable; no se sustituyen datos por ceros." : "Sin registro de detecciones recibido para esta fecha. Esto no significa cero copas."}</p>
      {status.availability==="unavailable" && diagnosticLabel && <p className="mt-2 text-xs text-[#805e2f]">Causa observada: {diagnosticLabel}.</p>}
      {(status.availability==="absent" || status.availability==="unavailable") && <p className="mt-2 text-xs text-[#66706a]">Última lectura: {lastReadLabel} · {timeZone}. {status.availability==="absent" ? "Ausencia confirmada en inbox y legacy; no es un conteo físico." : "Intento de lectura; recepción no confirmada."}</p>}
     </>:<>
      <div className="mt-4 flex flex-wrap gap-2" aria-label="Estado del registro recibido">
       <span className="rounded-full border border-[#c4d6c9] bg-white px-3 py-2 text-sm">{preservedDuringError ? "Datos conservados; consulta actual sin confirmar" : confirmedInbox ? "Registro recibido · último inbox confirmado" : "Registro recibido · sin confirmación del último inbox"}</span>
       <span className="rounded-full border border-[#c4d6c9] bg-white px-3 py-2 text-sm">Consulta: {queryState === "live" ? "recibiendo" : queryState === "stale" ? "último dato conservado" : queryState === "offline" ? "sin conexión" : "consultando"}</span>
       <span className="rounded-full border border-[#c4d6c9] bg-white px-3 py-2 text-sm">{view.state==="received" ? `${view.classified} observaciones con tamaño asignado` : ""}</span>
       <span className="rounded-full border border-[#c4d6c9] bg-white px-3 py-2 text-sm">{unclassifiedDetectionRows} detecciones sin tamaño asignado</span>
       <span className="rounded-full border border-[#c4d6c9] bg-white px-3 py-2 text-sm">{data.sizeBreakdown.unknown} observaciones utilizables sin tamaño identificado</span>
      </div>
      <p className="mt-3 text-sm text-[#52665f]">Origen: {nativeInbox ? "inbox nativo (native_evidence_inbox)" : "registro legacy"}. Autoridad: {metadata?.sourceAuthority==="ingestion_only" ? "solo recepción (ingestion_only); no validación ni aprobación" : metadata?.sourceAuthority==="native_ledger" ? "ledger nativo (native_ledger); no confirma la recepción del inbox" : "no informada; sin confirmación del inbox"}.</p>
      {metadata?.inboxAvailability==="unavailable" && <p role="status" className="mt-3 text-sm text-[#805e2f]">Inbox no disponible: no se pudo confirmar el último inbox. Estos datos no son una lectura confirmada del último inbox; no se sustituyen por ceros.</p>}
      {metadata?.inboxAvailability==="unavailable" && diagnosticLabel && <p className="mt-2 text-xs text-[#805e2f]">Causa observada: {diagnosticLabel}.</p>}
      {metadata?.inboxAvailability==="absent" && <p role="status" className="mt-3 text-sm text-[#805e2f]">Sin índice de inbox confirmado para esta fecha. El registro mostrado no confirma el último inbox; la ausencia del índice no prueba ausencia de revisiones ni significa cero observaciones.</p>}
      {preservedDuringError && <p role="alert" className="mt-3 text-sm text-[#8a4343]">La última consulta falló. Se conservan abajo los últimos datos recibidos de esta fecha, no una lectura actualizada.</p>}
      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[['Detecciones registradas',data.detectedTracks],['Observaciones de copa utilizables',data.locallyVerifiedTargets],['Sin evidencia de la misma escena',data.withoutSameFrameEvidence],['Excluidos por tu revisión',data.ownerExcludedTargets]].map(([label,value])=><div key={label} className="rounded-2xl border border-[#d8e2da] bg-white p-4"><p className="text-xs text-[#52665f]">{label}</p><p className="mt-2 font-serif text-3xl">{value}</p></div>)}
      </div>
      <p className="mt-3 text-sm text-[#52665f]">Referencias de tamaño confirmadas por ti: {data.ownerConfirmedSizeTargets}. Estimaciones nuevas del clasificador local: {data.automaticallyEstimatedSizeTargets}. De ellas, provisionales: {sizeCategoryValue(data.provisionalSizeTargets,0,true)}. Objetos excluidos por tu revisión: {data.ownerExcludedTargets}. Las exclusiones conservan el registro original y no se suman como copas.</p>
      <p className="mt-3 text-xs leading-5 text-[#66706a]">Última lectura: {lastReadLabel}{preservedDuringError ? " (dato conservado; consulta actual sin confirmar)" : ""} · Última recepción: {formatCameraTimestamp(data.receivedAt,timeZone)} · {timeZone}. Registro versión {data.sequence}. La recepción no es la hora de captura. Las observaciones no son copas físicas únicas ni ventas; el total diario de entregas permanece separado.</p>
      {metadata?.documentSha256 && /^[a-f0-9]{64}$/i.test(metadata.documentSha256) && <p className="mt-2 break-all font-mono text-xs text-[#66706a]">Documento SHA-256: {metadata.documentSha256}</p>}
      {data.potentialRepeatedTracks>0 && <p className="mt-3 text-sm text-[#805e2f]">{data.potentialRepeatedTracks} seguimientos podrían repetir una copa anterior. Se conservan como advertencias, sin restarlos ni fusionarlos automáticamente.</p>}
      <div className="mt-5 overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th className="p-2">Tamaño</th><th className="p-2">Observaciones utilizables por tamaño</th></tr></thead><tbody>{Object.entries(labels).map(([size,label])=><tr key={size} className="border-t border-[#d8e2da]"><td className="p-2">{label}</td><td className="p-2">{sizeCategoryValue(data.sizeBreakdown[size as keyof typeof labels],data.sizeBreakdown.unknown,size === "unknown")}</td></tr>)}</tbody></table></div>
      <p className="mt-3 text-xs leading-5 text-[#66706a]">Este es el desglose actual del registro local, independiente del archivo de fotografías. Las etiquetas que confirmaste se muestran como “Referencia confirmada”. Las clasificaciones de nuevas imágenes se muestran como “Estimación local”. Sin referencias suficientes o ante una coincidencia dudosa se conserva Sin clasificar. No se completa con ventas ni se convierte en entregas únicas. Las coincidencias por plantilla se identifican como provisionales; las clases con pocas referencias no tienen precisión general validada.</p>
      <details className="mt-5"><summary className="cursor-pointer text-sm font-medium">Ver cada detección ({data.records.length})</summary>
        <div className="mt-3 max-h-96 overflow-auto"><table className="w-full text-left text-xs"><thead><tr><th className="p-2">Identificador original</th><th className="p-2">Captura / inicio del seguimiento</th><th className="p-2">Estado</th><th className="p-2">Tamaño</th></tr></thead><tbody>{data.records.map(r=><tr key={r.id} className="border-t border-[#d8e2da]"><td className="p-2 font-mono">{r.sourceEventId}</td><td className="p-2">{new Date(r.startedAt).toLocaleTimeString('es-MX',{timeZone,hourCycle:'h23'})}</td><td className="p-2">{r.ownerExcluded ? "No es copa: excluido por tu revisión" : verificationLabel(r.verification)}{r.possibleRepeatOf.length>0 ? " · Posible repetición" : ""}</td><td className="p-2">{r.ownerExcluded ? "No aplica" : labels[r.size]}{r.ownerConfirmedSize ? " · referencia confirmada" : r.size !== "unknown" ? (r.sizeProvisional ? " · estimación provisional" : " · estimación local") : ""}{!r.ownerExcluded && r.size === "unknown" && <span className="block text-[#66706a]">{unknownSizeNote(r.verification)}</span>}</td></tr>)}</tbody></table></div>
      </details>
    </>}
  </section>;
}
