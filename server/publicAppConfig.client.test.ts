import { afterEach, describe, expect, it, vi } from "vitest";
import { getLoginUrl } from "../client/src/const";

afterEach(() => vi.unstubAllGlobals());
describe("runtime OAuth public config integration", () => {
  it("uses runtime values and keeps exact frontend origin and requested date", () => {
    vi.stubGlobal("window", {
      location: { origin: "https://existing.example.test", pathname: "/dashboard", search: "?date=2026-12-08", hash: "" },
      __OJALA_PUBLIC_CONFIG__: { appId: "existing-public-client", oauthPortalUrl: "https://auth.example.test" },
    });
    const result = new URL(getLoginUrl());
    expect(result.origin).toBe("https://auth.example.test");
    expect(result.pathname).toBe("/app-auth");
    expect(result.searchParams.get("appId")).toBe("existing-public-client");
    expect(result.searchParams.get("redirectUri")).toBe("https://existing.example.test/api/oauth/callback");
    expect(JSON.parse(atob(result.searchParams.get("state")!))).toEqual({ origin: "https://existing.example.test", returnPath: "/dashboard?date=2026-12-08" });
  });
});
