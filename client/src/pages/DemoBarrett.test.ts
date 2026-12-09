import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  auth: {
    user: { role: "admin", storeId: 1 },
    loading: false,
    error: null,
  } as any,
  store: {
    data: {
      id: 1,
      nombre: "Session store fixture",
      timezone: "America/Mazatlan",
    },
    isLoading: false,
    error: null,
  } as any,
  photos: { data: [], isLoading: false, error: null, refetch: vi.fn() } as any,
  search: "date=2026-12-08",
  inputs: [] as any[],
  authOptions: [] as any[],
}));
vi.mock("@/_core/hooks/useAuth", () => ({
  useAuth: (options: unknown) => {
    state.authOptions.push(options);
    return state.auth;
  },
}));
vi.mock("@/components/DashboardLayout", () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/const", () => ({
  getLoginUrl: (path: string) =>
    `/test-login?return=${encodeURIComponent(path)}`,
}));
vi.mock("wouter", () => ({
  useSearch: () => state.search,
  useLocation: () => ["/dashboard/demo-barrett", vi.fn()],
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
  }) => React.createElement("a", { href, ...rest }, children),
}));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    auth: {
      store: {
        useQuery: (_input: unknown, options: unknown) => {
          state.inputs.push({ kind: "store", options });
          return state.store;
        },
      },
    },
    dashboard: {
      handoffVisualEvents: {
        useQuery: (input: unknown, options: unknown) => {
          state.inputs.push({ kind: "photos", input, options });
          return state.photos;
        },
      },
    },
  },
}));
import DemoBarrett from "./DemoBarrett";
function render() {
  return renderToStaticMarkup(React.createElement(DemoBarrett));
}
beforeEach(() => {
  state.auth = {
    user: { role: "admin", storeId: 1 },
    loading: false,
    error: null,
  };
  state.store = {
    data: {
      id: 1,
      nombre: "Session store fixture",
      timezone: "America/Mazatlan",
    },
    isLoading: false,
    error: null,
  };
  state.photos = { data: [], isLoading: false, error: null, refetch: vi.fn() };
  state.search = "date=2026-12-08";
  state.inputs = [];
  state.authOptions = [];
});

describe("authenticated Barrett route SSR", () => {
  it("uses the same manager role as Handoff Review and only the read-only safe query", () => {
    const html = render();
    expect(html).toContain("DEMO / FICTICIO");
    expect(html).toContain("Session store fixture");
    expect(state.inputs.find(input => input.kind === "photos")).toMatchObject({
      input: { businessDate: "2026-12-08", status: "all", limit: 24 },
      options: { refetchInterval: 5000, refetchOnMount: "always" },
    });
    expect(state.authOptions[0]).toMatchObject({
      redirectOnUnauthenticated: true,
    });
    expect(state.authOptions[0].redirectPath).toContain(
      encodeURIComponent("/dashboard/demo-barrett?date=2026-12-08")
    );
    expect(html).toContain('href="/dashboard?date=2026-12-08"');
    expect(html).toContain('href="/dashboard/handoff-review?date=2026-12-08"');
  });
  it.each(["user", "manager"])(
    "does not add new roles or let non-admin sessions query photos",
    role => {
      state.auth.user.role = role;
      expect(render()).toContain("Acceso de gerente requerido");
      expect(
        state.inputs.filter(input => input.kind === "photos")
      ).toHaveLength(0);
      expect(
        state.inputs.find(input => input.kind === "store").options.enabled
      ).toBe(false);
    }
  );
  it("does not query private photos while auth is loading, absent or failed", () => {
    state.auth.loading = true;
    expect(render()).toContain("Verificando sesión");
    state.auth.loading = false;
    state.auth.user = null;
    expect(render()).toContain("Inicia sesión");
    state.auth.error = new Error("authentication failed");
    expect(render()).toContain("No se pudo verificar");
    expect(state.inputs.filter(input => input.kind === "photos")).toHaveLength(
      0
    );
  });
  it("invalid date displays an error without fallback date, simulator or photo query", () => {
    state.search = "date=2026-02-30";
    const html = render();
    expect(html).toContain("Fecha inválida");
    expect(html).not.toContain("Ventas de DEMO");
    expect(html).not.toContain("Fotos recibidas de esta tienda");
    expect(state.inputs.filter(input => input.kind === "photos")).toHaveLength(
      0
    );
  });
  it("uses session store only, ignores URL store overrides, and changes query date with useSearch", () => {
    state.search = "date=2026-12-08&storeId=999";
    const first = render();
    expect(first).toContain("tienda #1");
    expect(first).not.toContain("tienda #999");
    expect(
      state.inputs.find(input => input.kind === "photos").input
    ).not.toHaveProperty("storeId");
    state.inputs = [];
    state.search = "date=2026-12-09";
    expect(render()).toContain('href="/dashboard?date=2026-12-09"');
    expect(
      state.inputs.find(input => input.kind === "photos").input.businessDate
    ).toBe("2026-12-09");
  });
  it("does not reuse a stale store response or an unavailable timezone", () => {
    state.store.data.id = 2;
    expect(render()).toContain("no coincide con una sesión válida");
    state.store.data.id = 1;
    state.store.data.timezone = "Not/A_Timezone";
    expect(render()).toContain("no coincide con una sesión válida");
    expect(state.inputs.filter(input => input.kind === "photos")).toHaveLength(
      0
    );
  });
  it("distinguishes store context loading/error and does not issue a photo query", () => {
    state.store.data = undefined;
    expect(render()).toContain("Consultando tienda y zona horaria");
    state.store.error = new Error("unavailable");
    expect(render()).toContain("No se pudo consultar la tienda");
    expect(state.inputs.filter(input => input.kind === "photos")).toHaveLength(
      0
    );
  });
  it("registers the route and a visible ManagerDashboard link that keeps selectedDate", () => {
    const app = readFileSync(new URL("../App.tsx", import.meta.url), "utf8");
    const manager = readFileSync(
      new URL("./ManagerDashboard.tsx", import.meta.url),
      "utf8"
    );
    expect(app).toContain(
      '<Route path="/dashboard/demo-barrett" component={DemoBarrett} />'
    );
    expect(manager).toContain("href={demoBarrettHref(selectedDate)}");
    expect(manager).toContain("Abrir Demo Barrett · FICTICIO");
  });
  it("new simulator code has no new endpoint, mutation, direct request, storage clearing or fake photo", () => {
    const sources = [
      "./DemoBarrett.tsx",
      "../components/BarrettDemoSimulator.tsx",
      "../components/BarrettDemoPhotos.tsx",
      "../lib/barrettDemoStorage.ts",
    ]
      .map(path => readFileSync(new URL(path, import.meta.url), "utf8"))
      .join("\n");
    expect(sources).not.toContain("useMutation(");
    expect(sources).not.toMatch(/\bfetch\(/);
    expect(sources).not.toContain("localStorage.clear");
    expect(sources).not.toContain("unsplash");
    expect(sources).not.toContain("credentials.useQuery");
  });
});
