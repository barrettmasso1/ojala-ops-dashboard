import type { Express } from "express";
import { parse } from "cookie";
import { jwtVerify } from "jose";
import { readNativeInboxScheduleBinding, type NativeInboxScheduleBinding } from "./nativeInboxScheduleBinding";
import { runNativeInboxAnalysisCycle } from "./nativeInboxAnalysisDb";

export type NativeScheduleEnvironment = { secret: string; projectId: string; oauthApiUrl: string };
export async function resolveNativeInboxScheduleIdentity(token: string, env: NativeScheduleEnvironment, request: typeof fetch = fetch) {
  if (!env.secret || !env.projectId || !env.oauthApiUrl || !token || token.length > 12000) throw Error("native_schedule_auth_unavailable");
  const { payload } = await jwtVerify(token, new TextEncoder().encode(env.secret), { algorithms: ["HS256"], requiredClaims: ["exp"] });
  if (payload.appId !== env.projectId || typeof payload.openId !== "string" || !payload.openId.startsWith("cron_")) throw Error("native_schedule_unauthorized");
  const url = new URL("webdev.v1.WebDevAuthPublicService/GetUserInfoWithJwt", env.oauthApiUrl.replace(/\/+$/, "") + "/");
  const r = await request(url, { method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jwt_token: token, project_id: env.projectId }), signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw Error("native_schedule_identity_unavailable");
  const identity = await r.json() as { openId?: string; projectId?: string; taskUid?: string };
  if (identity.openId !== payload.openId || identity.projectId !== env.projectId
      || typeof identity.taskUid !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(identity.taskUid)) throw Error("native_schedule_identity_mismatch");
  return { taskUid: identity.taskUid, projectId: env.projectId };
}
export type NativeInboxScheduledDeps = {
  authenticate(token: string): Promise<{ taskUid: string; projectId: string }>;
  readBinding(taskUid: string): Promise<NativeInboxScheduleBinding | null>;
  run(): Promise<unknown>;
};
export function registerNativeInboxScheduled(app: Express, deps: NativeInboxScheduledDeps = {
  authenticate: token => resolveNativeInboxScheduleIdentity(token, {
    secret: process.env.MANUS_JWT_SECRET ?? "", projectId: process.env.MANUS_PROJECT_ID ?? "",
    oauthApiUrl: process.env.MANUS_OAUTH_API_URL ?? "",
  }),
  readBinding: readNativeInboxScheduleBinding,
  run: () => runNativeInboxAnalysisCycle(),
}) {
  app.post("/api/scheduled/native-inbox-analysis", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    let identity: { taskUid: string; projectId: string };
    try { identity = await deps.authenticate(parse(req.headers.cookie ?? "").app_session_id ?? ""); }
    catch { res.status(401).json({ error: "native_schedule_unauthorized" }); return; }
    try {
      const binding = await deps.readBinding(identity.taskUid);
      if (!binding || binding.projectId !== identity.projectId || binding.taskUid !== identity.taskUid
          || binding.scope !== "explicit_new_inbox_tasks_active_stores_only" || binding.callbackPath !== "/api/scheduled/native-inbox-analysis") {
        res.status(403).json({ error: "native_schedule_not_registered" }); return;
      }
      // Body identifiers never select a store, event, schedule or evidence row.
      const result = await deps.run();
      res.status(200).json({ success: true, result, createsPhysicalCounts: false, legacyFinalizationInvoked: false });
    } catch { res.status(503).json({ error: "native_schedule_cycle_unavailable", evidencePreserved: true }); }
  });
}
