import { createHash } from "node:crypto";
import { ENV } from "./_core/env";
import { nativeLedgerCasPutUrl } from "./localCupLedgerStorage";
import { storageGetSignedUrl } from "./storage";

const MAX_IMAGE_BYTES = 9 * 1024 * 1024;
const safeKey = (key: string) => /^native-evidence-inbox-images\/store-[1-9]\d*\/handoff\/[A-Za-z0-9_.-]+\.jpg$/.test(key);

/** Server-only readback: no image URLs, signatures or bytes leave this helper. */
export async function verifyNativeInboxImage(input: { key: string; imageSha256: string; maxBytes: number }) {
  if (!safeKey(input.key) || !/^[a-f0-9]{64}$/.test(input.imageSha256)
      || !Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1 || input.maxBytes > MAX_IMAGE_BYTES) {
    throw Error("inbox_image_readback_identity_invalid");
  }
  try {
    const url = new URL(await storageGetSignedUrl(input.key));
    if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")
        || !(url.hostname.endsWith(".amazonaws.com") || url.hostname === "d36hbw14aib5lz.cloudfront.net")) {
      throw Error("untrusted_image_storage_url");
    }
    const response = await fetch(url, { method: "GET", redirect: "error", cache: "no-store",
      headers: { "Accept-Encoding": "identity", "Cache-Control": "no-cache, no-store, max-age=0" },
      signal: AbortSignal.timeout(20000) });
    if (response.status !== 200 || !response.body || response.headers.get("content-encoding")
        || Number(response.headers.get("content-length") || 0) > input.maxBytes) throw Error("image_readback_unavailable");
    const reader = response.body.getReader(), hash = createHash("sha256");
    let bytes = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > input.maxBytes) throw Error("image_readback_oversize");
        hash.update(part.value);
      }
    } finally { await reader.cancel().catch(() => {}); }
    if (!bytes || hash.digest("hex") !== input.imageSha256) throw Error("image_readback_checksum_mismatch");
  } catch {
    throw Error("inbox_image_storage_readback_unconfirmed");
  }
}

/** A deterministic content-bound object; concurrent sends cannot overwrite it. */
export async function storeNativeInboxImage(input: {
  storeId: number; cupEventId: string; imageSha256: string; bytes: Buffer;
}): Promise<{ key: string }> {
  if (!Number.isSafeInteger(input.storeId) || input.storeId < 1
      || !/^[A-Za-z0-9_.-]{8,128}$/.test(input.cupEventId)
      || !/^[a-f0-9]{64}$/.test(input.imageSha256)
      || !Buffer.isBuffer(input.bytes) || input.bytes.length < 3 || input.bytes.length > MAX_IMAGE_BYTES
      || input.bytes[0] !== 0xff || input.bytes[1] !== 0xd8 || input.bytes[2] !== 0xff
      || createHash("sha256").update(input.bytes).digest("hex") !== input.imageSha256) {
    throw Error("inbox_image_storage_identity_invalid");
  }
  const key = `native-evidence-inbox-images/store-${input.storeId}/handoff/${input.cupEventId}-${input.imageSha256}.jpg`;
  try {
    if (!ENV.forgeApiUrl || !ENV.forgeApiKey) throw Error("storage_not_configured");
    const presignUrl = new URL("v1/storage/presign/put", ENV.forgeApiUrl.replace(/\/+$/, "") + "/");
    presignUrl.searchParams.set("path", key);
    const presign = await fetch(presignUrl, { headers: { Authorization: `Bearer ${ENV.forgeApiKey}` },
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000) });
    if (!presign.ok) throw Error("image_presign_unavailable");
    const data = await presign.json() as { url?: string };
    if (!data.url) throw Error("image_presign_missing");
    const response = await fetch(nativeLedgerCasPutUrl(data.url), { method: "PUT",
      headers: { "Content-Type": "image/jpeg", "If-None-Match": "*" },
      body: new Uint8Array(input.bytes), redirect: "error", signal: AbortSignal.timeout(20000) });
    // A conflict only permits readback, never overwrite or an input-only ACK.
    if (response.status !== 409 && response.status !== 412
        && (response.status !== 200 || !/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(response.headers.get("etag") || ""))) {
      throw Error("image_create_ack_unconfirmed");
    }
    await verifyNativeInboxImage({ key, imageSha256: input.imageSha256, maxBytes: input.bytes.length });
    return { key };
  } catch {
    throw Error("inbox_image_storage_persistence_unconfirmed");
  }
}
