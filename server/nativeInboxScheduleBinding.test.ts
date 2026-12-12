import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("./_core/env", () => ({ ENV: { forgeApiUrl: "https://fixture.invalid/", forgeApiKey: "fixture-only-no-real-key" } }));
vi.mock("./storage", () => ({ storageGetSignedUrl: vi.fn(async (key: string) => `https://fixture.s3.us-east-1.amazonaws.com/${key}`) }));
import { NATIVE_INBOX_SCHEDULE_PROTOCOL, readNativeInboxScheduleBinding, registerNativeInboxScheduleBinding } from "./nativeInboxScheduleBinding";
const binding = { protocol: NATIVE_INBOX_SCHEDULE_PROTOCOL, taskUid: "isolated-schedule", projectId: "isolated-project",
  scope: "explicit_new_inbox_tasks_active_stores_only" as const, callbackPath: "/api/scheduled/native-inbox-analysis" as const, createdAt: "2026-07-18T22:04:00.000Z" } as const;
function signedPut() { const u = new URL("https://fixture.s3.us-east-1.amazonaws.com/object");
  Object.entries({ "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": "fixture/20260718/us-east-1/s3/aws4_request", "X-Amz-SignedHeaders": "host", "X-Amz-Expires": "300", "X-Amz-Date": "20260718T220300Z", "X-Amz-Signature": "f".repeat(64) }).forEach(([k,v]) => u.searchParams.set(k,v)); return u.toString(); }
afterEach(() => vi.unstubAllGlobals());
describe("immutable private schedule business registration", () => {
  it("creates conditionally and confirms exact GET readback before reporting registration", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ url: signedPut() })))
      .mockResolvedValueOnce(new Response("", { headers: { ETag: '"fixture"' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(binding), { headers: { ETag: '"fixture"' } }));
    vi.stubGlobal("fetch", request); expect(await registerNativeInboxScheduleBinding(binding)).toMatchObject({ registered: true, taskUid: binding.taskUid });
    expect(request.mock.calls).toHaveLength(3); expect(request.mock.calls[1][1].headers["If-None-Match"]).toBe("*");
  });
  it.each([403,500])("keeps HTTP %s storage unreadable, not absent", async status => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("AccessDenied", { status })));
    await expect(readNativeInboxScheduleBinding(binding.taskUid)).rejects.toThrow("binding_unreadable");
  });
  it("returns absent only on an explicit 404 and rejects mismatched task identity", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...binding, taskUid: "other" }), { headers: { ETag: '"fixture"' } }));
    vi.stubGlobal("fetch", request); expect(await readNativeInboxScheduleBinding(binding.taskUid)).toBeNull();
    await expect(readNativeInboxScheduleBinding(binding.taskUid)).rejects.toThrow("binding_mismatch");
  });
  it("does not retry uncertain conditional creation or fabricate registration", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ url: signedPut() })))
      .mockResolvedValueOnce(new Response("", { status: 412 }));
    vi.stubGlobal("fetch", request); await expect(registerNativeInboxScheduleBinding(binding)).rejects.toThrow("create_unconfirmed"); expect(request).toHaveBeenCalledTimes(2);
  });
  it("rejects wrong readback contents despite valid HTTP and ETag", async () => {
    const request = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ url: signedPut() })))
      .mockResolvedValueOnce(new Response("", { headers: { ETag: '"fixture"' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ...binding, projectId: "other" }), { headers: { ETag: '"fixture"' } }));
    vi.stubGlobal("fetch", request); await expect(registerNativeInboxScheduleBinding(binding)).rejects.toThrow("readback_unconfirmed");
  });
});
