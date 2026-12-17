import React, { useState, type FormEvent } from "react";
import { trpc } from "@/lib/trpc";
import {
  shiftCupSizes,
  totalShiftCupCounts,
  type ShiftCupCounts,
  type ShiftCupSize,
} from "@shared/shiftCupCounts";
import { LIVE_CAMERA_QUERY_OPTIONS } from "@/lib/dashboardLiveState";
import { useSettledQueryView } from "@/lib/settledQueryView";

const labels = {
  chico: "Chico",
  mediano: "Mediano",
  pint: "Pint",
  litro: "Litro",
};
type Draft = {
  businessDate: string;
  revision: string | null;
  values: Record<ShiftCupSize, string>;
};

export function ShiftCupCountsPanel({
  businessDate,
}: {
  businessDate: string;
}) {
  const utils = trpc.useUtils();
  const query = trpc.dashboard.shiftCupCounts.useQuery(
    { businessDate },
    LIVE_CAMERA_QUERY_OPTIONS
  );
  const read = useSettledQueryView(businessDate, query);
  const save = trpc.dashboard.saveShiftCupCounts.useMutation();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [savedDate, setSavedDate] = useState<string | null>(null);
  const activeDraft = draft?.businessDate === businessDate ? draft : null;
  const confirmed = read.data;
  const canCreateIfAbsent =
    read.status === "error" &&
    !confirmed &&
    read.error?.data?.code === "INTERNAL_SERVER_ERROR";
  const permissionDenied =
    read.error?.data?.code === "UNAUTHORIZED" ||
    read.error?.data?.code === "FORBIDDEN";
  const canEnterCounts =
    read.status !== "initial" &&
    !permissionDenied &&
    (read.status === "success" || Boolean(confirmed) || canCreateIfAbsent);
  const values = activeDraft?.values ?? {
    chico: confirmed ? String(confirmed.record.counts.chico) : "",
    mediano: confirmed ? String(confirmed.record.counts.mediano) : "",
    pint: confirmed ? String(confirmed.record.counts.pint) : "",
    litro: confirmed ? String(confirmed.record.counts.litro) : "",
  };
  const readStatus =
    read.status === "initial"
      ? "Consultando conteo manual…"
      : read.status === "error"
        ? confirmed
          ? "Consulta retrasada; se conserva el último conteo confirmado."
          : `No se pudo consultar el conteo manual.${canCreateIfAbsent ? " Puedes registrar el primer conteo si la fecha aún está vacía." : ""}`
        : "Consulta automática en segundo plano.";

  function edit(size: ShiftCupSize, value: string) {
    setSavedDate(null);
    save.reset();
    setDraft({
      businessDate,
      revision: activeDraft
        ? activeDraft.revision
        : (confirmed?.revision ?? null),
      values: { ...values, [size]: value },
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!activeDraft || !canEnterCounts || save.isPending) return;
    if (
      !shiftCupSizes.every(
        size =>
          /^\d{1,5}$/.test(activeDraft.values[size]) &&
          Number(activeDraft.values[size]) <= 10000
      )
    )
      return;
    const counts: ShiftCupCounts = {
      chico: Number(activeDraft.values.chico),
      mediano: Number(activeDraft.values.mediano),
      pint: Number(activeDraft.values.pint),
      litro: Number(activeDraft.values.litro),
    };
    try {
      const result = await save.mutateAsync({
        businessDate,
        counts,
        expectedRevision: activeDraft.revision,
      });
      utils.dashboard.shiftCupCounts.setData({ businessDate }, result);
      setDraft(null);
      setSavedDate(businessDate);
    } catch {
      // The mutation state displays the failure and keeps the entered values.
    }
  }

  return (
    <section
      aria-label="Ventas por tamaño durante el turno"
      className="rounded-2xl border border-[#d8e2da] bg-white p-5"
    >
      <h2 className="font-serif text-2xl text-[#1f2b27]">
        Ventas por tamaño durante el turno
      </h2>
      <p className="text-sm text-[#52665f]">
        Conteo manual acumulado del {businessDate}. Guardarlo mantiene abierto
        el turno.
      </p>
      <p className="mt-2 text-xs text-[#52665f]">
        Consulta automática cada segundo. Los valores sin guardar se conservan y
        no se envían automáticamente.
      </p>
      <p
        data-testid="shift-cup-total"
        className="mt-3 min-h-6 font-medium tabular-nums"
      >
        Total registrado:{" "}
        {confirmed
          ? `${totalShiftCupCounts(confirmed.record.counts)} vasos`
          : "—"}
      </p>
      <p
        data-testid="shift-cup-read-status"
        role="status"
        aria-live="off"
        className="min-h-10 text-sm leading-5"
      >
        {readStatus}
      </p>
      <form
        data-testid="shift-cup-form"
        onSubmit={submit}
        className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4"
      >
        {shiftCupSizes.map(size => (
          <label key={size} className="flex flex-col gap-1 text-sm">
            {labels[size]}
            <input
              type="number"
              min={0}
              max={10000}
              step={1}
              required
              value={values[size]}
              onChange={event => edit(size, event.target.value)}
              disabled={!canEnterCounts || save.isPending}
              className="rounded-lg border border-[#d8e2da] px-3 py-2"
            />
          </label>
        ))}
        <button
          type="submit"
          disabled={!activeDraft || !canEnterCounts || save.isPending}
          className="col-span-2 rounded-lg bg-[#324e43] px-4 py-2 text-white disabled:opacity-50"
        >
          {save.isPending ? "Guardando…" : "Guardar conteo manual"}
        </button>
        {save.isError && (
          <div role="alert" className="col-span-full text-sm">
            {save.error.message}
            {save.error.data?.code === "CONFLICT" && (
              <button
                type="button"
                className="ml-2 underline"
                onClick={() => {
                  setDraft(null);
                  save.reset();
                  void query.refetch();
                }}
              >
                Cargar conteo guardado
              </button>
            )}
          </div>
        )}
        {savedDate === businessDate && (
          <p role="status" className="col-span-full text-sm">
            Conteo guardado y verificado.
          </p>
        )}
      </form>
    </section>
  );
}
