import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ query: {} as any, calls: [] as any[] }));
// The production component and validation helper are real. Only the external
// tRPC hook is replaced, so no browser, network, DB or storage is used.
vi.mock("@/lib/trpc", () => ({ trpc: { dashboard: {
  glassObservations: { useQuery: (...args: any[]) => { state.calls.push(args); return state.query; } },
} } }));
import { GlassObservations, glassObservationsView } from "../components/GlassObservations";
import { LOCAL_CAMERA_DEVICE_ID as deviceId } from "./localLedgerPresentation";

const day = "2026-11-30";
function fixture() {
  return { businessDate: day, deviceId, availability: "available", total: 2, records: [
    { eventId: "historical-small", size: "chico", observedAt: "2026-12-01T03:17:59.000Z", calibration: true },
    { eventId: "historical-medium", size: "mediano", observedAt: "2026-12-01T03:18:02.000Z", calibration: true },
  ] };
}
function unavailable(status = 403) {
  return { businessDate: day, deviceId, availability: "unavailable", total: null, records: null,
    diagnostic: { stage: "object_get", blockerCode: "ledger_storage_read_failed", upstreamStatus: status } };
}
function html(businessDate = day) { return renderToStaticMarkup(React.createElement(GlassObservations, { businessDate })); }
function expectNoRowsOrEmptyClaim(markup: string) {
  expect(markup).not.toContain("<tbody>");
  expect(markup).not.toMatch(/Aún no hay observaciones|Sin documento|cero|0 copas|0 observaciones|historial no existe/);
  expect(markup).not.toContain("Chico</td>");
  expect(markup).not.toContain("Mediano</td>");
}
beforeEach(() => {
  state.calls = [];
  state.query = { data: undefined, isLoading: false, isError: false, error: null };
});

describe("glass availability is interpreted before counts", () => {
  it.each([0, 2, null, undefined, NaN, -1])("never accepts unavailable total %s as real observations", total => {
    const candidate = { ...unavailable(), total, records: fixture().records };
    expect(glassObservationsView(candidate, day)).toEqual({ state: "unavailable", permissionDenied: true });
    state.query.data = candidate;
    const markup = html();
    expect(markup).toContain("no verificable"); expect(markup).toContain("acceso denegado");
    expect(markup).toContain("403"); expectNoRowsOrEmptyClaim(markup);
  });
  it("does not inspect poisoned counts or records before unavailable availability", () => {
    const candidate = { businessDate: day, deviceId, availability: "unavailable",
      diagnostic: { upstreamStatus: 403 },
      get total() { throw new Error("must_not_read_count"); },
      get records() { throw new Error("must_not_read_records"); } };
    expect(glassObservationsView(candidate, day)).toEqual({ state: "unavailable", permissionDenied: true });
  });
  it("explains signer 403 without showing any private diagnostics or assumed cause", () => {
    state.query.data = { ...unavailable(), diagnostic: { stage: "presign_get", upstreamStatus: 403,
      blockerCode: "storage_signed_url_request_failed", message: "SECRET https://signed.invalid/?token=PRIVATE" } };
    const markup = html();
    expect(markup).toContain("acceso denegado"); expect(markup).toContain("403");
    expect(markup).not.toMatch(/SECRET|PRIVATE|https:|bucket|presign_get|storage_signed/);
    expectNoRowsOrEmptyClaim(markup);
  });
  it.each([404, 500, undefined])("does not interpret unavailable upstream status %s as a missing object", upstreamStatus => {
    state.query.data = { ...unavailable(), diagnostic: { upstreamStatus } };
    const markup = html();
    expect(markup).toContain("no verificable"); expect(markup).not.toContain("acceso denegado");
    expectNoRowsOrEmptyClaim(markup);
  });
  it.each([undefined, null, "available-ish", "", 0])("rejects availability %s even with plausible totals and records", availability => {
    state.query.data = { ...fixture(), availability };
    expect(glassObservationsView(state.query.data, day)).toEqual({ state: "invalid" });
    expect(html()).not.toContain("<tbody>"); expect(html()).toContain("no es verificable");
  });
  it("distinguishes adapter-confirmed absence from an existing valid empty document", () => {
    state.query.data = { ...fixture(), availability: "absent", total: 0, records: [] };
    expect(glassObservationsView(state.query.data, day)).toEqual({ state: "absent" });
    const absent = html();
    expect(absent).toContain("Sin documento de historial");
    expect(absent).not.toContain("Aún no hay observaciones");
    state.query.data.availability = "available";
    const empty = html();
    expect(empty).toContain("Aún no hay observaciones de vidrio registradas en el documento");
    expect(empty).not.toContain("Sin documento");
    for (const markup of [absent, empty]) {
      expect(markup).toContain("Esto no mide cuántas copas hay en la escena");
      expect(markup).not.toMatch(/0 copas|0 observaciones|<tbody>/);
    }
  });
  it.each([{ total: null, records: [] }, { total: 0, records: null }, { total: 1, records: [] },
    { total: 0, records: fixture().records }])("rejects malformed absent DTO %s", fields => {
    expect(glassObservationsView({ ...fixture(), availability: "absent", ...fields }, day)).toEqual({ state: "invalid" });
  });
  it.each(["{}", "syntax", "schema", "scope"]) ("shows an unreadable document (%s) without a made-up count", blockerCode => {
    state.query.data = { ...unavailable(), diagnostic: { stage: "unknown", blockerCode } };
    expect(html()).toContain("no se pudo leer o validar"); expectNoRowsOrEmptyClaim(html());
  });
});

describe("real glass history rendering and date/device guards", () => {
  it("keeps both November 30 observations, labels, calibration controls and times", () => {
    state.query.data = fixture();
    const first = html(), second = html();
    expect(first).toBe(second);
    expect(first.match(/Prueba confirmada/g)).toHaveLength(2);
    expect(first.match(/<tr class=/g)).toHaveLength(2);
    expect(first).toContain("Chico</td>"); expect(first).toContain("Mediano</td>");
    expect(first).toContain("20:17:59"); expect(first).toContain("20:18:02");
    expect(first).toContain("No son un conteo de copas físicas únicas ni de ventas");
  });
  it("keeps calibration and fresh estimates independent", () => {
    state.query.data = fixture(); state.query.data.records[1].calibration = false;
    expect(html().match(/Prueba confirmada/g)).toHaveLength(1);
    expect(html()).toContain("Estimación de cámara");
  });
  it("a date change does not reuse November 30 rows, and returning preserves the two rows", () => {
    state.query.data = fixture();
    expect(html("2026-12-15")).toContain("otra fecha");
    expect(html("2026-12-15")).not.toContain("<tbody>");
    expect(html().match(/Prueba confirmada/g)).toHaveLength(2);
    const dates = state.calls.map(([input]) => input.businessDate);
    expect(dates).toEqual(["2026-12-15", "2026-12-15", day]);
  });
  it.each([undefined, "11111111-1111-4111-8111-111111111111"])("rejects an absent or foreign device %s", candidateDevice => {
    state.query.data = { ...fixture(), deviceId: candidateDevice };
    expect(html()).toContain("otro dispositivo"); expect(html()).not.toContain("<tbody>");
  });
  it.each(["absent", "unavailable"])("checks date/device scope before trusting %s status", availability => {
    state.query.data = { ...fixture(), availability, businessDate: "2026-12-15", total: 0, records: [] };
    expect(html()).toContain("otra fecha"); expect(html()).not.toContain("Sin documento");
    state.query.data.businessDate = day; state.query.data.deviceId = "foreign-device";
    expect(html()).toContain("otro dispositivo"); expect(html()).not.toContain("Sin documento");
  });
  it("preserves same-date available rows on a transport error only with a stale-data warning", () => {
    state.query = { data: fixture(), isError: true, isLoading: false, error: new Error("PRIVATE https://signed.invalid") };
    expect(html()).toContain("últimos datos recibidos de esta fecha");
    expect(html()).toContain("no es una lectura actualizada");
    expect(html().match(/Prueba confirmada/g)).toHaveLength(2);
    expect(html()).not.toContain("PRIVATE");
    state.query.data.businessDate = "2026-12-15";
    expect(html()).not.toContain("<tbody>");
  });
  it("does not call an unavailable application response a transport error or keep fabricated cached rows", () => {
    state.query.data = { ...unavailable(), total: 2, records: fixture().records };
    expect(html()).not.toContain("No se pudo actualizar"); expectNoRowsOrEmptyClaim(html());
  });
  it.each([undefined, null])("no DTO %s is not proof of absence or a zero observation record", candidate => {
    state.query.data = candidate;
    expect(glassObservationsView(candidate, day)).toEqual({ state: "missing" });
    expect(html()).toContain("La consulta no permite verificar observaciones");
    expectNoRowsOrEmptyClaim(html());
  });
  it("distinguishes loading from failed transport and never prints raw errors", () => {
    state.query.isLoading = true;
    expect(html()).toContain("Consultando detecciones"); expectNoRowsOrEmptyClaim(html());
    state.query.isLoading = false; state.query.isError = true;
    state.query.error = new Error("403 SECRET https://signed.invalid");
    expect(html()).toContain("No se pudo actualizar"); expectNoRowsOrEmptyClaim(html());
    expect(html()).not.toMatch(/SECRET|https:|403/);
  });
  it.each([undefined, null, -1, NaN, Infinity, 1.5, 0, 3])("rejects malformed available total %s instead of falsifying two rows", total => {
    state.query.data = { ...fixture(), total };
    expect(html()).toContain("no es verificable"); expect(html()).not.toContain("<tbody>");
  });
  it.each([
    null,
    [{ ...fixture().records[0], size: "unknown" }, fixture().records[1]],
    [{ ...fixture().records[0], observedAt: "bad-date" }, fixture().records[1]],
    [{ ...fixture().records[0], observedAt: null }, fixture().records[1]],
    [{ ...fixture().records[0], calibration: "yes" }, fixture().records[1]],
    [fixture().records[0], fixture().records[0]],
  ])("rejects malformed available rows %s", records => {
    state.query.data = { ...fixture(), records };
    expect(html()).toContain("no es verificable"); expect(html()).not.toContain("<tbody>");
  });
  it("keeps the historical date/device query and five-second polling contract read-only", () => {
    html();
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toEqual([{ businessDate: day, deviceId }, { refetchInterval: 5000,
      refetchOnWindowFocus: true, refetchOnReconnect: true, refetchIntervalInBackground: true, retry: false }]);
  });
});
