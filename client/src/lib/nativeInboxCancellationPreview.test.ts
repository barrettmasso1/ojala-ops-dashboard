import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ requested: false, fetching: false, error: null as unknown, data: undefined as unknown,
  query: vi.fn(), refetch: vi.fn(async () => ({})) }));
vi.mock("react", async original => ({ ...(await original<typeof import("react")>()),
  useState: () => [fixture.requested, (v: boolean) => { fixture.requested = v; }] }));
vi.mock("@/lib/trpc", () => ({ trpc: { nativeFenceCancellation: { previewAdditionalEvent: { useQuery: (...a: unknown[]) => {
  fixture.query(...a); return { data: fixture.data, error: fixture.error, isFetching: fixture.fetching, refetch: fixture.refetch }; } } } } }));
import { NativeInboxCancellationPreview } from "@/components/NativeInboxCancellationPreview";
beforeEach(() => { fixture.requested = false; fixture.fetching = false; fixture.data = undefined; fixture.error = null; fixture.query.mockClear(); fixture.refetch.mockClear(); });
const render = () => renderToStaticMarkup(React.createElement(NativeInboxCancellationPreview));
function click() { const tree = NativeInboxCancellationPreview(); const children = (tree.props as {children: React.ReactNode[]}).children;
  const button = children.find(c => React.isValidElement(c) && c.type === "button") as React.ReactElement<{onClick: () => void}>; button.props.onClick(); }
describe("individual preparation 1230061 only", () => {
  it("never fetches on render, binds only literal event and offers no execute button", () => {
    const html = render(); expect(fixture.query).toHaveBeenCalledWith({eventId:1230061}, expect.objectContaining({enabled:false,retry:false}));
    expect(fixture.refetch).not.toHaveBeenCalled(); expect(html).toContain("Solo preparación y lectura"); expect(html.match(/<button/g)).toHaveLength(1);
  });
  it("executes only refetch on explicit preview click", () => { click(); expect(fixture.refetch).toHaveBeenCalledOnce(); expect(fixture.requested).toBe(true); });
  it("shows fresh exact token/date and blocked execution only after consultation", () => {
    fixture.data = { commitInput: {eventId:1230061,businessDate:"2026-12-10",token:"fixture-exact-token"}, draftExecuteAllowed:false, commitBlocked:true };
    expect(render()).not.toContain("fixture-exact-token"); click(); const html=render(); expect(html).toContain("fixture-exact-token"); expect(html).toContain("Ejecución bloqueada");
  });
  it("hides stale token on transport error or loading without claiming cancellation", () => {
    fixture.requested=true;fixture.data={commitInput:{eventId:1230061,businessDate:"2026-12-10",token:"stale-token"}};
    fixture.error=Error("403"); expect(render()).not.toContain("stale-token"); expect(render()).toContain("No se pudo verificar");
    fixture.error=null;fixture.fetching=true;expect(render()).not.toContain("stale-token");
  });
});
