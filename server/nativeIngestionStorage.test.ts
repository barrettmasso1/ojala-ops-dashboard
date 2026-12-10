import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { PlatformNativeEvidenceInboxStore, LedgerConflict } from "./localCupLedgerStorage";
import { storeNativeInboxImage, verifyNativeInboxImage } from "./nativeInboxImageStorage";
import { isPrivateLocalLedgerKey } from "./_core/storageProxy";

const storage = vi.hoisted(() => ({ storageGetSignedUrl: vi.fn() }));
vi.mock("./storage", () => storage);
vi.mock("./_core/env", () => ({ ENV: { forgeApiUrl: "https://forge.test", forgeApiKey: "fixture-only" } }));
const device = "00000000-0000-4000-8000-000000000001";
const key = `native-evidence-inbox/v1/store-1/${device}/2026-07-18/revision-2.json`;
const image = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 4]);
const sha = createHash("sha256").update(image).digest("hex");
const imageKey = `native-evidence-inbox-images/store-1/handoff/fixture-event-01-${sha}.jpg`;
function signedPut(path = key) {
  const u = new URL(`https://fixture.s3.us-west-2.amazonaws.com/${path}`);
  const query = { "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": "FIXTURE/20261210/us-west-2/s3/aws4_request",
    "X-Amz-SignedHeaders": "host", "X-Amz-Date": "20261210T010000Z", "X-Amz-Expires": "300", "X-Amz-Signature": "a".repeat(64) };
  for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
  return u.toString();
}
const response = (status: number, body: string | Uint8Array = "", headers = {}) => new Response(body, { status, headers });
const presign = (path = key) => response(200, JSON.stringify({ url: signedPut(path) }));
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("unmocked_network_forbidden"); }));
  storage.storageGetSignedUrl.mockReset();
  storage.storageGetSignedUrl.mockResolvedValue("https://d36hbw14aib5lz.cloudfront.net/fixture/private.jpg");
});
afterEach(() => vi.unstubAllGlobals());

describe("production inbox document adapter", () => {
  it("uses origin conditional create, never filesystem or ordinary upload", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(presign()).mockResolvedValueOnce(response(200, "", { etag: '"strong"' }));
    await new PlatformNativeEvidenceInboxStore(1).compareAndPut(key, "{}", null);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toBe(signedPut());
    expect(vi.mocked(fetch).mock.calls[1][1]).toMatchObject({ method: "PUT", redirect: "error", headers: { "If-None-Match": "*" } });
  });
  it.each([key.replace("store-1", "store-2"), `local-cup-ledger/v1/store-1/${device}/2026-07-18.json`, key.replace("revision-2", "../revision-2")])("rejects tenant/prefix/traversal %s before signing", async path => {
    await expect(new PlatformNativeEvidenceInboxStore(1).read(path)).rejects.toThrow();
    await expect(new PlatformNativeEvidenceInboxStore(1).compareAndPut(path, "{}", null)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled(); expect(storage.storageGetSignedUrl).not.toHaveBeenCalled();
  });
  it("forbids revision updates even with an ETag", async () => {
    await expect(new PlatformNativeEvidenceInboxStore(1).compareAndPut(key, "new", '"old"')).rejects.toThrow("immutable");
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([[201, '"v1"'], [202, '"v1"'], [200, null], [200, 'W/"v1"']])("rejects unconfirmed origin ACK %s/%s", async (status, etag) => {
    vi.mocked(fetch).mockResolvedValueOnce(presign()).mockResolvedValueOnce(response(status as number, "", etag ? { etag } : {}));
    await expect(new PlatformNativeEvidenceInboxStore(1).compareAndPut(key, "{}", null)).rejects.toThrow("ack_unconfirmed");
  });
  it.each([409, 412])("retains origin conflict %s as conflict, not receipt", async status => {
    vi.mocked(fetch).mockResolvedValueOnce(presign()).mockResolvedValueOnce(response(status));
    await expect(new PlatformNativeEvidenceInboxStore(1).compareAndPut(key, "{}", null)).rejects.toBeInstanceOf(LedgerConflict);
  });
  it("rejects an AWS proxy/non-S3 presign without dispatching PUT", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response(200, JSON.stringify({ url: "https://service.execute-api.us-west-2.amazonaws.com/proxy" })));
    await expect(new PlatformNativeEvidenceInboxStore(1).compareAndPut(key, "{}", null)).rejects.toThrow("destination_unavailable");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it("reads only its own private revision with strong ETag and no-store", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response(200, "{}", { etag: '"v1"' }));
    await expect(new PlatformNativeEvidenceInboxStore(1).read(key)).resolves.toEqual({ text: "{}", etag: '"v1"' });
    expect(storage.storageGetSignedUrl).toHaveBeenCalledWith(key);
    expect(vi.mocked(fetch).mock.calls[0][1]).toMatchObject({ cache: "no-store", redirect: "error" });
  });
});

describe("production inbox image persistence", () => {
  const input = () => ({ storeId: 1, cupEventId: "fixture-event-01", imageSha256: sha, bytes: image });
  it.each([200, 409, 412])("requires exact SHA256 readback after create status %s", async status => {
    vi.mocked(fetch).mockResolvedValueOnce(presign(imageKey))
      .mockResolvedValueOnce(response(status, "", { etag: '"strong"' }))
      .mockResolvedValueOnce(response(200, image));
    await expect(storeNativeInboxImage(input())).resolves.toEqual({ key: imageKey });
    expect(vi.mocked(fetch).mock.calls[1][1]).toMatchObject({ headers: { "If-None-Match": "*", "Content-Type": "image/jpeg" }, redirect: "error" });
    expect(storage.storageGetSignedUrl).toHaveBeenCalledWith(imageKey);
    expect(vi.mocked(fetch).mock.calls[2][1]).toMatchObject({ method: "GET", cache: "no-store", redirect: "error" });
  });
  it("does not confirm different bytes at an existing image key", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(presign(imageKey)).mockResolvedValueOnce(response(412)).mockResolvedValueOnce(response(200, Buffer.from([1, 2, 3])));
    await expect(storeNativeInboxImage(input())).rejects.toThrow("persistence_unconfirmed");
  });
  it.each([201, 202, 403, 500])("never attaches an unconfirmed image PUT %s", async status => {
    vi.mocked(fetch).mockResolvedValueOnce(presign(imageKey)).mockResolvedValueOnce(response(status, "", { etag: '"strong"' }));
    await expect(storeNativeInboxImage(input())).rejects.toThrow("persistence_unconfirmed");
    expect(storage.storageGetSignedUrl).not.toHaveBeenCalled();
  });
  it("rejects a weak successful PUT ACK", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(presign(imageKey)).mockResolvedValueOnce(response(200, "", { etag: 'W/"weak"' }));
    await expect(storeNativeInboxImage(input())).rejects.toThrow("persistence_unconfirmed");
  });
  it("checks input checksum before asking for a signed URL", async () => {
    await expect(storeNativeInboxImage({ ...input(), imageSha256: "f".repeat(64) })).rejects.toThrow("identity_invalid");
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([403, 404, 500])("readback HTTP %s remains an error, not persisted", async status => {
    vi.mocked(fetch).mockResolvedValueOnce(response(status));
    await expect(verifyNativeInboxImage({ key: imageKey, imageSha256: sha, maxBytes: image.length })).rejects.toThrow("unconfirmed");
  });
  it.each(["http://d36hbw14aib5lz.cloudfront.net/image", "https://evil.example/image", "https://user@bucket.s3.amazonaws.com/image"]) ("does not read an untrusted image URL %s", async url => {
    storage.storageGetSignedUrl.mockResolvedValueOnce(url);
    await expect(verifyNativeInboxImage({ key: imageKey, imageSha256: sha, maxBytes: image.length })).rejects.toThrow("unconfirmed");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("bounds actual streamed bytes and rejects transforms", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(response(200, Buffer.concat([image, image])));
    await expect(verifyNativeInboxImage({ key: imageKey, imageSha256: sha, maxBytes: image.length })).rejects.toThrow("unconfirmed");
    vi.mocked(fetch).mockResolvedValueOnce(response(200, image, { "content-encoding": "br" }));
    await expect(verifyNativeInboxImage({ key: imageKey, imageSha256: sha, maxBytes: image.length })).rejects.toThrow("unconfirmed");
  });
  it("blocks direct public signing of new documents and image keys, including encodings", () => {
    for (const path of [key, imageKey, encodeURIComponent(key), encodeURIComponent(encodeURIComponent(imageKey))]) expect(isPrivateLocalLedgerKey(path)).toBe(true);
    expect(isPrivateLocalLedgerKey("unrelated/public-logo.png")).toBe(false);
  });
});
