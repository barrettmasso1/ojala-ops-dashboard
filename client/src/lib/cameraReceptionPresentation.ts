/** Read-only presentation of the same-date native registry, not sales or deliveries. */
export const SIZE_KEYS = ["chico","mediano","pint","litro","unknown"] as const;
export type SizeKey=typeof SIZE_KEYS[number];
type NativeData={businessDate:string;detectedTracks:number;locallyVerifiedTargets:number;
  withoutSameFrameEvidence:number;sizeBreakdown:Record<SizeKey,number>;receivedAt:string;
  sequence:number;ownerExcludedTargets:number;ownerConfirmedSizeTargets:number;automaticallyEstimatedSizeTargets:number};
const count=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>=0;
export function receptionView<T extends NativeData>(data:T|null|undefined,day:string){
 if(!data)return {state:"missing" as const,data:null};
 if(data.businessDate!==day)return {state:"wrong_date" as const,data:null};
 if(![data.detectedTracks,data.locallyVerifiedTargets,data.withoutSameFrameEvidence,data.ownerExcludedTargets,data.ownerConfirmedSizeTargets,data.automaticallyEstimatedSizeTargets].every(count)
  ||!count(data.sequence)||data.sequence<1||!Number.isFinite(Date.parse(data.receivedAt))
  ||!data.sizeBreakdown||!SIZE_KEYS.every(k=>count(data.sizeBreakdown[k]))
  ||SIZE_KEYS.reduce((n,k)=>n+data.sizeBreakdown[k],0)!==data.locallyVerifiedTargets
  ||data.ownerConfirmedSizeTargets+data.automaticallyEstimatedSizeTargets!==data.locallyVerifiedTargets-data.sizeBreakdown.unknown)
  return {state:"invalid" as const,data:null};
 return {state:"received" as const,data,classified:data.locallyVerifiedTargets-data.sizeBreakdown.unknown,
  unclassified:data.sizeBreakdown.unknown,classificationComplete:data.sizeBreakdown.unknown===0,
  uniqueDeliveryCount:null,manualValuesUsed:false};
}

export type CameraReceptionDiagnostic = {
  inbox?: { stage: string; blockerCode: string; upstreamStatus?: number };
  legacy?: { stage: string; blockerCode: string; upstreamStatus?: number };
};
type CameraReceptionReadState = {
  availability: "absent" | "unavailable";
  businessDate: string;
  deviceId: string;
  lastReadAt: string;
  diagnostic?: CameraReceptionDiagnostic;
};

/** Strip non-ledger status before receptionView validates counts. Old DTOs are
 * still readable; availability states never masquerade as an empty snapshot. */
export function cameraReceptionStatus<T extends NativeData|CameraReceptionReadState>(response:T|null|undefined,day:string) {
  if (response && "availability" in response && (response.availability === "absent" || response.availability === "unavailable")) {
    return { availability: response.businessDate === day ? response.availability : "wrong_date" as const,
      data: null, lastReadAt: response.lastReadAt, diagnostic: "diagnostic" in response ? response.diagnostic : undefined };
  }
  return { availability: "available" as const, data: response && "detectedTracks" in response ? response as Extract<T,NativeData> : null,
    lastReadAt: response && "lastReadAt" in response ? response.lastReadAt : undefined,
    diagnostic: response && "diagnostic" in response ? response.diagnostic as CameraReceptionDiagnostic : undefined };
}

/** Never echo server exception text, URLs, object keys or unknown code strings. */
export function cameraReceptionDiagnosticLabel(diagnostic:CameraReceptionDiagnostic|undefined) {
  if (!diagnostic) return null;
  const stages:Record<string,string> = {
    object_get:"lectura del objeto",presign_get:"autorización de lectura",presign_put:"autorización de escritura",
    object_put:"escritura del objeto",stored_validation:"validación del registro",reference_validation:"validación de referencias",
    configuration:"configuración",storage_url_validation:"validación del destino",object_fence:"hold del registro",unknown:"etapa no identificada",
  };
  const blockers:Record<string,string> = {
    ledger_storage_read_failed:"lectura rechazada o fallida",storage_signed_url_request_failed:"autorización de lectura fallida",
    ledger_storage_etag_missing:"identidad del objeto ausente",ledger_storage_etag_not_strong:"identidad del objeto no verificable",
    ledger_storage_content_encoding_present:"formato de transporte no verificable",storage_object_too_large:"objeto demasiado grande",
    storage_body_missing:"contenido no recibido",ledger_storage_not_configured:"almacenamiento no configurado",
    untrusted_storage_url:"destino de almacenamiento no verificable",native_rebind_ledger_fenced:"hold conservado; requiere conciliación",
    native_rebind_ledger_cancelled:"cuarentena administrativa conservada",stored_store_mismatch:"tienda no coincide",
    stored_scope_mismatch:"ámbito no coincide",stored_fence_version_mismatch:"versión del hold no coincide",
    counter_calibration_scope:"calibración de otro ámbito",observation_checksum:"integridad de observación no verificable",
    ledger_checksum_or_size:"integridad del registro no verificable",provisional_reference_not_owner_confirmed:"referencia no confirmada",
    persisted_ledger_missing:"registro persistido no encontrado",schema_validation_failed:"esquema no verificable",
    json_decode_failed:"contenido no interpretable",request_interrupted:"lectura interrumpida",unclassified_failure:"causa no identificada",
    camera_inbox_index_invalid:"índice de inbox inválido",camera_inbox_scope_conflict:"ámbito del inbox no coincide",
    camera_inbox_index_identity_unverifiable:"identidad del índice no verificable",camera_inbox_revision_missing:"revisión del inbox no encontrada",
    camera_inbox_revision_invalid:"revisión del inbox inválida",camera_inbox_index_unstable:"índice cambió durante la confirmación",
  };
  return (["inbox","legacy"] as const).flatMap(source=>{
    const value=diagnostic[source];
    if (!value) return [];
    const stage=Object.hasOwn(stages,value.stage)?stages[value.stage]:stages.unknown;
    const blocker=Object.hasOwn(blockers,value.blockerCode)?blockers[value.blockerCode]:blockers.unclassified_failure;
    const status=typeof value.upstreamStatus==="number" && Number.isInteger(value.upstreamStatus) && value.upstreamStatus>=100 && value.upstreamStatus<=599
      ? `; HTTP ${value.upstreamStatus}${value.upstreamStatus===403 ? " (acceso denegado)" : ""}` : "";
    return [`${source==="inbox"?"Inbox":"Legacy"}: ${stage}; ${blocker}${status}`];
  }).join(". ") || null;
}
