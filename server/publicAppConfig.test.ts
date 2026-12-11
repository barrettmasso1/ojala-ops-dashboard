import { describe, expect, it } from "vitest";
import { publicAppConfig, registerPublicAppConfig } from "./publicAppConfig";

describe("public OAuth runtime configuration for migrated builds", () => {
  it("preserves legacy public values and exposes exactly two public keys", () => {
    const result = publicAppConfig({ VITE_APP_ID: "public-existing-client", VITE_OAUTH_PORTAL_URL: "https://auth.example.test",
      MANUS_PROJECT_ID: "canonical", MANUS_OAUTH_PORTAL_URL: "https://canonical.example.test",
      DATABASE_URL: "private-db", MANUS_API_KEY: "private-key", JWT_SECRET: "private-signing", FRIGATE_API_KEY: "private-camera" });
    expect(result).toEqual({ appId: "public-existing-client", oauthPortalUrl: "https://auth.example.test" });
    expect(JSON.stringify(result)).not.toContain("private-");
  });
  it("uses canonical public platform aliases when build values are absent", () => {
    expect(publicAppConfig({ MANUS_PROJECT_ID: "canonical", MANUS_OAUTH_PORTAL_URL: "https://auth.example.test" }))
      .toEqual({ appId: "canonical", oauthPortalUrl: "https://auth.example.test" });
    expect(publicAppConfig({})).toEqual({ appId: "", oauthPortalUrl: "" });
  });
  it("serves only a noncached script at an explicit API path", () => {
    let handler: any; let route: string | undefined;
    registerPublicAppConfig({ get(path: string, fn: any) { route = path; handler = fn; } } as any);
    const headers: Record<string, string> = {}; let text = ""; let mime = "";
    const res = { setHeader(k: string, v: string) { headers[k] = v; }, type(v: string) { mime = v; return res; }, send(v: string) { text = v; } };
    handler({}, res);
    expect(route).toBe("/api/app-public-config.js");
    expect(headers["Cache-Control"]).toBe("no-store");
    expect(mime).toBe("application/javascript");
    expect(text.startsWith("window.__OJALA_PUBLIC_CONFIG__=")).toBe(true);
    expect(Object.keys(JSON.parse(text.slice(text.indexOf("=") + 1, -1))).sort()).toEqual(["appId", "oauthPortalUrl"]);
  });
});
