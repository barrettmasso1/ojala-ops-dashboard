import React, { useState } from "react";
import { trpc } from "@/lib/trpc";
import { NativeInboxCancellationPreview } from "./NativeInboxCancellationPreview";

/** Presentation-only DTO: independent of analysisStatus and human review. */
export type NativeInboxProcessing = {
  taskId: string | number;
  status: "received" | "in_validation" | "validated" | "requires_review";
  attempts: number;
  nextRetryAt?: string | number | Date | null;
  reason?: string | null;
};

export type NativeFenceCancellationStatus = {
  state:
    | "held"
    | "cancelled"
    | "released"
    | "none"
    | "unverifiable"
    | "not_legacy";
  fenceToken?: string;
  cancellationId: string | null;
  backup: {
    state: "readable_verified" | "unreadable" | "absent" | "not_applicable";
    sha256Verified?: boolean;
  };
  errorCode?: string;
};

// Narrow local bridge while the parent adds the router contract. No mutations.
type FenceStatusQuery = {
  data?: NativeFenceCancellationStatus;
  error?: unknown;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
};
const fenceStatusClient = trpc as unknown as {
  nativeFenceCancellation: {
    status: {
      useQuery: (
        input: { eventId: number },
        options: {
          enabled: false;
          retry: false;
          refetchOnMount: false;
          refetchOnWindowFocus: false;
          refetchOnReconnect: false;
          refetchInterval: false;
        }
      ) => FenceStatusQuery;
    };
  };
};

const processingLabels = {
  received: "Recibida",
  in_validation: "En validación",
  validated: "Validada",
  requires_review: "Requiere revisión",
} as const;

const fenceLabels = {
  held: "Bloqueo retenido (held)",
  cancelled: "Bloqueo cancelado (cancelled)",
  released: "Bloqueo liberado (released)",
  none: "Sin bloqueo registrado (none)",
  unverifiable: "Estado del bloqueo no verificable (unverifiable)",
  not_legacy: "No aplica al bloqueo legacy (not_legacy)",
} as const;

function retryLabel(
  value: NativeInboxProcessing["nextRetryAt"],
  timeZone: string
) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return new Intl.DateTimeFormat("es-MX", {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(date);
}

function backupLabel(
  backup: NativeFenceCancellationStatus["backup"] | undefined
) {
  if (!backup) return "Backup: estado desconocido";
  switch (backup.state) {
    case "readable_verified":
      return backup.sha256Verified === false
        ? "Backup legible; SHA-256 no verificado"
        : "Backup legible y verificado (readable_verified)";
    case "unreadable":
      return "Backup ilegible (unreadable)";
    case "absent":
      return "Backup ausente (absent)";
    case "not_applicable":
      return "Backup no aplicable (not_applicable)";
    default:
      return "Backup: estado desconocido";
  }
}

function FenceStatusControl({ eventId }: { eventId: number }) {
  const [requested, setRequested] = useState(false);
  const [requestFailed, setRequestFailed] = useState(false);
  const query = fenceStatusClient.nativeFenceCancellation.status.useQuery(
    { eventId },
    {
      enabled: false,
      retry: false,
      refetchOnMount: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchInterval: false,
    }
  );
  const result = query.data;
  const failed = requestFailed || Boolean(query.error);
  const unknown =
    !result ||
    !Object.hasOwn(fenceLabels, result.state);

  async function consult() {
    if (query.isFetching) return;
    setRequested(true);
    setRequestFailed(false);
    try {
      await query.refetch();
    } catch {
      setRequestFailed(true);
    }
  }

  return (
    <section
      className="mt-3 border-t border-[#e5ddd0] pt-3"
      aria-label={`Estado del bloqueo del evento ${eventId}`}
    >
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void consult()}
        className="rounded-full border border-[#52665f] px-4 py-2 text-xs font-medium text-[#43554f] transition hover:bg-[#f4f8f3] disabled:cursor-wait disabled:opacity-60"
      >
        {query.isFetching
          ? "Consultando estado del bloqueo…"
          : "Consultar estado del bloqueo"}
      </button>
      <p className="mt-2 text-xs leading-5 text-[#65716b]">
        Solo lectura. Esta consulta no cancela ni libera el bloqueo, no crea
        backups y no modifica la evidencia.
      </p>
      <div
        className="mt-2 text-xs leading-5 text-[#56635d]"
        aria-live="polite"
        aria-busy={query.isFetching}
      >
        {!requested ? (
          <p>Estado del bloqueo: sin consultar.</p>
        ) : query.isFetching ? (
          <p>Consultando; todavía no hay un resultado confirmado.</p>
        ) : failed || unknown ? (
          <>
            <p role="alert">
              Estado del bloqueo desconocido: no se pudo verificar. No confirma
              ausencia ni cancelación.
              {result?.errorCode ? (
                <>
                  {" "}
                  Código: <code>{result.errorCode}</code>.
                </>
              ) : null}
            </p>
            <p>
              {!failed && result?.backup?.state === "unreadable"
                ? backupLabel(result.backup)
                : "Backup: estado no verificable"}
            </p>
          </>
        ) : (
          <>
            <p
              className="font-medium"
              role={result.state === "unverifiable" ? "alert" : undefined}
            >
              {fenceLabels[result.state]}
            </p>
            {result.state === "unverifiable" ? (
              <p>No confirma ausencia ni cancelación.</p>
            ) : null}
            {result.fenceToken ? (
              <p className="break-all">
                fenceToken: <code>{result.fenceToken}</code>
              </p>
            ) : null}
            <p className="break-all">
              cancellationId:{" "}
              <code>{result.cancellationId ?? "No registrado"}</code>
            </p>
            <p>{backupLabel(result.backup)}</p>
            {result.errorCode ? <p role="alert">Verificación del respaldo incompleta. Código: <code>{result.errorCode}</code>. No implica ausencia del bloqueo.</p> : null}
            {result.backup?.sha256Verified != null ? (
              <p>
                SHA-256:{" "}
                {result.backup.sha256Verified ? "verificado" : "no verificado"}
              </p>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}

export function NativeInboxProcessingStatus({
  eventId,
  inboxProcessing,
  imageUrl,
  timeZone,
  isAdmin = false,
}: {
  eventId: number;
  inboxProcessing?: NativeInboxProcessing | null;
  imageUrl?: string | null;
  timeZone: string;
  isAdmin?: boolean;
}) {
  const hasImage = Boolean(imageUrl?.trim());
  const task = inboxProcessing;
  const label = !task
    ? "Sin tarea de procesamiento"
    : task.status === "received" && !hasImage
      ? "Imagen pendiente"
      : (processingLabels[task.status] ??
        "Estado de procesamiento desconocido");
  const nextRetry = retryLabel(task?.nextRetryAt, timeZone);
  const tone =
    task?.status === "validated"
      ? "border-[#d8e2da] bg-[#f4f8f3] text-[#43554f]"
      : "border-[#eadcb6] bg-[#fff9e9] text-[#86672a]";

  return (
    <section
      className="mt-4 rounded-2xl border border-[#e5ddd0] bg-white/75 px-4 py-3"
      aria-label={`Procesamiento de la foto del evento ${eventId}`}
    >
      <p className="text-[10px] uppercase tracking-[0.18em] text-[#8a9089]">
        Procesamiento de la foto · independiente de la revisión humana
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        <span
          className={`rounded-full border px-3 py-1 text-xs font-medium ${tone}`}
        >
          {label}
        </span>
        <span className="rounded-full border border-[#e5ddd0] px-3 py-1 text-xs text-[#56635d]">
          Fotos ≠ vasos únicos, entregas o ventas
        </span>
      </div>
      <div className="mt-2 text-xs leading-5 text-[#65716b]">
        {!task ? (
          <p>
            No hay una tarea de inbox asociada; no se infiere recepción,
            validación ni fallo.
          </p>
        ) : (
          <>
            {task.status === "received" ? (
              <p>
                {hasImage
                  ? "Foto recibida con imagen disponible y tarea nueva; aún no está validada."
                  : "La tarea existe, pero la imagen todavía no está disponible; no se presenta como foto recibida."}
              </p>
            ) : null}
            {task.status === "in_validation" ? (
              <p>
                La tarea tiene un lease activo y está en validación. No implica
                una decisión humana.
              </p>
            ) : null}
            {task.status === "validated" ? (
              <p>
                Validación automática completada; no equivale a una firma ni
                aprobación humana.
              </p>
            ) : null}
            {task.status === "requires_review" ? (
              <p>
                La evidencia puede ser ambigua o el tamaño desconocido
                (unknown); no necesariamente hay un fallo visual ni se descarta
                la foto.
              </p>
            ) : null}
            <p className="break-all">
              Tarea: <code>{task.taskId}</code> · Intentos: {task.attempts}
            </p>
            {task.reason ? (
              <p className="break-words">Motivo: {task.reason}</p>
            ) : null}
            {nextRetry ? (
              <p>
                Próximo reintento: {nextRetry} · {timeZone}
              </p>
            ) : null}
          </>
        )}
        <p>
          Este estado no cambia la revisión manual, los conteos ni el estado de
          análisis de la imagen.
        </p>
      </div>
      {isAdmin ? <FenceStatusControl key={eventId} eventId={eventId} /> : null}
      {isAdmin && eventId === 1230061 ? <NativeInboxCancellationPreview key={`preview-${eventId}`} /> : null}
    </section>
  );
}
