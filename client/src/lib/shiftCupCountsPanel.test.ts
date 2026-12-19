import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  query: {} as {
    data?: unknown;
    error: unknown;
    isSuccess: boolean;
    isError: boolean;
    isFetching: boolean;
  },
  observeQueryOptions: vi.fn(),
  mutateAsync: vi.fn(),
  setData: vi.fn(),
  reset: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({
      dashboard: { shiftCupCounts: { setData: state.setData } },
    }),
    dashboard: {
      shiftCupCounts: {
        useQuery: (_input: unknown, options: unknown) => {
          state.observeQueryOptions(options);
          return { ...state.query, refetch: state.refetch };
        },
      },
      saveShiftCupCounts: {
        useMutation: () => ({
          mutateAsync: state.mutateAsync,
          reset: state.reset,
          isPending: false,
          isError: false,
        }),
      },
    },
  },
}));
import { ShiftCupCountsPanel } from "../components/ShiftCupCountsPanel";
const day = "2026-12-17";
const render = (closingCounts?: { chico: number; mediano: number; pint: number; litro: number }) =>
  renderToStaticMarkup(
    React.createElement(ShiftCupCountsPanel, { businessDate: day, closingCounts })
  );
const displayedTotal = (html: string) => html.match(/data-testid="shift-cup-total"[^>]*>([^<]*)<\/p>/)?.[1];
const form = (html: string) =>
  html.match(/<form[^>]*>[\s\S]*<\/form>/)?.[0] ?? "";
const error = (code: string) => ({
  message: "EXCLUSIVE_SYNTHETIC_READ_ERROR",
  data: { code },
});
beforeEach(() => {
  vi.clearAllMocks();
  state.query = {
    data: undefined,
    error: null,
    isSuccess: false,
    isError: false,
    isFetching: true,
  };
});

describe("mounted manual shift form", () => {
  it("renders all fields during the first load, disabled rather than unmounted", () => {
    const html = render();
    expect(html).toContain('data-testid="shift-cup-form"');
    expect(html).toContain('data-testid="shift-cup-feedback"');
    expect(state.observeQueryOptions).toHaveBeenCalledWith(expect.objectContaining({
      refetchInterval: 20_000, refetchIntervalInBackground: false,
    }));
    expect(form(html).match(/type="number"/g)).toHaveLength(4);
    expect(form(html).match(/disabled=""/g)).toHaveLength(5);
    expect(html).toContain("Consultando conteo manual");
    expect(displayedTotal(html)).toBe("—");
    expect(state.mutateAsync).not.toHaveBeenCalled();
  });
  it("keeps all fields available after the existing no-data internal-error creation path", () => {
    state.query = {
      data: undefined,
      error: error("INTERNAL_SERVER_ERROR"),
      isSuccess: false,
      isError: true,
      isFetching: false,
    };
    const html = render();
    expect(form(html).match(/type="number"/g)).toHaveLength(4);
    expect(form(html).match(/disabled=""/g)).toHaveLength(1);
    expect(html).toContain("Puedes registrar el primer conteo");
    expect(html).not.toContain("Consultando conteo manual");
    expect(state.mutateAsync).not.toHaveBeenCalled();
  });
  it.each(["FORBIDDEN", "UNAUTHORIZED"])(
    "does not enable editing or submission after %s",
    code => {
      state.query = {
        data: undefined,
        error: error(code),
        isSuccess: false,
        isError: true,
        isFetching: false,
      };
      const html = render();
      expect(form(html).match(/type="number"/g)).toHaveLength(4);
      expect(form(html).match(/disabled=""/g)).toHaveLength(5);
      expect(html).not.toContain("Puedes registrar el primer conteo");
    }
  );
  it("confirmed null is absence, not a total of zero, with the form still present", () => {
    state.query = {
      data: null,
      error: null,
      isSuccess: true,
      isError: false,
      isFetching: false,
    };
    const html = render();
    expect(displayedTotal(html)).toBe("—");
    expect(form(html).match(/type="number"/g)).toHaveLength(4);
    expect(state.setData).not.toHaveBeenCalled();
  });
  it("confirmed counts render exactly the same during unchanged background fetching", () => {
    state.query = {
      data: {
        revision: "SYNTHETIC_revision",
        record: { counts: { chico: 1, mediano: 2, pint: 3, litro: 4 } },
      },
      error: null,
      isSuccess: true,
      isError: false,
      isFetching: false,
    };
    const before = render();
    state.query.isFetching = true;
    expect(render()).toBe(before);
    expect(state.mutateAsync).not.toHaveBeenCalled();
  });
  it("cached error keeps values and never creates an automatic save", () => {
    state.query = {
      data: {
        revision: "SYNTHETIC_revision",
        record: { counts: { chico: 0, mediano: 0, pint: 0, litro: 0 } },
      },
      error: error("INTERNAL_SERVER_ERROR"),
      isSuccess: false,
      isError: true,
      isFetching: false,
    };
    const html = render();
    expect(displayedTotal(html)).toBe("0");
    expect(html).toContain("Consulta retrasada");
    expect(form(html).match(/value="0"/g)).toHaveLength(4);
    expect(state.mutateAsync).not.toHaveBeenCalled();
  });
  it("shows saved shift counts in the sales card with a size breakdown", () => {
    state.query = { ...state.query, isSuccess: true, data: {
      revision: "SYNTHETIC_revision",
      record: { counts: { chico: 1, mediano: 2, pint: 3, litro: 4 } },
    }};
    const html = render();
    expect(displayedTotal(html)).toBe("10");
    expect(html).toContain("Copas vendidas");
    expect(html).toContain("Conteo registrado durante el turno");
    expect(html).toMatch(/>Litro<\/dt><dd[^>]*>4<\/dd>/);
  });

  it("uses a recorded closing total without adding the shift counts", () => {
    state.query = { ...state.query, isSuccess: true, data: {
      revision: "SYNTHETIC_revision",
      record: { counts: { chico: 1, mediano: 2, pint: 3, litro: 4 } },
    }};
    const html = render({ chico: 4, mediano: 3, pint: 2, litro: 0 });
    expect(displayedTotal(html)).toBe("9");
    expect(html).toContain("Cierre registrado");
    expect(html).toMatch(/>Litro<\/dt><dd[^>]*>0<\/dd>/);
  });

  it("form JSX is unconditional and original draft revision stays tied to the selected date", () => {
    const source = readFileSync(
      new URL("../components/ShiftCupCountsPanel.tsx", import.meta.url),
      "utf8"
    );
    expect(source).toContain("pauseRefresh = formFocused || activeDraft !== null");
    expect(source).toContain("refetchInterval: pauseRefresh ? false : 20_000");
    const tree = ts.createSourceFile(
      "ShiftCupCountsPanel.tsx",
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    );
    let forms = 0;
    function visit(node: ts.Node) {
      if (
        ts.isJsxElement(node) &&
        node.openingElement.tagName.getText(tree) === "form"
      ) {
        forms++;
        for (let parent = node.parent; parent; parent = parent.parent) {
          expect(ts.isConditionalExpression(parent)).toBe(false);
          if (ts.isBinaryExpression(parent))
            expect(parent.operatorToken.kind).not.toBe(
              ts.SyntaxKind.AmpersandAmpersandToken
            );
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    expect(forms).toBe(1);
    expect(source).toContain("draft?.businessDate === businessDate");
    expect(source).toMatch(
      /revision:\s*activeDraft\s*\?\s*activeDraft\.revision\s*:\s*\(?confirmed\?\.revision\s*\?\?\s*null/
    );
    expect(source).toContain("expectedRevision: activeDraft.revision");
    expect(source).not.toContain("useEffect");
  });
});
