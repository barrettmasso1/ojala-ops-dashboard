import { createHash } from "node:crypto";
import { z } from "zod";
import { ENV } from "./_core/env";
import { storageGetSignedUrl } from "./storage";
import { nativeLedgerCasPutUrl } from "./localCupLedgerStorage";

export const NATIVE_INBOX_SCHEDULE_PROTOCOL = "ojala_native_inbox_schedule_v1";
export const nativeInboxScheduleBindingSchema = z.object({
  protocol: z.literal(NATIVE_INBOX_SCHEDULE_PROTOCOL),
  taskUid: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  projectId: z.string().min(1).max(256),
  scope: z.literal("explicit_new_inbox_tasks_active_stores_only"),
  callbackPath: z.literal("/api/scheduled/native-inbox-analysis"),
  createdAt: z.iso.datetime(),
}).strict();
export type NativeInboxScheduleBinding = z.infer<typeof nativeInboxScheduleBindingSchema>;
export function nativeInboxScheduleBindingKey(taskUid: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(taskUid)) throw Error("native_schedule_identity_invalid");
  return `private/native-inbox-schedules/v1/${taskUid}.json`;
}
function strongEtag(value: string | null) { return Boolean(value && /^"[\x21\x23-\x7e\x80-\xff]+"$/.test(value)); }
export async function readNativeInboxScheduleBinding(taskUid: string): Promise<NativeInboxScheduleBinding | null> {
  const url = new URL(await storageGetSignedUrl(nativeInboxScheduleBindingKey(taskUid)));
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")
      || !(url.hostname.endsWith(".amazonaws.com") || url.hostname === "d36hbw14aib5lz.cloudfront.net")) throw Error("native_schedule_storage_untrusted");
  const r = await fetch(url, { method: "GET", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
    headers: { "Accept-Encoding": "identity", "Cache-Control": "no-cache, no-store, max-age=0" } });
  if (r.status === 404) return null;
  if (r.status !== 200 || !strongEtag(r.headers.get("etag")) || r.headers.get("content-encoding")) throw Error("native_schedule_binding_unreadable");
  if (Number(r.headers.get("content-length") ?? 0) > 16000 || !r.body) throw Error("native_schedule_binding_invalid");
  const reader = r.body.getReader(); const chunks: Uint8Array[] = []; let n = 0;
  try { while (true) { const p = await reader.read(); if (p.done) break; n += p.value.length;
    if (n > 16000) throw Error("native_schedule_binding_invalid"); chunks.push(p.value); } }
  finally { await reader.cancel().catch(() => {}); }
  const binding = nativeInboxScheduleBindingSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  if (binding.taskUid !== taskUid) throw Error("native_schedule_binding_mismatch");
  return binding;
}
/** Setup only, never invoked by receipt, status query or scheduled callback. */
export async function registerNativeInboxScheduleBinding(raw: NativeInboxScheduleBinding) {
  const binding = nativeInboxScheduleBindingSchema.parse(raw), text = JSON.stringify(binding);
  if (!ENV.forgeApiUrl || !ENV.forgeApiKey) throw Error("native_schedule_storage_unavailable");
  const p = new URL("v1/storage/presign/put", ENV.forgeApiUrl.replace(/\/+$/, "") + "/");
  p.searchParams.set("path", nativeInboxScheduleBindingKey(binding.taskUid));
  const r = await fetch(p, { headers: { Authorization: `Bearer ${ENV.forgeApiKey}` }, redirect: "error", signal: AbortSignal.timeout(15000) });
  if (r.status !== 200) throw Error("native_schedule_binding_create_unconfirmed");
  const signed = await r.json() as { url?: string }; if (!signed.url) throw Error("native_schedule_binding_create_unconfirmed");
  const put = await fetch(nativeLedgerCasPutUrl(signed.url), { method: "PUT", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", "If-None-Match": "*" }, body: text });
  if (put.status !== 200 || !strongEtag(put.headers.get("etag"))) throw Error("native_schedule_binding_create_unconfirmed");
  const read = await readNativeInboxScheduleBinding(binding.taskUid);
  if (!read || JSON.stringify(read) !== text) throw Error("native_schedule_binding_readback_unconfirmed");
  return { registered: true, taskUid: binding.taskUid, sha256: createHash("sha256").update(text).digest("hex") };
}
