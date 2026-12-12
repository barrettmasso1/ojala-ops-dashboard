import React, { useState } from "react";
import { trpc } from "@/lib/trpc";

/** Separate read-only preparation. This event is intentionally NOT commit-allowlisted. */
export function NativeInboxCancellationPreview() {
  const [requested, setRequested] = useState(false);
  const query = trpc.nativeFenceCancellation.previewAdditionalEvent.useQuery({ eventId: 1230061 }, {
    enabled: false, retry: false, refetchOnMount: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const preview = query.data;
  return <section className="mt-3 border-t border-[#e5ddd0] pt-3" aria-label="Vista previa individual de cancelación 1230061">
    <button type="button" disabled={query.isFetching} className="rounded-full border border-[#52665f] px-4 py-2 text-xs font-medium text-[#43554f] disabled:opacity-60"
      onClick={() => { setRequested(true); void query.refetch(); }}>
      {query.isFetching ? "Consultando vista previa…" : "Preparar vista previa de cancelación 1230061"}
    </button>
    <p className="mt-2 text-xs">Solo preparación y lectura. La cancelación no está habilitada y no se ejecuta desde esta vista.</p>
    {requested ? <div className="mt-2 text-xs" aria-live="polite" aria-busy={query.isFetching}>
      {query.isFetching ? <p>Verificando identidad actual del bloqueo…</p> : query.error || !preview ?
        <p role="alert">No se pudo verificar la vista previa. No confirma ausencia ni cancelación.</p> :
        <><p>Evento: {preview.commitInput.eventId} · Fecha: {preview.commitInput.businessDate}</p>
          <p className="break-all">Token exacto verificado: <code>{preview.commitInput.token}</code></p>
          <p>Ejecución bloqueada: preparación individual, sin autorización de cancelación.</p></>}
    </div> : null}
  </section>;
}
