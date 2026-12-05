import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ preview: vi.fn(), commit: vi.fn() }));
vi.mock("@/lib/trpc", () => ({ trpc: { storeAdmin: {
  previewNativeHistoricalPhotoZoneRebind: { useMutation: () => ({ mutateAsync: calls.preview, isPending: false, data: undefined }) },
  commitNativeHistoricalPhotoZoneRebind: { useMutation: () => ({ mutateAsync: calls.commit, isPending: false, data: undefined }) },
} } }));
vi.mock("@/components/ui/button", () => ({ Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => React.createElement("button", props, children) }));
import { NativeHistoricalRepairPanel } from "@/components/NativeHistoricalRepairPanel";

describe("native repair administrative control", () => {
  it("renders an explicit empty selection and cannot commit before server preview", () => {
    const html = renderToStaticMarkup(React.createElement(NativeHistoricalRepairPanel));
    expect(html).toContain('aria-label="IDs de fotografías nativas a reparar"');
    expect(html).toContain("Preparar revisión segura — sin escrituras");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Reparar solo 0 vínculos elegibles<\/button>/);
    expect(html).toMatch(/<textarea[^>]*><\/textarea>/);
    expect(calls.preview).not.toHaveBeenCalled();
    expect(calls.commit).not.toHaveBeenCalled();
  });
  it("makes the preservation and separate-validation semantics visible", () => {
    const html = renderToStaticMarkup(React.createElement(NativeHistoricalRepairPanel));
    expect(html).toContain("No modifica fotografías, normalización, revisión humana, ventas ni conteos");
    expect(html).toContain("No aprueba automáticamente la evidencia");
  });
});
