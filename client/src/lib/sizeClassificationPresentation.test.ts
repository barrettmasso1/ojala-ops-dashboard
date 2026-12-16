import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  native: {} as any,
  glass: {} as any,
  nativeCalls: [] as any[],
  glassCalls: [] as any[],
}));
vi.mock("@/lib/trpc", () => ({ trpc: { dashboard: {
  localCupLedger: { useQuery: (...args: any[]) => { state.nativeCalls.push(args); return state.native; } },
  glassObservations: { useQuery: (...args: any[]) => { state.glassCalls.push(args); return state.glass; } },
  visibleCupReadings: { useQuery: () => ({ data: undefined, isLoading: false, isError: false }) },
} } }));
import { LocalCupLedgerPanel } from "../components/LocalCupLedgerPanel";
import { GlassObservations } from "../components/GlassObservations";

const day = "2026-12-05";
const deviceId = "38395f07-90c9-4ab4-a47e-a8881a3498fb";
const at = "2026-12-05T22:34:05.590Z";
const unknownRecord = { id: "unknown-id", sourceEventId: "source-unknown", startedAt: at,
  verification: "same_frame_local_cv", size: "unknown", sizeBasis: "local_model_has_no_size_classes",
  possibleRepeatOf: [], ownerExcluded: false, ownerConfirmedSize: false, sizeProvisional: false };
function fixture() {
  return { businessDate: day, detectedTracks: 15, locallyVerifiedTargets: 8, withoutSameFrameEvidence: 7,
    ownerExcludedTargets: 0, ownerConfirmedSizeTargets: 0, automaticallyEstimatedSizeTargets: 1,
    provisionalSizeTargets: 1, sizeBreakdown: { chico: 0, mediano: 1, pint: 0, litro: 0, unknown: 7 },
    receivedAt: at, sequence: 26, potentialRepeatedTracks: 0, records: [unknownRecord] };
}
function nativeHtml() { return renderToStaticMarkup(React.createElement(LocalCupLedgerPanel, { businessDate: day })); }
function glassHtml() { return renderToStaticMarkup(React.createElement(GlassObservations, { businessDate: day })); }
function glassFixture() {
  return { businessDate: day, deviceId, availability: "available", total: 2, records: [
    { eventId: "glass-small", size: "chico", observedAt: at, calibration: true },
    { eventId: "glass-medium", size: "mediano", observedAt: at, calibration: false },
  ] };
}
beforeEach(() => {
  state.native = { data: fixture(), dataUpdatedAt: Date.parse(at), isLoading: false, error: null };
  state.glass = { data: undefined, isLoading: true, isError: false };
  state.nativeCalls = []; state.glassCalls = [];
});

describe("source size presentation does not invent classifications", () => {
  it("explains a verified unknown as no size-classifier result received, not no calibration", () => {
    const html = nativeHtml();
    expect(html).toContain("Sin resultado del clasificador de tamaños recibido");
    expect(html).not.toContain("No existe calibración");
    expect(html).toContain("7 observaciones utilizables sin tamaño identificado");
  });
  it("distinguishes detector-only evidence from a verified unknown", () => {
    state.native.data.records = [{ ...unknownRecord, verification: "detector_track_only" }];
    expect(nativeHtml()).toContain("Sin evidencia de la misma escena para clasificar tamaño");
    expect(nativeHtml()).not.toContain("Sin resultado del clasificador de tamaños recibido");
  });
  it("does not apply a size reason to an excluded object", () => {
    state.native.data.records = [{ ...unknownRecord, ownerExcluded: true }];
    expect(nativeHtml()).not.toContain("Sin resultado del clasificador de tamaños recibido");
    expect(nativeHtml()).toContain("No aplica");
  });
  it.each([undefined, null, NaN, -1, 1.5])("does not render missing or invalid provisional count %s as zero", value => {
    state.native.data.provisionalSizeTargets = value;
    expect(nativeHtml()).toContain("De ellas, provisionales: No verificable");
    expect(nativeHtml()).not.toContain("De ellas, provisionales: 0");
  });
  it("retains a real reported zero provisional count", () => {
    state.native.data.provisionalSizeTargets = 0;
    expect(nativeHtml()).toContain("De ellas, provisionales: 0");
  });
  it("retains calibrated provisional classification without promoting it to confirmed capacity", () => {
    state.native.data.records = [{ ...unknownRecord, sourceEventId: "source-mediano", size: "mediano",
      sizeBasis: "local_reference_estimate", sizeProvisional: true }];
    const html = nativeHtml();
    expect(html).toContain("Mediano (8 oz) · estimación provisional");
    expect(html).toContain("De ellas, provisionales: 1");
    expect(html).not.toContain("Mediano (8 oz) · referencia confirmada");
  });
  it("keeps all capacity categories and unknown without deriving labels from unavailable counts", () => {
    const html = nativeHtml();
    for (const label of ["Chico (4 oz)", "Mediano (8 oz)", "Pint", "Litro", "Sin clasificar"]) expect(html).toContain(label);
    expect(html).toContain("Sin asignación confirmada");
  });
  it.each([undefined, null])("missing native data %s is not a received zero ledger", value => {
    state.native.data = value;
    expect(nativeHtml()).toContain("Sin registro de detecciones recibido");
    expect(nativeHtml()).not.toContain("Registro recibido</span>");
  });
});

describe("glass sizes and fetch states are independent of cup capacity classifications", () => {
  it("renders the two existing glass class labels explicitly", () => {
    state.glass.data = glassFixture();
    const html = glassHtml();
    expect(html).toContain("Chico</td>"); expect(html).toContain("Mediano</td>");
    expect(html).toContain("Prueba confirmada"); expect(html).toContain("Estimación de cámara");
  });
  it("does not present an unsupported glass size as Mediano", () => {
    state.glass.data = { ...glassFixture(), total: 1, records: [{ ...glassFixture().records[0], size: "unknown" }] };
    const html = glassHtml();
    expect(html).toContain("no es verificable"); expect(html).not.toContain("Mediano</td>");
  });
  it.each([undefined, null])("a successful response without glass data %s does not keep claiming to load", value => {
    state.glass = { data: value, isLoading: false, isError: false };
    expect(glassHtml()).toContain("Sin historial de vidrio recibido");
    expect(glassHtml()).not.toContain("Consultando detecciones");
    expect(glassHtml()).not.toContain("Aún no hay observaciones");
  });
  it("keeps actual glass loading distinct from empty", () => {
    expect(glassHtml()).toContain("Consultando detecciones");
    expect(glassHtml()).not.toContain("Aún no hay observaciones");
  });
  it("shows only a verified empty glass response as no registered observations", () => {
    state.glass = { data: { businessDate: day, deviceId, availability: "available", total: 0, records: [] }, isLoading: false, isError: false };
    expect(glassHtml()).toContain("Aún no hay observaciones");
  });
  it("never mixes another date's glass rows into this date", () => {
    state.glass = { data: { ...glassFixture(), businessDate: "2026-12-04" }, isLoading: false, isError: false };
    expect(glassHtml()).toContain("otra fecha"); expect(glassHtml()).not.toContain("glass-small");
  });
  it("retains same-day glass rows on error with an explicit stale-data warning", () => {
    state.glass = { data: glassFixture(), isError: true, isLoading: false };
    expect(glassHtml()).toContain("últimos datos recibidos de esta fecha");
    expect(glassHtml()).toContain("Chico</td>");
  });
  it("isolates native and glass query keys and polls both every five seconds without mutation", () => {
    nativeHtml();
    expect(state.nativeCalls).toHaveLength(1); expect(state.glassCalls).toHaveLength(1);
    for (const [input, options] of [state.nativeCalls[0], state.glassCalls[0]]) {
      expect(input).toEqual({ businessDate: day, deviceId });
      expect(options).toMatchObject({ refetchInterval: 5000, refetchOnWindowFocus: true,
        refetchOnReconnect: true, refetchIntervalInBackground: true, retry: false });
    }
    expect(state.nativeCalls[0]).not.toBe(state.glassCalls[0]);
  });
});
