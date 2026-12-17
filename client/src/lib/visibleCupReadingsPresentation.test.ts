import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL_CAMERA_DEVICE_ID } from "./localLedgerPresentation";
import { selectConfirmedCameraData } from "./cameraQueryData";
import {
  formatVisibleCupTimestamp,
  visibleCupSizeBreakdown,
  visibleCupSizeLabel,
  visibleCupTotal,
} from "./visibleCupReadingsPresentation";

type TestReading = {
  id: string;
  observedAt: string;
  receivedAt: string;
  visibleCups: number | null;
  labels: string[];
  sourceLine: string;
};
type TestData = {
  storeId: number;
  businessDate: string;
  deviceId: string;
  records: TestReading[];
  latest: TestReading | null;
  lastReadAt: string | null;
};
type TestQuery = {
  data?: TestData | null;
  error?: Error | null;
  isLoading?: boolean;
  isFetching?: boolean;
  dataUpdatedAt?: number;
};

const state = vi.hoisted(() => ({ query: {} as TestQuery, useQuery: vi.fn() }));
// Only the external tRPC hook is mocked. Helpers and ReactDOMServer render are real.
vi.mock("@/lib/trpc", () => ({
  trpc: { auth: { me: { useQuery: () => ({ data: { storeId: 1 }, isSuccess: true, error: null }) } },
    dashboard: { visibleCupReadings: { useQuery: state.useQuery } } },
}));
import { VisibleCupReadingsPanel } from "../components/VisibleCupReadingsPanel";

const day = "2026-12-14";
const zone = "America/Mazatlan";
// Synthetic scenes exist only in this isolated test file; no backend or network calls.
function record(
  id: string,
  visibleCups: number | null,
  labels: string[],
  observedAt = "2026-12-15T01:08:07Z"
): TestReading {
  return {
    id,
    observedAt,
    receivedAt: "2026-12-15T02:35:11Z",
    visibleCups,
    labels,
    sourceLine: JSON.stringify({
      observed_at: observedAt,
      visible_cups: visibleCups,
      labels,
    }),
  };
}
function setScenes(records: TestReading[], latest = records.at(-1) ?? null) {
  state.query.data = {
    storeId: 1,
    businessDate: day,
    deviceId: LOCAL_CAMERA_DEVICE_ID,
    records,
    latest,
    lastReadAt: "2026-12-15T02:36:12Z",
  };
}
function render(businessDate = day, timeZone = zone) {
  return renderToStaticMarkup(
    React.createElement(VisibleCupReadingsPanel, { businessDate, timeZone })
  );
}
function total(html: string) {
  return html.match(/aria-label="Total de la última escena">([^<]*)<\/p>/)?.[1];
}
function expectSize(html: string, label: string, value: number | string) {
  expect(html).toMatch(
    new RegExp(`<dt[^>]*>${label}</dt><dd[^>]*>${value}</dd>`)
  );
}
function history(html: string) {
  return html.slice(html.indexOf('aria-label="Historial de escenas visibles"'));
}

beforeEach(() => {
  state.useQuery.mockReset();
  state.useQuery.mockImplementation(() => ({ ...state.query, error: state.query.error ?? null, isSuccess: !state.query.error && !state.query.isLoading, isError: Boolean(state.query.error), isFetching: Boolean(state.query.isFetching) }));
  state.query = { error: null, isLoading: false, isFetching: false };
  setScenes([record("scene-b", 2, ["pint", "sin etiqueta"])]);
});

describe("visible cup scene presentation helpers", () => {
  it("counts all five sizes, including unrecognized labels, without mutating raw labels", () => {
    const scene = record("sizes", 7, [
      "chico",
      "mediano",
      "pint",
      "litro",
      "sin etiqueta",
      "unknown",
      "  PINT sin calibrar  ",
    ]);
    const before = JSON.stringify(scene);
    expect(visibleCupSizeBreakdown(scene)).toEqual({
      chico: 1,
      mediano: 1,
      pint: 1,
      litro: 1,
      unknown: 3,
    });
    expect(JSON.stringify(scene)).toBe(before);
  });
  it.each([
    "sin etiqueta",
    "unknown",
    "otro tamaño",
    "  PINT sin calibrar  ",
    "",
    "pint/litro",
  ])("presents unknown raw label %j without inventing a size", label =>
    expect(visibleCupSizeLabel(label)).toBe("Sin clasificar")
  );
  it("accepts only explicit size names, independently of case and outer whitespace", () => {
    expect(
      ["Chico", " MEDIANO ", "PINT", "litro"].map(visibleCupSizeLabel)
    ).toEqual(["Chico", "Mediano", "Pint", "Litro"]);
  });
  it("keeps visible cups without a label in unclassified rather than dropping them", () => {
    expect(
      visibleCupSizeBreakdown({ visibleCups: 5, labels: ["pint", "unknown"] })
    ).toEqual({ chico: 0, mediano: 0, pint: 1, litro: 0, unknown: 4 });
    expect(
      visibleCupSizeBreakdown({ visibleCups: 3, labels: [] }).unknown
    ).toBe(3);
  });
  it.each([null, undefined, NaN, Infinity, -1, 1.5])(
    "never coerces an unavailable or invalid total %s to zero",
    value => {
      expect(visibleCupTotal(value)).toBeNull();
    }
  );
  it("preserves explicit zero and does not reconstruct a missing total from labels", () => {
    expect(visibleCupTotal(0)).toBe(0);
    expect(visibleCupSizeBreakdown({ visibleCups: null, labels: [] })).toEqual({
      chico: null,
      mediano: null,
      pint: null,
      litro: null,
      unknown: null,
    });
    expect(
      visibleCupSizeBreakdown({
        visibleCups: null,
        labels: ["pint", "unknown"],
      })
    ).toMatchObject({ pint: 1, unknown: 1 });
  });
});

describe("real visible cup panel rendering", () => {
  it("shows a prominent latest scene total, selected date and all five size categories", () => {
    setScenes([
      record("five-sizes", 7, [
        "chico",
        "mediano",
        "pint",
        "litro",
        "sin etiqueta",
        "unknown",
        "misteriosa",
      ]),
    ]);
    const html = render();
    expect(html).toContain("TOTAL DE LA ÚLTIMA ESCENA");
    expect(total(html)).toBe("7");
    expect(html).toContain(`Fecha seleccionada: ${day}`);
    for (const size of ["Chico", "Mediano", "Pint", "Litro"])
      expectSize(html, size, 1);
    expectSize(html, "Sin clasificar", 3);
    expect(html).toContain("incluidas las que no tienen talla identificada");
  });
  it("uses consecutive 10 → 10 → 5 snapshots as latest totals, never 20 or 25", () => {
    const a = record(
      "scene-10-a",
      10,
      Array(10).fill("pint"),
      "2026-12-14T23:00:00Z"
    );
    const b = record(
      "scene-10-b",
      10,
      Array(10).fill("sin etiqueta"),
      "2026-12-15T00:00:00Z"
    );
    const c = record("scene-5-c", 5, [
      "chico",
      "mediano",
      "pint",
      "litro",
      "unknown",
    ]);
    setScenes([a]);
    expect(total(render())).toBe("10");
    setScenes([a, b]);
    const second = render();
    expect(total(second)).toBe("10");
    expectSize(second, "Sin clasificar", 10);
    setScenes([a, b, c]);
    const third = render();
    expect(total(third)).toBe("5");
    expect(third).toContain("3 lecturas recibidas");
    expect(history(third).match(/<tr class="border-t/g)).toHaveLength(3);
    for (const scene of [a, b, c]) expect(history(third)).toContain(scene.id);
    expect(third).not.toMatch(/>20<|>25</);
  });
  it("uses server latest, not the first record or a sum of record counts", () => {
    const latest = record("latest-by-observation", 5, Array(5).fill("pint"));
    const older = record(
      "older",
      10,
      Array(10).fill("litro"),
      "2026-12-14T23:00:00Z"
    );
    setScenes([older, latest], latest);
    expect(total(render())).toBe("5");
  });
  it("takes the visibleCups field, not classified-only counts or labels.length", () => {
    setScenes([
      record("missing-labels", 10, ["pint", "sin etiqueta", "unknown", "otro"]),
    ]);
    const html = render();
    expect(total(html)).toBe("10");
    expectSize(html, "Pint", 1);
    expectSize(html, "Sin clasificar", 9);
  });
  it("does not invent a total when visibleCups is null, even with received labels", () => {
    setScenes([record("missing-count", null, ["pint", "sin etiqueta"])]);
    const html = render();
    expect(total(html)).toBe("No informado");
    expectSize(html, "Pint", 1);
    expectSize(html, "Sin clasificar", 1);
    expect(html).toContain("El total no se reconstruye");
    expect(history(html)).toContain("No informado</td>");
  });
  it("keeps a null scene without labels unavailable, not five category zeros", () => {
    setScenes([record("missing-count-and-labels", null, [])]);
    const html = render();
    expect(total(html)).toBe("No informado");
    for (const size of ["Chico", "Mediano", "Pint", "Litro", "Sin clasificar"])
      expectSize(html, size, "No informado");
    expect(html).not.toMatch(/>0</);
  });
  it("shows explicit zero as a received scene, unlike an absent day", () => {
    setScenes([record("zero-scene", 0, [])]);
    const html = render();
    expect(total(html)).toBe("0");
    expect(html).toContain("Cero explícito recibido en esta escena");
    expect(html).toContain("1 lecturas recibidas");
    expect(html).toContain("0</td>");
    expectSize(html, "Sin clasificar", 0);
    expect(html).not.toContain("Sin lecturas visibles confirmadas");
    state.query.data = null;
    const absent = render();
    expect(total(absent)).toBeUndefined();
    expect(absent).toContain(
      "Sin lecturas visibles confirmadas para esta fecha"
    );
    expect(absent).toContain("No significa cero copas");
    expect(absent).not.toContain("0</td>");
  });
  it("a received empty day with latest null is absence, never a zero scene", () => {
    setScenes([]);
    const html = render();
    expect(html).toContain("Sin lecturas visibles confirmadas para esta fecha");
    expect(html).toContain("No significa cero copas");
    expect(total(html)).toBeUndefined();
    expect(html).not.toContain("Cero explícito");
  });
  it("rejects another date entirely, including its total, IDs, labels and timestamps", () => {
    const foreign = record(
      "foreign-day-scene",
      99,
      ["foreign-day-label"],
      "2026-12-13T20:00:00Z"
    );
    setScenes([foreign]);
    state.query.data!.businessDate = "2026-12-13";
    const html = render();
    expect(html).toContain("No se pudo verificar la recepción");
    expect(total(html)).toBeUndefined();
    for (const value of [
      foreign.id,
      foreign.labels[0],
      foreign.observedAt,
      "99</td>",
      "1 lecturas recibidas",
    ])
      expect(html).not.toContain(value);
  });
  it("rejects a wrong-day cached response during an error without reviving its rows", () => {
    state.query.data!.businessDate = "2026-12-13";
    state.query.error = Error("offline-private-test-detail");
    const html = render();
    expect(html).toContain("No se pudo verificar");
    expect(total(html)).toBeUndefined();
    expect(html).not.toContain("scene-b");
    expect(html).not.toContain("offline-private-test-detail");
  });
  it("never displays the selected day using records from a different device", () => {
    state.query.data!.deviceId = "00000000-0000-4000-8000-000000000002";
    const html = render();
    expect(html).toContain("No se pudo verificar la recepción");
    expect(total(html)).toBeUndefined();
    expect(html).not.toContain("scene-b");
  });
  it("changing the selected date cannot retain the prior date's scene", () => {
    expect(total(render())).toBe("2");
    const html = render("2026-12-15");
    expect(html).toContain("Fecha seleccionada: 2026-12-15");
    expect(total(html)).toBeUndefined();
    expect(html).not.toContain("scene-b");
  });
  it("distinguishes loading, absence and a failed initial read", () => {
    state.query.data = undefined;
    state.query.isLoading = true;
    const loading = render();
    expect(loading).toContain("Consultando lecturas visibles");
    expect(loading).not.toContain("Sin lecturas visibles confirmadas");
    expect(total(loading)).toBeUndefined();
    state.query.isLoading = false;
    state.query.error = Error("network");
    const failed = render();
    expect(failed).toContain("No se pudo verificar la recepción");
    expect(failed).toContain("No se presenta como cero");
    expect(failed).not.toContain("Sin lecturas visibles confirmadas");
    expect(total(failed)).toBeUndefined();
  });
  it("retains same-day latest and full history as stale on refetch error", () => {
    const old = record(
      "stale-old",
      10,
      Array(10).fill("pint"),
      "2026-12-14T23:00:00Z"
    );
    const latest = record("stale-latest", 5, Array(5).fill("unknown"));
    setScenes([old, latest]);
    state.query.error = Error("offline");
    const html = render();
    expect(total(html)).toBe("5");
    expect(html).toContain('role="alert"');
    expect(html).toContain("Consulta actual sin confirmar");
    expect(html).toContain(
      "último dato conservado, no una lectura actualizada"
    );
    expect(html).toContain("(dato conservado; consulta actual sin confirmar)");
    expect(html).toContain("2 lecturas recibidas");
    for (const scene of [old, latest])
      expect(history(html)).toContain(scene.id);
  });
  it("retains an explicit zero on stale error without changing it into absence", () => {
    setScenes([record("stale-zero", 0, [])]);
    state.query.error = Error("offline");
    const html = render();
    expect(total(html)).toBe("0");
    expect(html).toContain("Consulta actual sin confirmar");
    expect(html).toContain("Cero explícito recibido");
    expect(html).not.toContain("Sin lecturas visibles confirmadas");
  });
  it("retains same-day data while refetching without claiming a new server reading", () => {
    const before = render();
    state.query.isFetching = true;
    const html = render();
    expect(total(html)).toBe("2");
    expect(html).toBe(before);
    expect(html).not.toContain("Actualizando lecturas");
    expect(history(html)).toContain("scene-b");
    expect(html).not.toContain('role="alert"');
  });
  it("preserves complete history, original IDs and exact raw label spelling and whitespace", () => {
    const rawLabels = [
      "  PINT sin calibrar  ",
      "sin etiqueta",
      "Etiqueta <sin evidencia>",
      "unknown",
    ];
    setScenes([
      record("id-original-1", 4, rawLabels, "2026-12-14T23:00:00Z"),
      record("id-original-2", 0, [], "2026-12-15T00:00:00Z"),
      record("id-original-3", 1, ["pint"]),
    ]);
    const before = JSON.stringify(state.query.data);
    const html = render();
    const rows = history(html);
    expect(html).toContain("Historial completo de escenas");
    expect(html).toContain("Identificador original");
    expect(html).toContain("Etiquetas originales del emisor");
    expect(rows.match(/<tr class="border-t/g)).toHaveLength(3);
    for (const id of ["id-original-1", "id-original-2", "id-original-3"])
      expect(rows).toContain(id);
    expect(rows).toContain("  PINT sin calibrar  ");
    expect(rows).toContain("sin etiqueta");
    expect(rows).toContain("unknown");
    expect(rows).toContain("Etiqueta &lt;sin evidencia&gt;");
    expect(rows).toContain(
      "Sin clasificar, Sin clasificar, Sin clasificar, Sin clasificar"
    );
    expect(rows).not.toContain("Etiqueta <sin evidencia>");
    expect(JSON.stringify(state.query.data)).toBe(before);
    expect(render()).toBe(html);
  });
  it("does not truncate or collapse a long scene history", () => {
    setScenes(
      Array.from({ length: 120 }, (_, i) =>
        record(
          `isolated-scene-${i}`,
          1,
          ["unknown"],
          `2026-12-14T20:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`
        )
      )
    );
    const html = render();
    expect(total(html)).toBe("1");
    expect(html).toContain("120 lecturas recibidas");
    expect(history(html).match(/<tr class="border-t/g)).toHaveLength(120);
    expect(history(html)).toContain("isolated-scene-0");
    expect(history(html)).toContain("isolated-scene-119");
  });
  it("renders local Mazatlan scene, receipt and server-read times separately across UTC midnight", () => {
    const html = render();
    expect(html).toContain("Última escena:");
    expect(html).toContain('dateTime="2026-12-15T01:08:07Z"');
    expect(html).toContain("14/12/2026, 18:08:07");
    expect(html).toContain("14/12/2026, 19:35:11");
    expect(html).toContain("Última lectura del servidor: 14/12/2026, 19:36:12");
    expect(html).toContain(`· ${zone} · Fecha: ${day}`);
    expect(html).toContain("Hora de escena");
    expect(html).toContain("Recepción");
    expect(html).toContain("La hora de recepción no es la hora de escena");
  });
  it("honors the supplied zone rather than the machine zone or a hardcoded timezone", () => {
    const mazatlan = render();
    const losAngeles = render(day, "America/Los_Angeles");
    expect(mazatlan).toContain("14/12/2026, 18:08:07");
    expect(losAngeles).toContain("14/12/2026, 17:08:07");
    expect(losAngeles).toContain(
      "Última lectura del servidor: 14/12/2026, 18:36:12"
    );
    expect(losAngeles).toContain("America/Los_Angeles");
  });
  it("never substitutes browser cache time for missing server read time", () => {
    state.query.data!.lastReadAt = null;
    state.query.dataUpdatedAt = Date.parse("2026-12-15T06:59:59Z");
    const html = render();
    expect(html).toContain("Última lectura del servidor: No informada");
    expect(html).not.toContain("23:59:59");
    expect(formatVisibleCupTimestamp("not-a-time", zone)).toBe("No informada");
  });
  it("uses the existing admin query with date/device scope and one-second focus/reconnect/background polling", () => {
    render();
    expect(state.useQuery).toHaveBeenCalledTimes(1);
    expect(state.useQuery).toHaveBeenCalledWith(
      { businessDate: day, deviceId: LOCAL_CAMERA_DEVICE_ID },
      {
        refetchInterval: 1000,
        refetchIntervalInBackground: true,
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        retry: false,
        enabled: true,
        select: selectConfirmedCameraData,
      }
    );
  });
  it("identifies the separate source and never labels observations as physical deliveries or daily totals", () => {
    const html = render();
    expect(html).toContain(
      "Fuente separada: visible-cups.jsonl · ojala_visible_cup_readings_v1"
    );
    expect(html).toContain("no se suman lecturas");
    expect(html).toContain(
      "No sustituye las detecciones del inbox ni reclasifica tracks"
    );
    expect(html).toContain("no en un total diario");
    expect(html).toContain("no la suma del historial");
    expect(html).toContain("Autoridad: solo escena visible");
    expect(html).not.toContain("entregas confirmadas");
    expect(html).not.toContain("ventas creadas");
  });
});
