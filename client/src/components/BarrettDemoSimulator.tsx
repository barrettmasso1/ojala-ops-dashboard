import React, { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  addDemoDelivery,
  createBarrettDemo,
  DEMO_EVENT_LIMIT,
  DEMO_SIZE_LABELS,
  DEMO_SIZES,
  DEMO_VALUE_LIMIT,
  demoSummary,
  type BarrettDemoState,
  type DemoScope,
  type DemoSize,
} from "@shared/barrettDemo";
import {
  formatDemoTimestamp,
  getDemoBrowserStorage,
  readDemoStorage,
  resetDemoStorage,
  writeDemoStorage,
  type DemoStorageStatus,
} from "@/lib/barrettDemoStorage";

const fieldClass =
  "mt-2 h-11 w-full rounded-xl border border-[#dbd2c5] bg-[#fcfaf6] px-3 text-[#24332f] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#52665f]";

function DemoNumberField({
  label,
  value,
  integer = false,
  onCommit,
}: {
  label: string;
  value: number;
  integer?: boolean;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const [error, setError] = useState(false);
  useEffect(() => {
    setDraft(String(value));
    setError(false);
  }, [value]);
  function commit() {
    const number = Number(draft);
    if (
      draft.trim() === "" ||
      !Number.isFinite(number) ||
      number < 0 ||
      number > DEMO_VALUE_LIMIT ||
      (integer && !Number.isInteger(number))
    ) {
      setError(true);
      return;
    }
    setError(false);
    onCommit(number);
  }
  return (
    <label className="block text-sm font-medium">
      {label}
      <input
        type="number"
        value={draft}
        min={0}
        max={DEMO_VALUE_LIMIT}
        step={integer ? 1 : "0.001"}
        aria-invalid={error}
        className={fieldClass}
        onChange={event => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={event => {
          if (event.key === "Enter") {
            event.preventDefault();
            commit();
          }
        }}
      />
      {error && (
        <span role="alert" className="mt-2 block text-xs text-[#8a4343]">
          Usa {integer ? "un entero" : "un número"} de 0 a {DEMO_VALUE_LIMIT}.
          No se aplicó el cambio.
        </span>
      )}
    </label>
  );
}

/** The parent keys this component by validated session-store/date, preventing state bleed. */
export function BarrettDemoSimulator({
  scope,
  timeZone,
}: {
  scope: DemoScope;
  timeZone: string;
}) {
  const [state, setState] = useState(() => createBarrettDemo(scope));
  const [storageStatus, setStorageStatus] =
    useState<DemoStorageStatus>("ready");
  const [ready, setReady] = useState(false);
  const [size, setSize] = useState<DemoSize | "unknown">("chico");
  const [notice, setNotice] = useState("");
  const [resetRevision, setResetRevision] = useState(0);

  useEffect(() => {
    const restored = readDemoStorage(getDemoBrowserStorage(), scope);
    setState(restored.state);
    setStorageStatus(restored.status);
    setReady(true);
  }, [scope.storeId, scope.businessDate]);

  function apply(
    next: BarrettDemoState,
    message = "Cambio FICTICIO aplicado solo en este navegador."
  ) {
    setState(next);
    setStorageStatus(
      writeDemoStorage(getDemoBrowserStorage(), next) ? "ready" : "unavailable"
    );
    setNotice(message);
  }
  function simulate(repeat = false) {
    const last = state.events.at(-1);
    if (repeat && !last) return;
    const id = `demo-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`}`;
    const event =
      repeat && last
        ? last
        : {
            id,
            size: size === "unknown" ? null : size,
            simulatedAt: Date.now(),
          };
    const result = addDemoDelivery(state, event);
    if (result.outcome === "duplicate")
      setNotice(
        `ID ${event.id} repetido: ignorado, sin duplicar la entrega ficticia.`
      );
    else if (result.outcome === "limit")
      setNotice(
        `Límite de ${DEMO_EVENT_LIMIT} eventos ficticios alcanzado. Restablece solo este ámbito para continuar.`
      );
    else if (result.outcome === "added")
      apply(
        result.state,
        event.size === null
          ? "Entrega FICTICIA sin tamaño: desconocido, no cero y no venta."
          : "Entrega FICTICIA añadida. Las ventas y los litros de demo se editan por separado."
      );
    else setNotice("Evento ficticio inválido: no se aplicó.");
  }
  const summary = demoSummary(state);
  return (
    <section
      className="rounded-[2rem] border-2 border-[#52665f] bg-[#f4f8f3] p-6 shadow-sm"
      aria-labelledby="demo-simulator-title"
    >
      <p className="inline-flex rounded-full bg-[#52665f] px-4 py-2 text-sm font-bold tracking-widest text-white">
        DEMO / FICTICIO
      </p>
      <h2
        id="demo-simulator-title"
        className="mt-4 font-serif text-3xl text-[#1f2b27]"
      >
        Simulador Barrett
      </h2>
      <p className="mt-3 text-sm leading-6">
        Todos los valores de este panel son FICTICIOS. No escriben ventas,
        cierres, unidades ni credenciales y no modifican fotos reales.
      </p>
      <p className="mt-2 text-sm leading-6">
        Ediciones aisladas en este navegador para tienda #{scope.storeId} ·{" "}
        {scope.businessDate}. Solo se guardan valores de demo, nunca fotos ni
        URLs privadas.
      </p>
      {!ready && (
        <p role="status" className="mt-4">
          Cargando demo local del ámbito actual…
        </p>
      )}
      {storageStatus === "invalid" && (
        <p
          role="alert"
          className="mt-4 rounded-xl bg-[#f8f1df] p-4 text-sm text-[#745a2b]"
        >
          El JSON local es inválido o pertenece a otro ámbito. Se cargaron los
          valores ficticios iniciales, sin reutilizar esos datos.
        </p>
      )}
      {storageStatus === "unavailable" && (
        <p
          role="alert"
          className="mt-4 rounded-xl bg-[#f8f1df] p-4 text-sm text-[#745a2b]"
        >
          Almacenamiento local no disponible. Los cambios siguen solo en memoria
          y pueden perderse al salir o recargar.
        </p>
      )}
      <fieldset key={resetRevision} disabled={!ready} className="mt-6">
        <legend className="text-lg font-medium">
          Ventas de DEMO · editables, no ventas reales
        </legend>
        <p className="mt-2 text-sm">
          Aplica cada número al salir del campo o pulsar Enter.
        </p>
        <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {DEMO_SIZES.map(key => (
            <DemoNumberField
              key={key}
              label={`${DEMO_SIZE_LABELS[key]} · FICTICIO`}
              value={state.sales[key]}
              integer
              onCommit={value =>
                apply({ ...state, sales: { ...state.sales, [key]: value } })
              }
            />
          ))}
        </div>
        <p className="mt-4 text-sm font-medium">
          Total de ventas FICTICIAS: {summary.salesTotal}
        </p>
        <div className="mt-6 grid gap-4 sm:grid-cols-3">
          <DemoNumberField
            label="Litros de apertura · FICTICIO"
            value={state.openingLiters}
            onCommit={value => {
              if (value < state.outputLiters) {
                setNotice(
                  "Apertura menor que salida: cambio no aplicado. Corrige los litros ficticios."
                );
                return;
              }
              apply({ ...state, openingLiters: value });
            }}
          />
          <DemoNumberField
            label="Litros de salida · FICTICIO"
            value={state.outputLiters}
            onCommit={value => {
              if (value > state.openingLiters) {
                setNotice(
                  "Salida mayor que apertura: cambio no aplicado. Corrige los litros ficticios."
                );
                return;
              }
              apply({ ...state, outputLiters: value });
            }}
          />
          <div className="rounded-2xl border border-[#d5e3d3] bg-white/80 p-4">
            <p className="text-sm">Litros restantes · FICTICIO</p>
            <p className="mt-2 font-serif text-3xl">
              {summary.remainingLiters} L
            </p>
          </div>
        </div>
        <div className="mt-6 rounded-2xl border border-[#d5e3d3] bg-white/80 p-5">
          <h3 className="text-lg font-medium">
            Entregas FICTICIAS · eventos independientes
          </h3>
          <p className="mt-2 text-sm leading-6">
            Simular una entrega no añade una venta ni descuenta litros. Sin
            tamaño se registra como desconocido, nunca como cero ni venta.
          </p>
          <label className="mt-4 block max-w-sm text-sm font-medium">
            Tamaño de entrega FICTICIA
            <select
              value={size}
              onChange={event =>
                setSize(event.target.value as DemoSize | "unknown")
              }
              className={fieldClass}
            >
              {DEMO_SIZES.map(key => (
                <option key={key} value={key}>
                  {DEMO_SIZE_LABELS[key]}
                </option>
              ))}
              <option value="unknown">Sin tamaño · desconocido</option>
            </select>
          </label>
          <div className="mt-4 flex flex-wrap gap-3">
            <Button
              type="button"
              onClick={() => simulate()}
              className="rounded-full bg-[#52665f] text-white hover:bg-[#41534d]"
            >
              Simular entrega FICTICIA
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={state.events.length === 0}
              onClick={() => simulate(true)}
              className="rounded-full"
            >
              Repetir último evento (mismo ID)
            </Button>
          </div>
          <p className="mt-4 text-sm">
            Entregas FICTICIAS: {summary.deliveries} / {DEMO_EVENT_LIMIT} · Sin
            tamaño: {summary.unknown}
          </p>
          <ul
            className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm"
            aria-label="Entregas ficticias por tamaño"
          >
            {DEMO_SIZES.map(key => (
              <li key={key}>
                {DEMO_SIZE_LABELS[key]}: {summary.bySize[key]}
              </li>
            ))}
          </ul>
          {state.events.length > 0 && (
            <ol
              className="mt-4 max-h-64 space-y-2 overflow-auto rounded-xl bg-[#fcfaf6] p-3 text-sm"
              aria-label="Eventos ficticios, máximo 100"
            >
              {[...state.events].reverse().map(event => (
                <li
                  key={event.id}
                  className="break-words border-b border-[#e5ddd0] pb-2"
                >
                  <span className="font-medium">
                    FICTICIO ·{" "}
                    {event.size === null
                      ? "Sin tamaño · desconocido"
                      : DEMO_SIZE_LABELS[event.size]}
                  </span>
                  <span className="block font-mono text-xs">{event.id}</span>
                  <span className="block text-xs">
                    Simulado en navegador:{" "}
                    {formatDemoTimestamp(event.simulatedAt, timeZone)} ·{" "}
                    {timeZone}
                  </span>
                </li>
              ))}
            </ol>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          className="mt-5 rounded-full"
          onClick={() => {
            const reset = resetDemoStorage(getDemoBrowserStorage(), scope);
            setState(reset.state);
            setSize("chico");
            setStorageStatus(reset.persisted ? "ready" : "unavailable");
            setResetRevision(value => value + 1);
            setNotice(
              `Demo restablecida solo para tienda #${scope.storeId} y fecha ${scope.businessDate}. Otros ámbitos y fotos reales no cambiaron.`
            );
          }}
        >
          Restablecer SOLO esta tienda y fecha
        </Button>
      </fieldset>
      <p
        role="status"
        aria-live="polite"
        className="mt-4 text-sm font-medium text-[#43554f]"
      >
        {notice}
      </p>
    </section>
  );
}
