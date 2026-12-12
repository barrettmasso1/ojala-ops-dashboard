import React, { type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  query: vi.fn(),
  refetch: vi.fn(),
  data: undefined as unknown,
  error: undefined as unknown,
  fetching: false,
  state: [] as unknown[],
  cursor: 0,
}));

// Node-only hook harness: preserves state across our explicit renders and lets
// us invoke the real rendered button handler, without a DOM or any transport.
vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const slot = fixture.cursor++;
      if (!(slot in fixture.state)) fixture.state[slot] = initial;
      return [
        fixture.state[slot],
        (next: unknown) => {
          fixture.state[slot] = next;
        },
      ];
    },
  };
});
vi.mock("@/lib/trpc", () => ({
  trpc: {
    nativeFenceCancellation: {
      status: {
        useQuery: (...args: unknown[]) => {
          fixture.query(...args);
          return {
            data: fixture.data,
            error: fixture.error,
            isFetching: fixture.fetching,
            refetch: fixture.refetch,
          };
        },
      },
      previewAdditionalEvent: {
        useQuery: () => ({ data: undefined, error: undefined, isFetching: false, refetch: vi.fn() }),
      },
    },
  },
}));

import {
  NativeInboxProcessingStatus,
  type NativeFenceCancellationStatus,
  type NativeInboxProcessing,
} from "@/components/NativeInboxProcessingStatus";

type Props = Parameters<typeof NativeInboxProcessingStatus>[0];
const base: Props = {
  eventId: 1230061,
  imageUrl: "/api/private-images/fixture?signature=kept",
  timeZone: "America/Los_Angeles",
  isAdmin: true,
};
const task = (
  status: NativeInboxProcessing["status"]
): NativeInboxProcessing => ({ taskId: "task-fixture", status, attempts: 2 });
const status = (
  state: NativeFenceCancellationStatus["state"],
  overrides: Partial<NativeFenceCancellationStatus> = {}
): NativeFenceCancellationStatus => ({
  state,
  cancellationId: null,
  backup: { state: "not_applicable" },
  ...overrides,
});

function render(props: Partial<Props> = {}) {
  fixture.cursor = 0;
  return renderToStaticMarkup(
    React.createElement(NativeInboxProcessingStatus, { ...base, ...props })
  );
}

function findElement(
  node: ReactNode,
  predicate: (element: ReactElement) => boolean
): ReactElement | undefined {
  if (!React.isValidElement(node)) return undefined;
  if (predicate(node)) return node;
  const children = (node.props as { children?: ReactNode }).children;
  for (const child of React.Children.toArray(children)) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return undefined;
}

function click(props: Partial<Props> = {}) {
  const tree = NativeInboxProcessingStatus({ ...base, ...props });
  const control = findElement(
    tree,
    element => typeof element.type === "function"
  );
  if (!control)
    throw new Error(
      "Expected the administrative control in the rendered component"
    );
  fixture.cursor = 0;
  const controlTree = (control.type as (props: unknown) => ReactElement)(
    control.props
  );
  const button = findElement(controlTree, element => element.type === "button");
  if (!button) throw new Error("Expected the read-only status button");
  (button.props as { onClick: () => void }).onClick();
}

beforeEach(() => {
  fixture.query.mockReset();
  fixture.refetch.mockReset().mockResolvedValue({});
  fixture.data = undefined;
  fixture.error = undefined;
  fixture.fetching = false;
  fixture.state = [];
  fixture.cursor = 0;
});

describe("native inbox processing presentation", () => {
  it.each([
    ["received", "Recibida", "tarea nueva"],
    ["in_validation", "En validación", "lease activo"],
    ["validated", "Validada", "no equivale a una firma ni aprobación humana"],
    [
      "requires_review",
      "Requiere revisión",
      "no necesariamente hay un fallo visual",
    ],
  ] as const)(
    "renders %s without deriving a human decision",
    (state, label, explanation) => {
      const html = render({ inboxProcessing: task(state) });
      expect(html).toContain(label);
      expect(html).toContain(explanation);
      expect(html).toContain("Fotos ≠ vasos únicos, entregas o ventas");
      expect(html).toContain("Intentos: 2");
      expect(html).toContain("no cambia la revisión manual");
      expect(fixture.refetch).not.toHaveBeenCalled();
    }
  );

  it("requires a task AND a readable image URL to label a photo received", () => {
    const noTask = render({ inboxProcessing: null });
    expect(noTask).toContain("Sin tarea de procesamiento");
    expect(noTask).not.toContain(">Recibida<");
    const noImage = render({ inboxProcessing: task("received"), imageUrl: "" });
    expect(noImage).toContain("Imagen pendiente");
    expect(noImage).not.toContain(">Recibida<");
  });

  it("keeps unknown size and ambiguous reason separate from visual rejection", () => {
    const html = render({
      inboxProcessing: {
        ...task("requires_review"),
        reason: "ambiguous evidence; size unknown",
      },
    });
    expect(html).toContain("ambiguous evidence; size unknown");
    expect(html).toContain("ni se descarta la foto");
    expect(html).not.toContain("Discarded");
  });

  it("renders retry timing reactively in the selected store's timezone", () => {
    const inboxProcessing = {
      ...task("received"),
      nextRetryAt: "2026-12-15T16:00:00Z",
    };
    expect(render({ inboxProcessing, timeZone: "America/Mazatlan" })).toContain(
      "9:00"
    );
    expect(
      render({ inboxProcessing, timeZone: "America/Los_Angeles" })
    ).toContain("8:00");
    expect(
      render({
        inboxProcessing: { ...inboxProcessing, nextRetryAt: "invalid" },
      })
    ).not.toContain("Próximo reintento");
  });

  it("does not render or instantiate the status query for a non-admin", () => {
    const html = render({ isAdmin: false, inboxProcessing: task("validated") });
    expect(html).not.toContain("Consultar estado del bloqueo");
    expect(fixture.query).not.toHaveBeenCalled();
    expect(fixture.refetch).not.toHaveBeenCalled();
  });
});

describe("administrative read-only fence status", () => {
  it("uses eventId only, never queries on render, and refetches only on the real button click", () => {
    const html = render();
    expect(html).toContain("Consultar estado del bloqueo");
    expect(html).toContain("sin consultar");
    expect(html).toContain("Solo lectura");
    expect(fixture.query).toHaveBeenCalledWith(
      { eventId: 1230061 },
      {
        enabled: false,
        retry: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        refetchInterval: false,
      }
    );
    expect(fixture.refetch).not.toHaveBeenCalled();
    click();
    expect(fixture.refetch).toHaveBeenCalledTimes(1);
  });

  it("does not display cached state before a new explicit consultation", () => {
    fixture.data = status("cancelled", { cancellationId: "cached-id" });
    expect(render()).toContain("sin consultar");
    expect(render()).not.toContain("cached-id");
    expect(fixture.refetch).not.toHaveBeenCalled();
  });

  it("shows held, its token, null cancellation ID, and backup not applicable", () => {
    fixture.data = status("held", { fenceToken: "fixture-held-token" });
    click();
    const html = render();
    expect(html).toContain("Bloqueo retenido (held)");
    expect(html).toContain("fixture-held-token");
    expect(html).toContain("cancellationId: <code>No registrado</code>");
    expect(html).toContain("Backup no aplicable (not_applicable)");
    expect(html).not.toContain("Bloqueo cancelado");
  });

  it("shows cancelled with cancellationId and readable verified backup separately", () => {
    fixture.data = status("cancelled", {
      cancellationId: "cancel-fixture-01",
      backup: { state: "readable_verified", sha256Verified: true },
    });
    click();
    const html = render();
    expect(html).toContain("Bloqueo cancelado (cancelled)");
    expect(html).toContain("cancel-fixture-01");
    expect(html).toContain("Backup legible y verificado");
    expect(html).toContain("SHA-256: verificado");
  });

  it.each(["released", "none", "not_legacy"] as const)(
    "renders explicit server result %s without implying cancellation",
    state => {
      fixture.data = status(state);
      click();
      const html = render();
      expect(html).toContain(`(${state})`);
      expect(html).not.toContain("Bloqueo cancelado");
    }
  );

  it.each(["unreadable", "absent", "not_applicable"] as const)(
    "renders backup %s only when explicitly returned",
    backupState => {
      fixture.data = status("held", { backup: { state: backupState } });
      click();
      expect(render()).toContain(`(${backupState})`);
    }
  );

  it("never says SHA-256 verified when its explicit verification flag is false", () => {
    fixture.data = status("cancelled", {
      backup: { state: "readable_verified", sha256Verified: false },
    });
    click();
    const html = render();
    expect(html).toContain("SHA-256 no verificado");
    expect(html).not.toContain("Backup legible y verificado");
  });

  it("renders unverifiable without inferring absence or cancellation", () => {
    fixture.data = status("unverifiable", { backup: { state: "unreadable" } });
    click();
    const html = render();
    expect(html).toContain("Estado del bloqueo no verificable");
    expect(html).toContain("No confirma ausencia ni cancelación");
    expect(html).toContain("Backup ilegible");
    expect(html).not.toContain("Sin bloqueo registrado");
  });

  it("preserves a verified cancelled marker and ID while a backup 403 remains unreadable", () => {
    fixture.data = status("cancelled", {
      cancellationId: "confirmed-marker-id",
      errorCode: "403",
      backup: { state: "unreadable" },
    });
    click();
    const html = render();
    expect(html).toContain("Verificación del respaldo incompleta");
    expect(html).toContain("403");
    expect(html).toContain("Backup ilegible");
    expect(html).not.toContain("Backup ausente");
    expect(html).toContain("Bloqueo cancelado");
    expect(html).toContain("confirmed-marker-id");
  });

  it("hides stale success during a transport error", () => {
    fixture.data = status("cancelled", { cancellationId: "stale-id" });
    fixture.error = { message: "Forbidden", data: { httpStatus: 403 } };
    click();
    const html = render();
    expect(html).toContain("Estado del bloqueo desconocido");
    expect(html).toContain("Backup: estado no verificable");
    expect(html).not.toContain("Bloqueo cancelado");
    expect(html).not.toContain("stale-id");
    expect(html).not.toContain("Backup ausente");
  });

  it("keeps no result and runtime unknown state unverified", () => {
    click();
    expect(render()).toContain("Estado del bloqueo desconocido");
    fixture.data = { ...status("none"), state: "unknown" };
    expect(render()).toContain("Estado del bloqueo desconocido");
    expect(render()).not.toContain("Sin bloqueo registrado");
  });

  it("disables the button during loading and does not show cached cancelled", () => {
    fixture.data = status("cancelled", { cancellationId: "stale-id" });
    fixture.fetching = true;
    fixture.state = [true, false];
    const html = render();
    expect(html).toMatch(/<button[^>]*disabled=""/);
    expect(html).toContain("Consultando estado del bloqueo…");
    expect(html).toContain('aria-busy="true"');
    expect(html).not.toContain("Bloqueo cancelado");
    click();
    expect(fixture.refetch).not.toHaveBeenCalled();
  });

  it("handles a rejected refetch conservatively", async () => {
    fixture.refetch.mockRejectedValue(new Error("Unavailable"));
    fixture.data = status("none");
    click();
    await Promise.resolve();
    const html = render();
    expect(html).toContain("Estado del bloqueo desconocido");
    expect(html).not.toContain("Sin bloqueo registrado");
  });

  it("keys the presentation by authenticated user, store, date and event while preserving existing review and private URLs", () => {
    const source = readFileSync(
      new URL("../pages/ManagerDashboard.tsx", import.meta.url),
      "utf8"
    );
    expect(source).toContain(
      "key={`${user?.id}:${storeContext.data?.id}:${selectedDate}:${event.id}`}"
    );
    expect(source).toContain(
      "inboxProcessing={(event as typeof event & { inboxProcessing?: NativeInboxProcessing | null }).inboxProcessing}"
    );
    expect(source).toContain("imageUrl={event.imageUrl}");
    expect(source).toContain("src={event.imageUrl}");
    expect(source).toContain(
      'const canReview = !nativeLabel && (status === "pending_review" || status === "approved_by_ai" || status === "discarded")'
    );
    expect(source).toContain(
      "disabled={reviewHandoffVisualMutation.isPending}"
    );
    const component = readFileSync(
      new URL("../components/NativeInboxProcessingStatus.tsx", import.meta.url),
      "utf8"
    );
    expect(component).not.toContain("useMutation");
    expect(component).not.toContain(".commit");
  });
});
