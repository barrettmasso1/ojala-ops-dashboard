import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { PlatformNativeFenceCancellationBackupStore, LedgerConflict } from "./localCupLedgerStorage";
import { isPrivateLocalLedgerKey, registerStorageProxy } from "./_core/storageProxy";
const fixture = vi.hoisted(() => ({ forgeApiUrl: "https://forge.fixture.invalid", forgeApiKey: "synthetic-test-key", signed: vi.fn() }));
vi.mock("./_core/env", () => ({ ENV: fixture }));
vi.mock("./storage", () => ({ storageGetSignedUrl: fixture.signed }));
const key = "private/native-fence-cancellations/v1/store-1/2b3ba9ce-c036-4f96-bd8e-fde21a6f0824/" + "a".repeat(64) + ".json";
function signed(host = "fixture-bucket.s3.us-west-2.amazonaws.com") {
  const u = new URL(`https://${host}/fixture/backup.json`);
  u.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256"); u.searchParams.set("X-Amz-Credential", "FIXTURE/20261211/us-west-2/s3/aws4_request");
  u.searchParams.set("X-Amz-SignedHeaders", "host"); u.searchParams.set("X-Amz-Date", "20261211T010000Z");
  u.searchParams.set("X-Amz-Expires", "300"); u.searchParams.set("X-Amz-Signature", "a".repeat(64)); return u.toString();
}
beforeEach(() => { fixture.signed.mockReset(); vi.stubGlobal("fetch", vi.fn(() => { throw Error("unmocked_network_forbidden"); })); });
afterEach(() => vi.unstubAllGlobals());
describe("private immutable cancellation backup adapter (mocked HTTP only)", () => {
  it("limits adapter to tenant1, private namespace, conditional CREATE only", async () => {
    expect(() => new PlatformNativeFenceCancellationBackupStore(2)).toThrow("tenant_not_allowed");
    const store = new PlatformNativeFenceCancellationBackupStore(1);
    for (const invalid of [key.replace("store-1", "store-2"), key.replace("private/", ""), "local-cup-ledger/v1/x", key.replace("v1/", "v1/../")]) {
      await expect(store.read(invalid)).rejects.toThrow(); await expect(store.compareAndPut(invalid, "{}", null)).rejects.toThrow();
    }
    await expect(store.compareAndPut(key, "{}", '"old"')).rejects.toThrow("immutable");
    expect(fetch).not.toHaveBeenCalled(); expect(fixture.signed).not.toHaveBeenCalled();
  });
  it("private namespace PUT goes direct to S3 with If-None-Match:* and strong 200 ACK", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ url: signed() }), { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: 200, headers: { etag: '"backup"' } }));
    await new PlatformNativeFenceCancellationBackupStore(1).compareAndPut(key, "exact backup", null);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toBe(signed());
    expect(vi.mocked(fetch).mock.calls[1][1]).toMatchObject({ method: "PUT", body: "exact backup", headers: { "If-None-Match": "*" } });
  });
  it.each([ [200, {}], [200, { etag: 'W/"weak"' }], [201, { etag: '"strong"' }] ])("rejects bad ACK %s %j without retry", async (status, headers) => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ url: signed() }), { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: status as number, headers: headers as Record<string, string> }));
    await expect(new PlatformNativeFenceCancellationBackupStore(1).compareAndPut(key, "{}", null)).rejects.toThrow("ack_unconfirmed"); expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("rejects AWS proxy destination for private namespace before PUT", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ url: signed("execute-api.us-west-2.amazonaws.com") }), { status: 200 }));
    await expect(new PlatformNativeFenceCancellationBackupStore(1).compareAndPut(key, "{}", null)).rejects.toThrow("destination_unavailable"); expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("existing backup creates conflict; never overwrites", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ url: signed() }), { status: 200 }))
      .mockResolvedValueOnce(new Response("", { status: 412 }));
    await expect(new PlatformNativeFenceCancellationBackupStore(1).compareAndPut(key, "{}", null)).rejects.toBeInstanceOf(LedgerConflict);
  });
  it.each([key, "/" + key, "%2570rivate/native-fence-cancellations/v1/x", "x/../" + key, key.replaceAll("/", "\\")])("public proxy blocks %s before signing", async path => {
    expect(isPrivateLocalLedgerKey(path)).toBe(true);
    let handler: any;
    registerStorageProxy({ get: (_: string, fn: any) => { handler = fn; } } as any);
    const res: any = { status: vi.fn(() => res), send: vi.fn(() => res) };
    await handler({ params: { 0: path } }, res);
    expect(res.status).toHaveBeenCalledWith(404); expect(fetch).not.toHaveBeenCalled(); expect(fixture.signed).not.toHaveBeenCalled();
  });
});
