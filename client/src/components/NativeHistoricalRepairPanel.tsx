import React, { useState } from "react";
import { Button } from "@/components/ui/button";
import { LOCAL_CAMERA_DEVICE_ID } from "@/lib/localLedgerPresentation";
import { parseNativeHistoricalRepairIds, nativeHistoricalRepairMayContinue } from "@/lib/nativeHistoricalRepairPresentation";
import { trpc } from "@/lib/trpc";

/** Administrator-only parent. Preview first; every commit uses its exact server-issued state. */
export function NativeHistoricalRepairPanel() {
  const preview = trpc.storeAdmin.previewNativeHistoricalPhotoZoneRebind.useMutation();
  const commit = trpc.storeAdmin.commitNativeHistoricalPhotoZoneRebind.useMutation();
  const [idsText, setIdsText] = useState("");
  const [prepared, setPrepared] = useState<NonNullable<typeof preview.data> | null>(null);
  const [results, setResults] = useState<Array<{ eventId: number; disposition: string; sqlConfirmed: boolean; fenceReleased: boolean; fenceToken?: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const busy = running || preview.isPending || commit.isPending;
  const eligible = prepared?.items.filter(item => item.status === "eligible" && item.commitInput) ?? [];

  async function prepare() {
    setError(null);
    setPrepared(null);
    setResults([]);
    try {
      const eventIds = parseNativeHistoricalRepairIds(idsText);
      setPrepared(await preview.mutateAsync({ deviceId: LOCAL_CAMERA_DEVICE_ID, eventIds }));
    } catch (issue) {
      setError(issue instanceof Error ? issue.message : "No se pudo preparar la reparación.");
    }
  }

  async function repairPrepared() {
    if (!prepared || !eligible.length || busy) return;
    setRunning(true);
    setError(null);
    // Consume the preview once. An uncertain response must be reconciled by a fresh preview, not retried.
    setPrepared(null);
    try {
      for (const item of eligible) {
        if (!item.commitInput) continue;
        const result = await commit.mutateAsync(item.commitInput);
        const fenceReleased = nativeHistoricalRepairMayContinue(result);
        const sqlConfirmed = result.sqlOutcome === "committed_readback_confirmed";
        setResults(previous => [...previous, { eventId: result.eventId, disposition: result.disposition, sqlConfirmed, fenceReleased, fenceToken: result.objectFence?.fenceToken }]);
        if (!fenceReleased) {
          setError(`${sqlConfirmed ? "La escritura SQL está confirmada, pero la liberación del ledger no está confirmada." : "La respuesta no confirma el resultado SQL y la liberación del ledger."} Lote detenido. Token: ${result.objectFence?.fenceToken ?? "no disponible"}. Requiere conciliación; no repitas la reparación ni liberes el objeto automáticamente.`);
          break;
        }
      }
    } catch (issue) {
      setError(`${issue instanceof Error ? issue.message : "Respuesta no confirmada"}. La operación se detuvo. Vuelve a preparar la revisión para conciliar las filas; no reenvíes a ciegas.`);
    } finally {
      setRunning(false);
    }
  }

  return <section className="space-y-4 rounded-2xl bg-white p-6 shadow-sm" aria-label="Reparación histórica nativa de zona">
    <h2 className="text-xl font-semibold">Reparar vínculo de zona de fotografías nativas</h2>
    <p className="text-sm leading-6 text-[#5c645e]">Primero guarda y comprueba la zona real. Este control compara cada fotografía con su observación y originales conservados. Solo repara el vínculo histórico cuando la geometría original coincide con la configuración activa. No modifica fotografías, normalización, revisión humana, ventas ni conteos. No aprueba automáticamente la evidencia.</p>
    <label className="block text-sm font-medium text-[#44524e]">IDs persistidos de fotografías — máximo 25
      <textarea className="mt-1 min-h-24 w-full rounded-xl border border-[#d7d0c4] bg-white px-3 py-2 font-mono text-sm" aria-label="IDs de fotografías nativas a reparar" placeholder="1200013, 1200021, 1230003" value={idsText} disabled={busy} onChange={event => { setIdsText(event.target.value); setPrepared(null); setResults([]); setError(null); }} />
    </label>
    <div className="flex flex-wrap gap-3">
      <Button disabled={busy} onClick={prepare}>Preparar revisión segura — sin escrituras</Button>
      <Button disabled={busy || !eligible.length} onClick={repairPrepared}>Reparar solo {eligible.length} vínculos elegibles</Button>
    </div>
    {busy && <p role="status" className="text-sm">Operación en curso. No recargues ni repitas el envío.</p>}
    {error && <p role="alert" className="text-sm text-[#8a4343]">{error}</p>}
    {prepared && <div className="overflow-x-auto"><table className="w-full text-left text-sm"><thead><tr><th className="p-2">ID</th><th className="p-2">Resultado de vista previa</th><th className="p-2">Zona configurada</th></tr></thead><tbody>{prepared.items.map(item => <tr key={item.eventId} className="border-t border-[#d8e2da]">
      <td className="p-2 font-mono">{item.eventId}</td>
      <td className="p-2">{item.status === "eligible" ? "Elegible: originales y configuración coinciden" : item.status === "already_repaired" ? "Vínculo ya reparado; no se repite" : `Bloqueado: ${item.blockerCode ?? "No verificable"}`}</td>
      <td className="p-2">{item.target ? `Versión ${item.target.geometryVersion} · ${item.target.normalizedSha256}` : "No verificable"}</td>
    </tr>)}</tbody></table></div>}
    {results.length > 0 && <ul className="space-y-2 text-sm" aria-label="Resultados de reparaciones">{results.map(result => <li key={result.eventId}>ID {result.eventId}: {result.sqlConfirmed ? result.disposition === "rebound" ? "vínculo reparado y leído de vuelta" : "ya reparado; sin duplicar" : "resultado SQL no confirmado"}. {result.fenceReleased ? "Reserva del ledger liberada." : `Reserva del ledger no confirmada como liberada; conciliación necesaria. Token: ${result.fenceToken ?? "no disponible"}.`} La validación nativa es un paso separado.</li>)}</ul>}
  </section>;
}
