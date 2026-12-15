import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashText, LOCAL_LEDGER_PROTOCOL, type LocalObservation } from "./localCupLedger";
import { LedgerConflict, LedgerStorageError, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";
import { ingestNativeObservationInbox, nativeObservationInboxKey, readNativeObservationInboxSnapshot } from "./nativeObservationInbox";
import {
  confirmedObservationInboxLatestKey,
  confirmedObservationInboxLatestSchema,
  NATIVE_OBSERVATION_INBOX_LATEST_PROTOCOL,
  readLatestConfirmedObservationInbox,
  registerConfirmedObservationInboxLatest,
  type ConfirmedObservationInboxLatestMetadata,
} from "./nativeObservationInboxLatest";

// All storage is in maps; neither adapter imports nor fixtures may use real
// credentials, network, image files, legacy ledgers, or SQL.
vi.mock("./storage", () => ({ storageGetSignedUrl: () => { throw Error("platform_storage_forbidden"); } }));
vi.mock("./_core/env", () => ({ ENV: {} }));
beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => { throw Error("network_forbidden"); })));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const DEVICE = "00000000-0000-4000-8000-000000000001";
const OTHER_DEVICE = "00000000-0000-4000-8000-000000000002";
const DAY = "2026-01-20";
const TZ = "America/Mazatlan";
const SCOPE = { storeId: 1, deviceId: DEVICE, businessDate: DAY };
const INDEX_PREFIX = "private/native-observation-inbox-latest/v1/";
const REVISION_PREFIX = "native-evidence-inbox/v1/";
const INDEX_KEY = `${INDEX_PREFIX}store-1/${DEVICE}/${DAY}.json`;
const revisionKey = (sequence = 2) => nativeObservationInboxKey({ ...SCOPE, sequence });
function observation(index = 1, verified = false): LocalObservation {
  const sourceEventId = `fixture-latest-track-${index}`;
  return {
    schema: "ojala_local_cup_observation_v1", observationId: hashText(`${DEVICE}/handoff/${sourceEventId}`),
    deviceId: DEVICE, cameraName: "handoff", sourceEventId, businessDate: DAY,
    startedAt: "2026-01-21T02:00:00Z", endedAt: null, detectorModelSha256: "a".repeat(64),
    detectorScore: 0.8, targetBox: [0.4, 0.5, 0.08, 0.1], enteredHandoffZone: true,
    sourceFalsePositive: false, verification: verified ? "same_frame_local_cv" : "detector_track_only",
    size: "unknown", sizeBasis: "local_model_has_no_size_classes", physicalDeliveryConfirmed: false,
    salesCreated: false, sameFrameEvidence: verified ? {
      imageSha256: "b".repeat(64), capturedAt: "2026-01-21T02:00:01Z",
      sourceMetadataSha256: "c".repeat(64), sourceZoneSha256: "d".repeat(64),
      targetBox: [0.4, 0.5, 0.08, 0.1], cupScore: 0.8, personDetections: 1,
      gateVersion: "fixture_local_gate_v1", inferenceLocation: "local_beelink", generativeAiUsed: false,
    } : null,
    sourceDetectorModelHash: null, sourceDetectorType: "openvino",
  };
}
function envelope(sequence = 2, rows = [observation(1), observation(2, true)]) {
  const documentJson = JSON.stringify({
    schemaVersion: 1, protocol: LOCAL_LEDGER_PROTOCOL, deviceId: DEVICE,
    cameraName: "handoff", businessDate: DAY, records: rows.map(row => {
      const payloadJson = JSON.stringify(row, null, 1);
      return { revision: 1, payloadJson, payloadSha256: hashText(payloadJson) };
    }),
  });
  return { sequence, documentJson, documentSha256: hashText(documentJson) };
}
type Call = { type: "put" | "read"; key: string; text?: string; expected?: string | null };
class MapStore implements LocalLedgerBlobStore {
  readonly objectFenceCapabilities = { conditionalPutAtOrigin: true, stableObjectIdentity: true } as const;
  readonly objects = new Map<string, BlobRead>();
  calls: Call[] = [];
  readCount = 0;
  readHook?: (value: BlobRead | null, key: string, count: number) => BlobRead | null;
  putHook?: (key: string, text: string, expected: string | null) => void;
  readError?: Error;
  putError?: Error;
  constructor(readonly prefix: string, readonly immutable = false) {}
  private guard(key: string) { if (!key.startsWith(this.prefix)) throw Error("fixture_wrong_namespace"); }
  async read(key: string) {
    this.guard(key); this.calls.push({ type: "read", key });
    if (this.readError) throw this.readError;
    const value = this.objects.get(key) ?? null;
    return this.readHook ? this.readHook(value, key, ++this.readCount) : value;
  }
  async compareAndPut(key: string, text: string, expected: string | null) {
    this.guard(key); this.calls.push({ type: "put", key, text, expected });
    if (this.immutable && expected !== null) throw Error("fixture_revision_update_forbidden");
    if (this.putError) throw this.putError;
    this.putHook?.(key, text, expected);
    if ((this.objects.get(key)?.etag ?? null) !== expected) throw new LedgerConflict("fixture_cas_conflict");
    this.set(key, text);
  }
  set(key: string, text: string, etag = `"${hashText(text)}"`) { this.objects.set(key, { text, etag }); }
  rewrite(key: string, mutate: (object: any) => void) {
    const object = JSON.parse(this.objects.get(key)!.text); mutate(object); this.set(key, JSON.stringify(object));
  }
  clearCalls() { this.calls = []; this.readCount = 0; }
}
async function fixture(input = envelope()) {
  const index = new MapStore(INDEX_PREFIX);
  const revisions = new MapStore(REVISION_PREFIX, true);
  const admission = await ingestNativeObservationInbox(revisions, input, { id: 1, timezone: TZ });
  const identity = { ...SCOPE, sequence: input.sequence, documentSha256: input.documentSha256 };
  revisions.clearCalls();
  return { index, revisions, input, identity, admission };
}
const register = (f: Awaited<ReturnType<typeof fixture>>) => registerConfirmedObservationInboxLatest(f.index, f.revisions, f.identity, TZ);
const read = (f: Awaited<ReturnType<typeof fixture>>) => readLatestConfirmedObservationInbox(f.index, f.revisions, SCOPE, TZ);
async function indexed(input = envelope()) { const f = await fixture(input); const metadata = await register(f); f.index.clearCalls(); f.revisions.clearCalls(); return { ...f, metadata }; }
function pointer(input: ReturnType<typeof envelope>, receivedAt: string): ConfirmedObservationInboxLatestMetadata {
  return { schemaVersion: 1, protocol: NATIVE_OBSERVATION_INBOX_LATEST_PROTOCOL, ...SCOPE,
    sequence: input.sequence, documentSha256: input.documentSha256, receivedAt, registeredAt: new Date().toISOString() };
}

describe("private latest index and original revision confirmation", () => {
  it("creates metadata only after two original GETs and exact independent index readback", async () => {
    const f = await fixture(); const before = Date.now(); const metadata = await register(f); const after = Date.now();
    expect(metadata).toEqual({ schemaVersion: 1, protocol: NATIVE_OBSERVATION_INBOX_LATEST_PROTOCOL,
      ...f.identity, receivedAt: f.admission.receipt.receivedAt, registeredAt: expect.any(String) });
    expect(Date.parse(metadata.registeredAt!)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(metadata.registeredAt!)).toBeLessThanOrEqual(after);
    expect(f.index.calls.map(c => c.type)).toEqual(["put", "read", "read"]);
    expect(f.index.calls[0]).toMatchObject({ key: INDEX_KEY, expected: null, text: f.index.objects.get(INDEX_KEY)!.text });
    expect(JSON.parse(f.index.calls[0].text!)).toEqual(metadata);
    expect(f.revisions.calls.map(c => c.type)).toEqual(["read", "read", "read", "read"]);
    expect(f.revisions.calls.every(c => c.key === revisionKey())).toBe(true);
    const stored = JSON.parse(f.index.objects.get(INDEX_KEY)!.text);
    expect(confirmedObservationInboxLatestSchema.parse(stored)).toEqual(metadata);
    expect(stored).not.toHaveProperty("documentJson"); expect(stored).not.toHaveProperty("records");
    expect(stored).not.toHaveProperty("apiKey"); expect(stored).not.toHaveProperty("authority");
  });
  it("preserves the original persisted receipt timestamp, never the new registration time", async () => {
    const f = await fixture(); f.revisions.rewrite(revisionKey(), object => { object.receivedAt = "2026-01-21T04:00:00.000Z"; });
    const metadata = await register(f); const view = await read(f);
    expect(metadata.receivedAt).toBe("2026-01-21T04:00:00.000Z"); expect(view!.receivedAt).toBe(metadata.receivedAt);
    expect(metadata.registeredAt).not.toBe(metadata.receivedAt);
  });
  it("advances by exact old ETag and returns just the complete latest revision, never concatenated records", async () => {
    const f = await indexed(envelope(1, [observation(1), observation(2)])); const previous = f.index.objects.get(INDEX_KEY)!;
    const second = envelope(2, [observation(3, true)]);
    await ingestNativeObservationInbox(f.revisions, second, { id: 1, timezone: TZ });
    f.revisions.clearCalls();
    await registerConfirmedObservationInboxLatest(f.index, f.revisions, { ...SCOPE, sequence: 2, documentSha256: second.documentSha256 }, TZ);
    expect(f.index.calls.filter(c => c.type === "put").map(c => c.expected)).toEqual([null, previous.etag]);
    const view = await read(f);
    expect(view).toMatchObject({ sequence: 2, documentSha256: second.documentSha256, detectedTracks: 1,
      source: "native_evidence_inbox", sourceAuthority: "ingestion_only", inboxAvailability: "received" });
    expect(view!.records.map(r => r.sourceEventId)).toEqual([observation(3).sourceEventId]);
    expect(f.revisions.objects.size).toBe(2);
  });
  it("identical replay preserves pointer bytes, ETag, original receipt and registration time without update", async () => {
    const f = await indexed(); const original = { ...f.index.objects.get(INDEX_KEY)! };
    const first = await register(f); const second = await register(f);
    expect(first).toEqual(f.metadata); expect(second).toEqual(first); expect(f.index.objects.get(INDEX_KEY)).toEqual(original);
    expect(f.index.calls.filter(c => c.type === "put").map(c => c.expected)).toEqual([null, null]);
    expect(f.revisions.calls.every(c => c.type === "read")).toBe(true);
  });
  it("late registration of an older revision preserves the confirmed higher sequence", async () => {
    const f = await indexed(envelope(9)); const old = envelope(2, [observation(3)]); const original = f.index.objects.get(INDEX_KEY);
    await ingestNativeObservationInbox(f.revisions, old, { id: 1, timezone: TZ });
    expect(await registerConfirmedObservationInboxLatest(f.index, f.revisions, { ...SCOPE, sequence: 2, documentSha256: old.documentSha256 }, TZ)).toEqual(f.metadata);
    expect(f.index.objects.get(INDEX_KEY)).toEqual(original);
    expect(f.index.calls.filter(c => c.type === "put").map(c => c.expected)).toEqual([null]);
  });
  it("reads a valid older-format pointer with optional registeredAt absent without upgrading it", async () => {
    const f = await indexed(); f.index.rewrite(INDEX_KEY, object => { delete object.registeredAt; }); const original = f.index.objects.get(INDEX_KEY);
    expect((await read(f))!.sequence).toBe(2); expect(await register(f)).not.toHaveProperty("registeredAt");
    expect(f.index.objects.get(INDEX_KEY)).toEqual(original);
  });
  it("never touches a held/cancelled legacy object and uses only the two allowed prefixes", async () => {
    const f = await fixture(); const nativeKey = `local-cup-ledger/v1/store-1/${DEVICE}/${DAY}.json`;
    const held = { text: JSON.stringify({ serverFence: { state: "held", token: "fixture-only" } }), etag: '"held"' };
    f.revisions.objects.set(nativeKey, held); await register(f); await read(f);
    expect(f.revisions.objects.get(nativeKey)).toBe(held);
    expect(f.index.calls.every(c => c.key.startsWith(INDEX_PREFIX))).toBe(true);
    expect(f.revisions.calls.every(c => c.key.startsWith(REVISION_PREFIX) && c.type === "read")).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("exact scope and real-domain integrity", () => {
  it("builds only the private exact store/device/day namespace", () => {
    expect(confirmedObservationInboxLatestKey(SCOPE)).toBe(INDEX_KEY);
    expect(confirmedObservationInboxLatestKey({ ...SCOPE, storeId: 2 })).toBe(`${INDEX_PREFIX}store-2/${DEVICE}/${DAY}.json`);
  });
  it.each([
    { storeId: 0 }, { storeId: Number.MAX_SAFE_INTEGER + 1 }, { deviceId: "../" }, { deviceId: undefined },
    { deviceId: DEVICE.toUpperCase().replace("000001", "A00001") }, { businessDate: "2026-02-31" }, { businessDate: `${DAY}/../../` },
  ])("rejects unsafe index key identity %j", change => {
    expect(() => confirmedObservationInboxLatestKey({ ...SCOPE, ...change } as typeof SCOPE)).toThrow();
  });
  it.each(["", "Invalid/Zone"]) ("rejects invalid timezone %s before any I/O", async timezone => {
    const f = await fixture(); await expect(registerConfirmedObservationInboxLatest(f.index, f.revisions, f.identity, timezone)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(readLatestConfirmedObservationInbox(f.index, f.revisions, SCOPE, timezone)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(f.index.calls).toEqual([]); expect(f.revisions.calls).toEqual([]);
  });
  it.each([{ sequence: 0 }, { sequence: Number.MAX_SAFE_INTEGER + 1 }, { documentSha256: "INVALID" }, { extra: true }])("rejects invalid registration revision %j before I/O", async change => {
    const f = await fixture(); await expect(registerConfirmedObservationInboxLatest(f.index, f.revisions, { ...f.identity, ...change }, TZ)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(f.index.calls).toEqual([]); expect(f.revisions.calls).toEqual([]);
  });
  it.each([
    ["store", { storeId: 2 }], ["device", { deviceId: OTHER_DEVICE }], ["day", { businessDate: "2026-01-19" }],
  ])("does not find or recreate the original revision for a wrong %s", async (_name, change) => {
    const f = await fixture(); await expect(registerConfirmedObservationInboxLatest(f.index, f.revisions, { ...f.identity, ...change }, TZ)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(f.index.calls).toEqual([]); expect(f.revisions.calls.every(c => c.type === "read")).toBe(true);
    expect(f.revisions.objects.size).toBe(1);
  });
  it("rejects wrong requested SHA instead of indexing any original data", async () => {
    const f = await fixture(); await expect(registerConfirmedObservationInboxLatest(f.index, f.revisions, { ...f.identity, documentSha256: "f".repeat(64) }, TZ)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f.index.calls).toEqual([]);
  });
  it.each([
    ["store", (object: any) => { object.storeId = 2; }, "CONFLICT"],
    ["device", (object: any) => { object.deviceId = OTHER_DEVICE; }, "CONFLICT"],
    ["day", (object: any) => { object.businessDate = "2026-01-19"; }, "CONFLICT"],
    ["sequence", (object: any) => { object.sequence = 3; }, "CONFLICT"],
    ["protocol", (object: any) => { object.protocol = "ojala_local_cup_ledger_v1"; }, "INTERNAL_SERVER_ERROR"],
    ["authority", (object: any) => { object.authority = "native_cv"; }, "INTERNAL_SERVER_ERROR"],
    ["legacy shape", (object: any) => { delete object.protocol; delete object.authority; }, "INTERNAL_SERVER_ERROR"],
    ["checksum", (object: any) => { object.documentSha256 = "f".repeat(64); }, "INTERNAL_SERVER_ERROR"],
    ["unexpected metadata", (object: any) => { object.serverFence = { state: "cancelled" }; }, "INTERNAL_SERVER_ERROR"],
  ])("validates original stored %s, not a synthetic ledger", async (_name, mutate, code) => {
    const f = await indexed(); f.revisions.rewrite(revisionKey(), mutate);
    await expect(read(f)).rejects.toMatchObject({ code });
    await expect(register(f)).rejects.toMatchObject({ code });
    expect(f.index.calls.every(c => c.type === "read")).toBe(true);
  });
  it.each([
    ["payload bytes", (document: any) => { document.records[0].payloadJson += " "; }],
    ["record hash", (document: any) => { document.records[0].payloadSha256 = "f".repeat(64); }],
    ["duplicate records", (document: any) => { document.records.push(document.records[0]); }],
    ["forged observation identity", (document: any) => {
      const record = document.records[0]; const row = JSON.parse(record.payloadJson); row.observationId = "f".repeat(64);
      record.payloadJson = JSON.stringify(row); record.payloadSha256 = hashText(record.payloadJson);
    }],
    ["wrong observation day", (document: any) => {
      const record = document.records[0]; const row = JSON.parse(record.payloadJson); row.businessDate = "2026-01-19";
      record.payloadJson = JSON.stringify(row); record.payloadSha256 = hashText(record.payloadJson);
    }],
  ])("rejects tampered %s even after recomputing the outer document hash", async (_name, mutate) => {
    const f = await indexed(); let sha = "";
    f.revisions.rewrite(revisionKey(), object => {
      const document = JSON.parse(object.documentJson); mutate(document); object.documentJson = JSON.stringify(document);
      object.documentSha256 = hashText(object.documentJson); sha = object.documentSha256;
    });
    f.index.rewrite(INDEX_KEY, object => { object.documentSha256 = sha; });
    await expect(read(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(f.index.calls.every(c => c.type === "read")).toBe(true); expect(f.revisions.calls.every(c => c.type === "read")).toBe(true);
  });
  it("uses store timezone in the parser, rejecting otherwise valid observations in the wrong timezone", async () => {
    const f = await indexed(); await expect(readLatestConfirmedObservationInbox(f.index, f.revisions, SCOPE, "UTC")).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
  it("returns an internal original snapshot only after exact double GET and exact SHA confirmation", async () => {
    const f = await fixture(); const snapshot = await readNativeObservationInboxSnapshot(f.revisions, f.identity, TZ);
    expect(snapshot!.stored.documentJson).toBe(f.input.documentJson); expect(snapshot!.parsed.observations).toHaveLength(2);
    expect(snapshot!.etag).toBe(f.revisions.objects.get(revisionKey())!.etag);
    expect(f.revisions.calls.map(c => c.type)).toEqual(["read", "read"]);
  });
});

describe("read-only DTO and strict pointer failures", () => {
  it("returns compatible local-ledger summary with unknown preserved and real UTC read time and zero PUT", async () => {
    const f = await indexed(); const before = Date.now(); const view = await read(f); const after = Date.now();
    expect(view).toMatchObject({ protocol: LOCAL_LEDGER_PROTOCOL, deviceId: DEVICE, businessDate: DAY,
      sequence: 2, documentSha256: f.input.documentSha256, receivedAt: f.metadata.receivedAt,
      source: "native_evidence_inbox", sourceAuthority: "ingestion_only", inboxAvailability: "received",
      detectedTracks: 2, locallyVerifiedTargets: 1, withoutSameFrameEvidence: 1,
      sizeBreakdown: { chico: 0, mediano: 0, pint: 0, litro: 0, unknown: 1 },
      uniquePhysicalDeliveries: null, manualOrSalesCountsUsed: false, externalAiRequired: false });
    expect(view!.records.every(row => row.size === "unknown")).toBe(true);
    expect(view!.lastReadAt).toMatch(/Z$/); expect(Date.parse(view!.lastReadAt)).toBeGreaterThanOrEqual(before); expect(Date.parse(view!.lastReadAt)).toBeLessThanOrEqual(after);
    expect(f.index.calls.map(c => c.type)).toEqual(["read", "read"]);
    expect(f.revisions.calls.map(c => c.type)).toEqual(["read", "read"]);
    expect(view).not.toHaveProperty("documentJson"); expect(view).not.toHaveProperty("registeredAt");
  });
  it("returns null only for an actually absent index (adapter object 404)", async () => {
    const f = await fixture(); expect(await read(f)).toBeNull();
    expect(f.index.calls).toEqual([{ type: "read", key: INDEX_KEY }]); expect(f.revisions.calls).toEqual([]);
  });
  it("treats a dangling revision as error, never absence and never recreates it", async () => {
    const f = await indexed(); f.revisions.objects.clear(); await expect(read(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(f.index.calls.every(c => c.type === "read")).toBe(true); expect(f.revisions.calls.every(c => c.type === "read")).toBe(true);
  });
  it.each([
    ["store", (object: any) => { object.storeId = 2; }, "CONFLICT"],
    ["device", (object: any) => { object.deviceId = OTHER_DEVICE; }, "CONFLICT"],
    ["date", (object: any) => { object.businessDate = "2026-01-19"; }, "CONFLICT"],
    ["SHA", (object: any) => { object.documentSha256 = "f".repeat(64); }, "CONFLICT"],
    ["protocol", (object: any) => { object.protocol = "another_protocol"; }, "INTERNAL_SERVER_ERROR"],
    ["version", (object: any) => { object.schemaVersion = 2; }, "INTERNAL_SERVER_ERROR"],
    ["payload records", (object: any) => { object.records = []; }, "INTERNAL_SERVER_ERROR"],
    ["unsafe sequence", (object: any) => { object.sequence = Number.MAX_SAFE_INTEGER + 1; }, "INTERNAL_SERVER_ERROR"],
    ["future receivedAt", (object: any) => { object.receivedAt = "2999-01-01T00:00:00.000Z"; }, "INTERNAL_SERVER_ERROR"],
    ["future registeredAt", (object: any) => { object.registeredAt = "2999-01-01T00:00:00.000Z"; }, "INTERNAL_SERVER_ERROR"],
    ["invalid receivedAt", (object: any) => { object.receivedAt = "invalid"; }, "INTERNAL_SERVER_ERROR"],
    ["changed original receipt", (object: any) => { object.receivedAt = "2026-01-21T04:00:00.000Z"; }, "INTERNAL_SERVER_ERROR"],
  ])("rejects corrupt pointer %s, never returns null", async (_name, mutate, code) => {
    const f = await indexed(); f.index.rewrite(INDEX_KEY, mutate); await expect(read(f)).rejects.toMatchObject({ code });
    expect(f.index.calls.every(c => c.type === "read")).toBe(true);
  });
  it("rejects malformed JSON, not absence", async () => {
    const f = await indexed(); f.index.set(INDEX_KEY, "{"); await expect(read(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
  it.each(["", 'W/"weak"', "unquoted"])("rejects index weak or missing ETag %s", async etag => {
    const f = await indexed(); f.index.readHook = value => value && { ...value, etag };
    await expect(read(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
  it.each(["", 'W/"weak"', "unquoted"])("requires strong original ETag %s before any index write", async etag => {
    const f = await fixture(); f.revisions.readHook = value => value && { ...value, etag };
    await expect(register(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(f.index.calls).toEqual([]);
  });
  it.each(["bytes", "etag", "disappearance"])("rejects original %s drift between double GETs", async mode => {
    const f = await indexed(); f.revisions.readHook = (value, _key, count) => {
      if (count === 1) return value;
      if (mode === "disappearance") return null;
      return { ...value!, text: value!.text + (mode === "bytes" ? " " : ""), etag: mode === "etag" ? '"drift"' : value!.etag };
    };
    await expect(read(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
});

describe("403, conditional-first registration and bounded concurrency", () => {
  it.each(["index", "revision"])("does not turn a %s GET403 into absence or expose private error bodies", async target => {
    const f = await indexed(); const store = target === "index" ? f.index : f.revisions;
    store.readError = new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403);
    await expect(read(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: expect.stringContaining("stage=object_get; blocker=ledger_storage_read_failed; upstream_status=403") });
    store.readError = Error("Storage signed URL failed (403): private-body https://private.invalid/?token=secret");
    let error: any; try { await read(f); } catch (caught) { error = caught; }
    expect(error.code).toBe("INTERNAL_SERVER_ERROR"); expect(error.message).toContain("stage=presign_get");
    expect(error.message).not.toMatch(/private-body|private\.invalid|token=secret/);
    expect(f.index.calls.every(c => c.type === "read")).toBe(true);
  });
  it("tries conditional create before reading a conflicting index; 403 never authorizes CAS", async () => {
    const f = await indexed(); f.index.readError = new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403);
    await expect(register(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(f.index.calls.map(c => c.type)).toEqual(["put", "read"]); expect(f.index.calls[0].expected).toBeNull();
  });
  it.each(["index", "revision"])("keeps %s GET403 after a successful conditional create unconfirmed, without another PUT", async target => {
    const f = await fixture();
    if (target === "index") f.index.readError = new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403);
    else f.revisions.readHook = (value, _key, count) => { if (count > 2) throw new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403); return value; };
    await expect(register(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(f.index.calls.filter(c => c.type === "put")).toHaveLength(1);
    expect(f.revisions.calls.every(c => c.type === "read")).toBe(true);
  });
  it.each([Error("write_timeout"), Error("generic_409_not_LedgerConflict")])("never retries an ambiguous index write %j", async error => {
    const f = await fixture(); f.index.putError = error; await expect(register(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(f.index.calls.map(c => c.type)).toEqual(["put"]);
  });
  it("does not create after a LedgerConflict followed by an absent index", async () => {
    const f = await fixture(); f.index.putError = new LedgerConflict("fixture_conflict_without_object");
    await expect(register(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(f.index.calls.map(c => c.type)).toEqual(["put", "read"]);
  });
  it.each(["index", "revision"])("requires origin conditional and stable capabilities for %s before I/O", async target => {
    const f = await fixture(); const bad = { read: vi.fn(), compareAndPut: vi.fn() } as LocalLedgerBlobStore;
    await expect(registerConfirmedObservationInboxLatest(target === "index" ? bad : f.index, target === "revision" ? bad : f.revisions, f.identity, TZ)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(bad.read).not.toHaveBeenCalled(); expect(bad.compareAndPut).not.toHaveBeenCalled(); expect(f.index.calls).toEqual([]); expect(f.revisions.calls).toEqual([]);
  });
  it("rejects same sequence with a different hash and never overwrites the pointer", async () => {
    const f = await indexed(); f.index.rewrite(INDEX_KEY, object => { object.documentSha256 = "f".repeat(64); }); const original = f.index.objects.get(INDEX_KEY);
    await expect(register(f)).rejects.toMatchObject({ code: "CONFLICT" }); expect(f.index.objects.get(INDEX_KEY)).toEqual(original);
    expect(f.index.calls.filter(c => c.type === "put").map(c => c.expected)).toEqual([null]);
  });
  it("concurrent identical first registrations create one index and preserve the winning time", async () => {
    const f = await fixture(); const results = await Promise.all([register(f), register(f)]);
    expect(results[0]).toEqual(results[1]); expect(f.index.objects.size).toBe(1);
    expect(f.index.calls.filter(c => c.type === "put").map(c => c.expected)).toEqual([null, null]);
  });
  it("retries a real CAS race using the exact newly read old ETag", async () => {
    const f = await indexed(envelope(1)); const initial = f.index.objects.get(INDEX_KEY)!; const next = envelope(3);
    await ingestNativeObservationInbox(f.revisions, next, { id: 1, timezone: TZ }); f.revisions.clearCalls();
    let raced = false; let racedEtag = "";
    f.index.putHook = (key, _text, expected) => {
      if (expected === null || raced) return; raced = true;
      f.index.rewrite(key, object => { object.registeredAt = "2026-01-21T04:00:00.000Z"; }); racedEtag = f.index.objects.get(key)!.etag;
    };
    const metadata = await registerConfirmedObservationInboxLatest(f.index, f.revisions, { ...SCOPE, sequence: 3, documentSha256: next.documentSha256 }, TZ);
    expect(metadata.sequence).toBe(3); expect(f.index.calls.filter(c => c.type === "put").map(c => c.expected)).toEqual([null, initial.etag, racedEtag]);
  });
  it("preserves a higher revision that wins a race rather than overwriting it with a late lower candidate", async () => {
    const f = await indexed(envelope(1)); const candidate = envelope(2); const higher = envelope(3);
    await ingestNativeObservationInbox(f.revisions, candidate, { id: 1, timezone: TZ });
    const admittedHigher = await ingestNativeObservationInbox(f.revisions, higher, { id: 1, timezone: TZ });
    const winning = pointer(higher, admittedHigher.receipt.receivedAt); const winningText = JSON.stringify(winning); let raced = false;
    f.index.putHook = (key, _text, expected) => { if (expected !== null && !raced) { raced = true; f.index.set(key, winningText); } };
    expect(await registerConfirmedObservationInboxLatest(f.index, f.revisions, { ...SCOPE, sequence: 2, documentSha256: candidate.documentSha256 }, TZ)).toEqual(winning);
    expect(f.index.objects.get(INDEX_KEY)!.text).toBe(winningText);
    expect(f.index.calls.filter(c => c.type === "put")).toHaveLength(2);
  });
  it("bounds repeated CAS conflicts at three updates after the first conditional create", async () => {
    const f = await indexed(envelope(1)); const next = envelope(2); await ingestNativeObservationInbox(f.revisions, next, { id: 1, timezone: TZ });
    f.index.putHook = (_key, _text, expected) => { if (expected !== null) throw new LedgerConflict("fixture_continuous_race"); };
    await expect(registerConfirmedObservationInboxLatest(f.index, f.revisions, { ...SCOPE, sequence: 2, documentSha256: next.documentSha256 }, TZ)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(f.index.calls.filter(c => c.type === "put")).toHaveLength(4); expect(JSON.parse(f.index.objects.get(INDEX_KEY)!.text).sequence).toBe(1);
  });
  it("does not retry an ambiguous CAS failure after dispatch", async () => {
    const f = await indexed(envelope(1)); const next = envelope(2); await ingestNativeObservationInbox(f.revisions, next, { id: 1, timezone: TZ });
    f.index.putHook = (_key, _text, expected) => { if (expected !== null) throw Error("fixture_unknown_cas_outcome"); };
    await expect(registerConfirmedObservationInboxLatest(f.index, f.revisions, { ...SCOPE, sequence: 2, documentSha256: next.documentSha256 }, TZ)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(f.index.calls.filter(c => c.type === "put")).toHaveLength(2);
  });
  it("requires full exact index bytes after a successful write, not merely matching sequence/hash", async () => {
    const f = await fixture(); f.index.readHook = value => {
      if (!value) return value; const object = JSON.parse(value.text); object.registeredAt = "2026-01-21T04:00:00.000Z";
      const text = JSON.stringify(object); return { text, etag: `"${hashText(text)}"` };
    };
    await expect(register(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(f.index.calls.filter(c => c.type === "put")).toHaveLength(1);
  });
  it("re-reads a changed pointer and returns the new revision, never stale records", async () => {
    const f = await indexed(envelope(1, [observation(1)])); const next = envelope(2, [observation(2, true), observation(3)]);
    const admission = await ingestNativeObservationInbox(f.revisions, next, { id: 1, timezone: TZ }); f.revisions.clearCalls();
    const nextText = JSON.stringify(pointer(next, admission.receipt.receivedAt));
    f.index.readHook = (value, key, count) => { if (count === 2) { f.index.set(key, nextText); return f.index.objects.get(key)!; } return value; };
    const view = await read(f); expect(view!.sequence).toBe(2); expect(view!.records.map(row => row.sourceEventId)).toEqual([observation(2).sourceEventId, observation(3).sourceEventId]);
    expect(f.index.calls).toHaveLength(4); expect(f.revisions.calls).toHaveLength(4);
    expect(f.index.calls.every(c => c.type === "read")).toBe(true);
  });
  it("bounds continuously changing pointer reads and returns error, never a stale DTO", async () => {
    const f = await indexed(); f.index.readHook = value => value && { ...value, etag: `"moving-${f.index.readCount}"` };
    await expect(read(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(f.index.calls).toHaveLength(6);
    expect(f.index.calls.every(c => c.type === "read")).toBe(true);
  });
  it.each([2, 3])("treats pointer disappearance on read %s after confirmation started as error", async disappearance => {
    const f = await indexed(); f.index.readHook = (value, _key, count) => {
      if (count >= disappearance) return null;
      return count === 2 ? { ...value!, etag: '"changed"' } : value;
    };
    await expect(read(f)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
});
