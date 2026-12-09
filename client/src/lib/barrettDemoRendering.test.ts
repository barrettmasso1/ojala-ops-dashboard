import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  BarrettDemoPhotos,
  DEMO_PHOTO_LIMIT,
  DemoPhotoImageView,
  type DemoRealPhoto,
} from "../components/BarrettDemoPhotos";
import { BarrettDemoSimulator } from "../components/BarrettDemoSimulator";
const scope = { storeId: 1, businessDate: "2026-12-08" };
const photo: DemoRealPhoto = {
  ...scope,
  id: 7,
  cupEventId: "real-fixture-event",
  cameraName: "Existing camera fixture",
  imageUrl: "/manus-storage/test-private-fixture",
  capturedAt: "2026-12-08T20:00:00.000Z",
  receivedAt: "2026-12-08T21:00:00.000Z",
};
function renderPhotos(
  events: DemoRealPhoto[] | undefined,
  isLoading = false,
  hasError = false
) {
  return renderToStaticMarkup(
    React.createElement(BarrettDemoPhotos, {
      events,
      isLoading,
      hasError,
      scope,
      timeZone: "America/Mazatlan",
    })
  );
}

describe("Barrett real-photo SSR", () => {
  it("renders the supplied private URL, not an invented photo, with distinct local capture/receipt labels", () => {
    const html = renderPhotos([photo]);
    expect(html).toContain('src="/manus-storage/test-private-fixture"');
    expect(html).toContain("REAL · Solo lectura");
    expect(html).toContain("Capturada (dispositivo):");
    expect(html).toContain("Recibida (sistema):");
    expect(html).toContain("13:00:00");
    expect(html).toContain("14:00:00");
    expect(html).toContain("America/Mazatlan");
    expect(html).toContain(`Lista limitada a ${DEMO_PHOTO_LIMIT}`);
    expect(html).toContain('referrerPolicy="no-referrer"');
    expect(html).toContain('loading="lazy"');
  });
  it("shows persisted validation state without labelling AI validation as a human review", () => {
    expect(renderPhotos([{ ...photo, analysisStatus: "pending_review" }])).toContain("Validación pendiente");
    expect(renderPhotos([{ ...photo, analysisStatus: "approved_by_ai" }])).toContain("Validación automática; no revisión humana");
    expect(renderPhotos([{ ...photo, analysisStatus: "approved_by_manager" }])).toContain("Aprobada por gerente");
    expect(renderPhotos([{ ...photo, analysisStatus: "discarded_by_manager" }])).toContain("Descartada por gerente");
  });
  it("distinguishes query loading, query error, pending data and successful absence", () => {
    const loading = renderPhotos(undefined, true);
    expect(loading).toContain("Consultando fotos reales");
    expect(loading).not.toContain("No hay fotos reales recibidas");
    const error = renderPhotos(undefined, false, true);
    expect(error).toContain("Falló la consulta");
    expect(error).not.toContain("No hay fotos reales recibidas");
    expect(renderPhotos(undefined)).toContain("aún no disponibles");
    expect(renderPhotos([])).toContain("No hay fotos reales recibidas");
  });
  it("does not show cached private photos after a failed read", () => {
    const html = renderPhotos([photo], false, true);
    expect(html).toContain("Falló la consulta");
    expect(html).not.toContain("test-private-fixture");
  });
  it("discards mismatched store/date responses without showing private images or false absence", () => {
    for (const wrong of [
      { ...photo, storeId: 2 },
      { ...photo, businessDate: "2026-12-09" },
    ]) {
      const html = renderPhotos([wrong]);
      expect(html).toContain("Respuesta de otra tienda o fecha descartada");
      expect(html).not.toContain("test-private-fixture");
      expect(html).not.toContain("No hay fotos reales recibidas");
    }
  });
  it("limits the rendered list without labelling it a complete daily total", () => {
    const events = Array.from({ length: DEMO_PHOTO_LIMIT + 2 }, (_, i) => ({
      ...photo,
      id: i + 1,
      cupEventId: `limited-${i}`,
    }));
    const html = renderPhotos(events);
    expect(html.match(/<article/g) ?? []).toHaveLength(DEMO_PHOTO_LIMIT);
    expect(html).not.toContain(`limited-${DEMO_PHOTO_LIMIT}`);
    expect(html).toContain("no es un total diario");
  });
  it("renders image loading/error/absent distinctly without fabricating replacement photos", () => {
    const render = (
      status: "loading" | "loaded" | "error",
      imageUrl: string | null = photo.imageUrl
    ) =>
      renderToStaticMarkup(
        React.createElement(DemoPhotoImageView, {
          status,
          imageUrl,
          alt: "Real fixture",
        })
      );
    expect(render("loading")).toContain("Cargando imagen real");
    expect(render("loading")).toContain('aria-busy="true"');
    expect(render("error")).toContain("No se pudo cargar esta imagen real");
    expect(render("error")).toContain('hidden=""');
    expect(render("loaded")).not.toContain("Cargando imagen real");
    expect(render("loading", null)).toContain("URL de foto ausente");
    expect(render("loading", null)).not.toContain("<img");
  });
  it("renders no fake image when there are no received photos", () => {
    expect(renderPhotos([])).not.toContain("<img");
  });
});

describe("Barrett fictitious simulator SSR", () => {
  it("shows requested demo numbers, prominent warnings and accessible local controls", () => {
    const html = renderToStaticMarkup(
      React.createElement(BarrettDemoSimulator, {
        scope,
        timeZone: "America/Mazatlan",
      })
    );
    expect(html).toContain("DEMO / FICTICIO");
    expect(html).toContain('value="4"');
    expect(html).toContain('value="8"');
    expect(html).toContain('value="3"');
    expect(html).toContain('value="1"');
    expect(html).toContain('value="24"');
    expect(html).toContain('value="7.5"');
    expect(html).toContain("16.5 L");
    expect(html).toContain("nunca como cero ni venta");
    expect(html).toContain(
      "No escriben ventas, cierres, unidades ni credenciales"
    );
    expect(html).toContain("no modifican fotos reales");
    expect(html).toContain("Repetir último evento (mismo ID)");
    expect(html).toContain("Restablecer SOLO esta tienda y fecha");
    expect(html).toContain('aria-live="polite"');
    expect(html).not.toContain("<img");
    expect(html).not.toContain("test-private-fixture");
  });
});
