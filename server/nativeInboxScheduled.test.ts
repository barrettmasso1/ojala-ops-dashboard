import express from "express";
import { SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerNativeInboxScheduled, resolveNativeInboxScheduleIdentity, type NativeInboxScheduledDeps } from "./nativeInboxScheduled";
import { NATIVE_INBOX_SCHEDULE_PROTOCOL, nativeInboxScheduleBindingKey, nativeInboxScheduleBindingSchema } from "./nativeInboxScheduleBinding";
import type { Server } from "node:http";
const servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map(s => new Promise<void>(r => s.close(() => r())))); vi.restoreAllMocks(); });
const binding = { protocol: NATIVE_INBOX_SCHEDULE_PROTOCOL, taskUid: "fixture-schedule-001", projectId: "fixture-project",
  scope: "explicit_new_inbox_tasks_active_stores_only" as const, callbackPath: "/api/scheduled/native-inbox-analysis" as const,
  createdAt: "2026-07-18T22:04:00.000Z" } as const;
async function fixture(deps: NativeInboxScheduledDeps) {
  const app = express(); app.use(express.json()); registerNativeInboxScheduled(app, deps);
  const s = app.listen(0, "127.0.0.1"); servers.push(s);
  await new Promise<void>(r => s.once("listening", r));
  const a = s.address(); if (!a || typeof a === "string") throw Error("fixture port");
  return (body: unknown = {}, cookie = "app_session_id=fixture-ticket") => fetch(`http://127.0.0.1:${a.port}${binding.callbackPath}`, {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: JSON.stringify(body) });
}
function deps(): NativeInboxScheduledDeps {
  return { authenticate: vi.fn(async () => ({ taskUid: binding.taskUid, projectId: binding.projectId })),
    readBinding: vi.fn(async () => binding), run: vi.fn(async () => ({ scanned: 2, processed: 2 })) };
}
describe("published native inbox scheduled callback", () => {
  it("resolves registered schedule identity and ignores body store/event selectors", async () => {
    const d = deps(), post = await fixture(d);
    const r = await post({ storeId: 999, eventId: 1230061, taskUid: "other" });
    expect(r.status).toBe(200); expect(d.readBinding).toHaveBeenCalledWith(binding.taskUid);
    expect(d.run).toHaveBeenCalledWith();
    expect(await r.json()).toMatchObject({ success: true, createsPhysicalCounts: false, legacyFinalizationInvoked: false });
  });
  it("rejects absent/invalid authorization before accessing storage or SQL", async () => {
    const d = deps(); d.authenticate = vi.fn(async () => { throw Error("invalid"); });
    const r = await (await fixture(d))({}, ""); expect(r.status).toBe(401);
    expect(d.readBinding).not.toHaveBeenCalled(); expect(d.run).not.toHaveBeenCalled();
  });
  it.each([null, { ...binding, projectId: "other" }, { ...binding, taskUid: "other" }])("fails closed without matching durable registration %#", async b => {
    const d = deps(); d.readBinding = vi.fn(async () => b);
    expect((await (await fixture(d))()).status).toBe(403); expect(d.run).not.toHaveBeenCalled();
  });
  it("keeps unreadable registration distinct from absence and preserves queue on retryable failure", async () => {
    const d = deps(); d.readBinding = vi.fn(async () => { throw Error("AccessDenied"); });
    const r = await (await fixture(d))(); expect(r.status).toBe(503); expect(d.run).not.toHaveBeenCalled();
    expect(await r.text()).not.toContain("AccessDenied");
  });
});
const env = { secret: "isolated-fixture-signing-key-not-production", projectId: binding.projectId, oauthApiUrl: "https://fixture.invalid/" };
async function ticket(claims: object = {}, exp = Math.floor(Date.now() / 1000) + 60) {
  return new SignJWT({ openId: "cron_fixture", appId: env.projectId, ...claims }).setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(exp).sign(new TextEncoder().encode(env.secret));
}
describe("platform cron ticket verification with fixture key only", () => {
  it("verifies signature/project/expiry and introspects actual taskUid", async () => {
    const t = await ticket(), request = vi.fn(async () => new Response(JSON.stringify({ openId: "cron_fixture", projectId: env.projectId, taskUid: binding.taskUid })));
    expect(await resolveNativeInboxScheduleIdentity(t, env, request as typeof fetch)).toEqual({ taskUid: binding.taskUid, projectId: env.projectId });
    expect(JSON.parse((request.mock.calls[0] as unknown as [URL, RequestInit])[1].body as string)).toEqual({ jwt_token: t, project_id: env.projectId });
  });
  it.each([{ appId: "other" }, { openId: "real-human" }])("rejects non-cron or other project before introspection %#", async claims => {
    const request = vi.fn(); await expect(resolveNativeInboxScheduleIdentity(await ticket(claims), env, request)).rejects.toThrow(); expect(request).not.toHaveBeenCalled();
  });
  it("rejects expired tickets and mismatched introspection identities", async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ openId: "different", projectId: env.projectId, taskUid: binding.taskUid })));
    await expect(resolveNativeInboxScheduleIdentity(await ticket({}, 1), env, request as typeof fetch)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    await expect(resolveNativeInboxScheduleIdentity(await ticket(), env, request as typeof fetch)).rejects.toThrow("identity_mismatch");
  });
  it("validates exact private registration namespace and refuses extra/body-supplied fields", () => {
    expect(nativeInboxScheduleBindingKey(binding.taskUid)).toBe("private/native-inbox-schedules/v1/fixture-schedule-001.json");
    expect(() => nativeInboxScheduleBindingKey("../../other")).toThrow();
    expect(nativeInboxScheduleBindingSchema.safeParse({ ...binding, storeId: 1 }).success).toBe(false);
  });
});
