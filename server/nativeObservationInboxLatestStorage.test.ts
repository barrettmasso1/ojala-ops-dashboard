import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformNativeObservationInboxLatestStore, LOCAL_LEDGER_READ_HOST } from "./localCupLedgerStorage";
const storage = vi.hoisted(() => ({ storageGetSignedUrl: vi.fn() }));
vi.mock("./storage", () => storage);
vi.mock("./_core/env", () => ({ ENV: { forgeApiUrl: "https://forge.test", forgeApiKey: "fixture-only" } }));
const device = "00000000-0000-4000-8000-000000000001";
const key = `private/native-observation-inbox-latest/v1/store-1/${device}/2026-01-20.json`;
const readUrl = `https://${LOCAL_LEDGER_READ_HOST}/fixture/index.json?X-Amz-Signature=fixture`;
function putUrl() {
  const url = new URL("https://fixture-bucket.s3.us-west-2.amazonaws.com/fixture/index.json");
  for (const [name, value] of Object.entries({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": "FIXTURE/20261206/us-west-2/s3/aws4_request",
    "X-Amz-SignedHeaders": "host", "X-Amz-Date": "20261206T010000Z", "X-Amz-Expires": "300", "X-Amz-Signature": "a".repeat(64),
  })) url.searchParams.set(name, value);
  return url.toString();
}
beforeEach(() => {
  storage.storageGetSignedUrl.mockReset(); storage.storageGetSignedUrl.mockResolvedValue(readUrl);
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("unmocked_network_forbidden"); }));
});
afterEach(() => vi.unstubAllGlobals());
describe("private latest-inbox storage authorization and native CAS", () => {
  it("reads only the private index with the existing authorized no-store GET", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("index", { status: 200, headers: { etag: '"v1"' } }));
    await expect(new PlatformNativeObservationInboxLatestStore(1).read(key)).resolves.toEqual({ text: "index", etag: '"v1"' });
    expect(storage.storageGetSignedUrl).toHaveBeenCalledWith(key);
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toBe(readUrl);
    expect(vi.mocked(fetch).mock.calls[0][1]).toMatchObject({ method: "GET", cache: "no-store", redirect: "error" });
  });
  it.each([
    key.replace("store-1", "store-2"), key.replace("private/", "public/"), key.replace("private/", ""),
    `local-cup-ledger/v1/store-1/${device}/2026-01-20.json`,
    `native-evidence-inbox/v1/store-1/${device}/2026-01-20/revision-1.json`,
  ])("rejects foreign tenants or namespaces before any I/O: %s", async (other) => {
    const index = new PlatformNativeObservationInboxLatestStore(1);
    await expect(index.read(other)).rejects.toThrow();
    await expect(index.compareAndPut(other, "{}", null)).rejects.toThrow();
    expect(storage.storageGetSignedUrl).not.toHaveBeenCalled(); expect(fetch).not.toHaveBeenCalled();
  });
  it("does not turn AccessDenied into index absence", async () => {
    vi.mocked(fetch).mockResolvedValue(new Response("AccessDenied", { status: 403 }));
    await expect(new PlatformNativeObservationInboxLatestStore(1).read(key)).rejects.toMatchObject({ stage: "object_get", status: 403 });
  });
  it.each([null, '"previous"'])("uses S3 conditional CAS for expected ETag %s", async (expectedEtag) => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ url: putUrl() }))
      .mockResolvedValueOnce(new Response("", { status: 200, headers: { etag: '"next"' } }));
    await new PlatformNativeObservationInboxLatestStore(1).compareAndPut(key, "{}", expectedEtag);
    const [url, options] = vi.mocked(fetch).mock.calls[1];
    expect(new URL(String(url)).hostname).toBe("fixture-bucket.s3.us-west-2.amazonaws.com");
    expect(options).toMatchObject({ method: "PUT", redirect: "error", body: "{}", headers: {
      "Content-Type": "application/json", [expectedEtag ? "If-Match" : "If-None-Match"]: expectedEtag ?? "*",
    } });
  });
  it("rejects a CDN PUT rather than weakening native CAS", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ url: readUrl }));
    await expect(new PlatformNativeObservationInboxLatestStore(1).compareAndPut(key, "{}", null)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
