import type { Express } from "express";

/** Only public OAuth client metadata. Never serialize the process environment. */
export function publicAppConfig(env: NodeJS.ProcessEnv) {
  return {
    appId: env.VITE_APP_ID || env.MANUS_PROJECT_ID || "",
    oauthPortalUrl: env.VITE_OAUTH_PORTAL_URL || env.MANUS_OAUTH_PORTAL_URL || "",
  };
}

export function registerPublicAppConfig(app: Express) {
  app.get("/api/app-public-config.js", (_req, res) => {
    const config = JSON.stringify(publicAppConfig(process.env)).replace(/</g, "\\u003c");
    res.setHeader("Cache-Control", "no-store");
    res.type("application/javascript").send(`window.__OJALA_PUBLIC_CONFIG__=${config};`);
  });
}
