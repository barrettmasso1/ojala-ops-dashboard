import { CupMetricCard } from "@/components/CupMetricCard";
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
  closingCounts = null,
}: {
  businessDate: string;
  closingCounts?: ShiftCupCounts | null;
}) {
  const utils = trpc.useUtils();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [savedDate, setSavedDate] = useState<string | null>(null);
  const [formFocused, setFormFocused] = useState(false);
  const activeDraft = draft?.businessDate === businessDate ? draft : null;
  const pauseRefresh = formFocused || activeDraft !== null;
  const query = trpc.dashboard.shiftCupCounts.useQuery(
    { businessDate },
    {
      ...LIVE_CAMERA_QUERY_OPTIONS,
      refetchInterval: pauseRefresh ? false : 20_000,
      refetchIntervalInBackground: false,
      refetchOnWindowFocus: !pauseRefresh,
      refetchOnReconnect: !pauseRefresh,
    }
  );
  const read = useSettledQueryView(businessDate, query);
  const save = trpc.dashboard.saveShiftCupCounts.useMutation();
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
          : canCreateIfAbsent
            ? "Puedes registrar el primer conteo si el día está vacío."
            : "No se pudo consultar el conteo manual."
        : "";

  const saveFeedback = save.isError ? save.error.message
    : savedDate === businessDate ? "Conteo guardado y verificado." : "";
  const hasConflict = save.isError && save.error.data?.code === "CONFLICT";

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

  const counts = closingCounts ?? confirmed?.record.counts ?? null;
  const source = closingCounts
    ? "Cierre registrado"
    : confirmed
      ? read.status === "error" ? "Último conteo del turno confirmado" : "Conteo registrado durante el turno"
      : read.status === "initial"
        ? "Consultando ventas…"
        : read.status === "error" ? "Ventas no verificadas" : "Sin ventas registradas";

  return (
    <CupMetricCard
      id="ventas-manuales"
      title="Copas vendidas"
      total={counts ? totalShiftCupCounts(counts) : null}
      totalId="shift-cup-total"
      counts={counts}
      detail={source}
    >
      <details className="mt-1 border-t border-[#edf1ed] pt-1">
        <summary className="cursor-pointer py-1 text-xs font-medium text-[#43554f]">Editar conteo del turno</summary>
        <p
          data-testid="shift-cup-read-status"
          role="status"
          aria-live="off"
          className="line-clamp-2 h-8 text-xs leading-4 text-[#52665f] sm:h-4"
          title={readStatus}
        >
          {readStatus}
        </p>
        <form
          data-testid="shift-cup-form"
          onSubmit={submit}
          onFocus={() => setFormFocused(true)}
          onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFormFocused(false);
          }}
          className="mt-1 grid grid-cols-2 items-end gap-2 sm:grid-cols-[repeat(4,minmax(0,1fr))_auto]"
        >
          {shiftCupSizes.map(size => (
            <label key={size} className="flex min-w-0 flex-col gap-1 text-xs">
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
                className="h-8 min-w-0 rounded-lg border border-[#d8e2da] px-2 text-sm tabular-nums"
              />
            </label>
          ))}
          <button
            type="submit"
            disabled={!activeDraft || !canEnterCounts || save.isPending}
            className="col-span-2 h-8 rounded-lg bg-[#324e43] px-3 text-xs text-white disabled:opacity-50 sm:col-span-1"
          >
            {save.isPending ? "Guardando…" : "Guardar conteo manual"}
          </button>
        </form>
        <div data-testid="shift-cup-feedback" className="flex h-6 items-center gap-2 text-xs">
          <p
            role={save.isError ? "alert" : "status"}
            className="min-w-0 truncate"
            title={saveFeedback}
          >
            {saveFeedback}
          </p>
          {hasConflict && (
            <button
              type="button"
              className="shrink-0 underline"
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
      </details>
    </CupMetricCard>
  );
}
