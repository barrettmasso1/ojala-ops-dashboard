import { useId, useState } from "react";
import { trpc } from "@/lib/trpc";
import type { PortalLanguage } from "@/lib/employeePortalI18n";
import { gelatoLitersSchema } from "../../../shared/gelatoVolume";

export default function GelatoVolumeField({ businessDate, shiftType, language }: {
  businessDate: string;
  shiftType: "opening" | "closing";
  language: PortalLanguage;
}) {
  const id = useId();
  const utils = trpc.useUtils();
  const reading = trpc.forms.gelatoVolume.useQuery({ businessDate });
  const save = trpc.forms.submitGelatoVolume.useMutation();
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const spanish = language === "es";
  const label = shiftType === "opening"
    ? (spanish ? "Litros fabricados al abrir" : "Liters made at opening")
    : (spanish ? "Litros restantes al cerrar" : "Liters remaining at closing");
  const value = draft ?? reading.data?.[shiftType] ?? "";
  const parsed = gelatoLitersSchema.safeParse(value);
  const invalid = draft !== null && !parsed.success;
  const loadError = reading.isError;
  const status = loadError
    ? (spanish ? "Error al cargar el registro." : "Could not load the reading.")
    : save.isError
      ? (spanish ? "Error al guardar los litros. Intenta de nuevo." : "Could not save the reading. Try again.")
      : saved
        ? (spanish ? "Litros guardados." : "Liters saved.")
        : "";

  async function saveReading() {
    if (!parsed.success) return;
    try {
      const result = await save.mutateAsync({ businessDate, shiftType, liters: parsed.data });
      utils.forms.gelatoVolume.setData({ businessDate }, current => current && {
        ...current,
        [shiftType]: result.liters,
      });
      setDraft(null);
      setSaved(true);
      void utils.forms.gelatoVolume.invalidate({ businessDate });
    } catch {
      setSaved(false);
    }
  }

  return (
    <section className="rounded-2xl border border-[#ddd4c8] bg-white p-5">
      <label htmlFor={id} className="block font-medium text-[#2f2a26]">{label}</label>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <input id={id} type="text" inputMode="decimal" maxLength={11} value={value}
          autoComplete="off" disabled={!reading.isSuccess || save.isPending} aria-invalid={invalid}
          aria-describedby={invalid ? id + "-error" : undefined}
          onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
          onChange={event => { setDraft(event.target.value); setSaved(false); save.reset(); }}
          className="w-32 rounded-lg border border-[#ddd4c8] px-3 py-2" />
        <span aria-hidden="true">L</span>
        <button type="button" onClick={() => void saveReading()}
          disabled={!reading.isSuccess || draft === null || !parsed.success || save.isPending}
          className="rounded-full bg-[#2f2a26] px-4 py-2 text-sm font-medium text-white disabled:opacity-60">
          {save.isPending ? (spanish ? "Guardando…" : "Saving…") : (spanish ? "Guardar litros" : "Save liters")}
        </button>
        {loadError && <button type="button" onClick={() => void reading.refetch()} className="text-sm underline">
          {spanish ? "Cargar de nuevo" : "Reload reading"}
        </button>}
      </div>
      {invalid && <p id={id + "-error"} className="mt-2 text-sm text-red-700">
        {spanish ? "Ingresa cero o más litros, con hasta dos decimales." : "Enter zero or more liters, with up to two decimal places."}
      </p>}
      <p role="status" className={status ? "mt-2 text-sm" : "sr-only"}>{status}</p>
    </section>
  );
}
