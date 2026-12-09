import React, { useState } from "react";
import { formatDemoTimestamp } from "@/lib/barrettDemoStorage";
import type { DemoScope } from "@shared/barrettDemo";

export const DEMO_PHOTO_LIMIT = 24;
export type DemoRealPhoto = {
  id: number;
  storeId: number;
  businessDate: string;
  cupEventId: string;
  cameraName: string;
  imageUrl: string | null;
  capturedAt: Date | string | null;
  receivedAt: Date | string | null;
  analysisStatus?: string;
};
export type DemoImageStatus = "loading" | "loaded" | "error";

export function DemoPhotoImageView({
  imageUrl,
  alt,
  status,
  onLoad,
  onError,
}: {
  imageUrl: string | null;
  alt: string;
  status: DemoImageStatus;
  onLoad?: () => void;
  onError?: () => void;
}) {
  if (!imageUrl)
    return (
      <div className="flex aspect-[4/3] items-center justify-center bg-[#f4ede2] p-5 text-center text-sm">
        URL de foto ausente; imagen pendiente de disponibilidad.
      </div>
    );
  return (
    <div className="relative bg-[#f4ede2]" aria-busy={status === "loading"}>
      <img
        src={imageUrl}
        alt={alt}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        onLoad={onLoad}
        onError={onError}
        hidden={status === "error"}
        className="aspect-[4/3] w-full object-contain"
      />
      {status === "loading" && (
        <p
          role="status"
          className="absolute inset-x-3 bottom-3 rounded-xl bg-white/95 px-3 py-2 text-sm text-[#43554f]"
        >
          Cargando imagen real…
        </p>
      )}
      {status === "error" && (
        <p
          role="alert"
          className="flex aspect-[4/3] items-center justify-center p-5 text-center text-sm text-[#8a4343]"
        >
          No se pudo cargar esta imagen real. La recepción del evento se
          conserva.
        </p>
      )}
    </div>
  );
}

function DemoPhotoImage({ photo }: { photo: DemoRealPhoto }) {
  const [status, setStatus] = useState<DemoImageStatus>("loading");
  return (
    <DemoPhotoImageView
      imageUrl={photo.imageUrl}
      alt={`Foto real recibida: ${photo.cameraName}, evento ${photo.cupEventId}`}
      status={status}
      onLoad={() => setStatus("loaded")}
      onError={() => setStatus("error")}
    />
  );
}

export function BarrettDemoPhotos({
  events,
  isLoading,
  hasError,
  scope,
  timeZone,
  onRetry,
}: {
  events: DemoRealPhoto[] | undefined;
  isLoading: boolean;
  hasError: boolean;
  scope: DemoScope;
  timeZone: string;
  onRetry?: () => void;
}) {
  const matching = events?.filter(
    event =>
      event.storeId === scope.storeId &&
      event.businessDate === scope.businessDate
  );
  const mismatched = events?.some(
    event =>
      event.storeId !== scope.storeId ||
      event.businessDate !== scope.businessDate
  );
  return (
    <section
      className="rounded-[2rem] border border-white/70 bg-white/85 p-6 shadow-sm"
      aria-labelledby="demo-real-photos"
    >
      <p className="text-xs font-semibold uppercase tracking-[0.2em] text-[#52665f]">
        REAL · Solo lectura
      </p>
      <h2
        id="demo-real-photos"
        className="mt-3 font-serif text-3xl text-[#1f2b27]"
      >
        Fotos recibidas de esta tienda
      </h2>
      <p className="mt-3 text-sm leading-6">
        Fecha de negocio: {scope.businessDate}. Lista limitada a{" "}
        {DEMO_PHOTO_LIMIT} eventos recibidos; no es un total diario ni un conteo
        de ventas.
      </p>
      <p className="mt-2 text-sm leading-6">
        Horas locales de la tienda: {timeZone}. Captura = momento registrado por
        el dispositivo; recepción = llegada al sistema.
      </p>
      {isLoading && !events ? (
        <p role="status" className="mt-5 rounded-2xl bg-[#f4ede2] p-5">
          Consultando fotos reales…
        </p>
      ) : hasError ? (
        <div
          role="alert"
          className="mt-5 rounded-2xl border border-[#efc6c6] bg-[#fbefef] p-5 text-[#8a4343]"
        >
          <p>
            Falló la consulta de fotos reales. No se muestra ausencia ni cero.
          </p>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="mt-3 rounded-full border px-4 py-2 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Reintentar consulta
            </button>
          )}
        </div>
      ) : mismatched ? (
        <p
          role="alert"
          className="mt-5 rounded-2xl bg-[#fbefef] p-5 text-[#8a4343]"
        >
          Respuesta de otra tienda o fecha descartada. Esperando fotos del
          ámbito actual.
        </p>
      ) : !matching ? (
        <p role="status" className="mt-5">
          Fotos reales aún no disponibles para consulta.
        </p>
      ) : matching.length === 0 ? (
        <p className="mt-5 rounded-2xl bg-[#f8f1df] p-5 text-[#745a2b]">
          No hay fotos reales recibidas para esta tienda y fecha. No se
          sustituyen por imágenes de demo.
        </p>
      ) : (
        <div className="mt-5 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {matching.slice(0, DEMO_PHOTO_LIMIT).map(photo => (
            <article
              key={`${scope.storeId}:${scope.businessDate}:${photo.id}`}
              className="overflow-hidden rounded-2xl border border-[#e5ddd0] bg-[#fcfaf6]"
            >
              <DemoPhotoImage
                key={`${photo.id}:${photo.imageUrl}`}
                photo={photo}
              />
              <div className="space-y-2 p-4 text-sm">
                <p className="break-words font-medium">
                  {photo.cameraName} · {photo.cupEventId}
                </p>
                <p>
                  Estado real: {photo.analysisStatus === "pending_review"
                    ? "Validación pendiente"
                    : photo.analysisStatus === "approved_by_ai"
                      ? "Validación automática; no revisión humana"
                      : photo.analysisStatus === "approved_by_manager"
                        ? "Aprobada por gerente"
                        : photo.analysisStatus === "discarded_by_manager"
                          ? "Descartada por gerente"
                          : photo.analysisStatus === "discarded"
                            ? "Descartada"
                            : "No disponible"}
                </p>
                <p>
                  Capturada (dispositivo):{" "}
                  {formatDemoTimestamp(photo.capturedAt, timeZone)}
                </p>
                <p>
                  Recibida (sistema):{" "}
                  {formatDemoTimestamp(photo.receivedAt, timeZone)}
                </p>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
