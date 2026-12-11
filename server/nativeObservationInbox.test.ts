import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashText, LOCAL_LEDGER_PROTOCOL, type LocalObservation } from "./localCupLedger";
import { LedgerConflict, LedgerStorageError, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";
import {
  ingestNativeObservationInbox,
  readNativeObservationInboxReceipt,
  nativeObservationInboxInput,
  nativeObservationInboxKey,
  NATIVE_OBSERVATION_INBOX_PROTOCOL,
  NATIVE_OBSERVATION_INBOX_RECEIPT,
} from "./nativeObservationInbox";

// Importing the real conflict/capabilities implementation must never acquire
// platform credentials or make storage, SQL or network calls in these tests.
vi.mock("./storage", () => ({ storageGetSignedUrl: () => { throw Error("platform_storage_forbidden"); } }));
vi.mock("./_core/env", () => ({ ENV: {} }));
beforeEach(() => vi.stubGlobal("fetch", vi.fn(() => { throw Error("network_forbidden"); })));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const DEVICE = "00000000-0000-4000-8000-000000000001";
const DAY = "2026-01-20";
const TENANT = { id: 1, timezone: "America/Mazatlan" };
const KEY = `native-evidence-inbox/v1/store-1/${DEVICE}/${DAY}/revision-2.json`;
function observation(index = 1): LocalObservation {
  const sourceEventId = `fixture-inbox-claim-${index}`;
  return {
    schema: "ojala_local_cup_observation_v1",
    observationId: hashText(`${DEVICE}/handoff/${sourceEventId}`),
    deviceId: DEVICE,
    cameraName: "handoff",
    sourceEventId,
    businessDate: DAY,
    startedAt: "2026-01-21T02:00:00Z", // Jan 20 in store TZ, Jan 21 UTC
    endedAt: null,
    detectorModelSha256: "a".repeat(64),
    detectorScore: 0.8,
    targetBox: [0.4, 0.5, 0.08, 0.1],
    enteredHandoffZone: true,
    sourceFalsePositive: false,
    verification: "detector_track_only",
    size: "unknown",
    sizeBasis: "local_model_has_no_size_classes",
    physicalDeliveryConfirmed: false,
    salesCreated: false,
    sameFrameEvidence: null,
    sourceDetectorModelHash: null,
    sourceDetectorType: "openvino",
  };
}
function envelope(rows = [observation(1), observation(2), observation(3)], sequence = 2) {
  const documentJson = JSON.stringify({
    schemaVersion: 1, protocol: LOCAL_LEDGER_PROTOCOL, deviceId: DEVICE,
    cameraName: "handoff", businessDate: DAY,
    records: rows.map(row => {
      // Preserve intentionally non-canonical whitespace within payload bytes.
      const payloadJson = JSON.stringify(row, null, 1);
      return { revision: 1, payloadJson, payloadSha256: hashText(payloadJson) };
    }),
  });
  return { sequence, documentJson, documentSha256: hashText(documentJson) };
}
function mutateDocument(input: ReturnType<typeof envelope>, mutate: (doc: any) => void) {
  const document = JSON.parse(input.documentJson);
  mutate(document);
  const documentJson = JSON.stringify(document);
  return { ...input, documentJson, documentSha256: hashText(documentJson) };
}
class MemoryStore implements LocalLedgerBlobStore {
  readonly objectFenceCapabilities = { conditionalPutAtOrigin: true, stableObjectIdentity: true } as const;
  objects = new Map<string, BlobRead>();
  calls: Array<{ type: "put" | "read"; key: string; expected?: string | null; text?: string }> = [];
  readHook?: (value: BlobRead | null, count: number) => BlobRead | null;
  putError?: Error;
  readCount = 0;
  async compareAndPut(key: string, text: string, expected: string | null) {
    this.calls.push({ type: "put", key, text, expected });
    if (this.putError) throw this.putError;
    if (expected !== null) throw Error("updates_forbidden");
    if (this.objects.has(key)) throw new LedgerConflict("fixture_revision_exists");
    this.objects.set(key, { text, etag: `"${hashText(text)}"` });
  }
  async read(key: string) {
    this.calls.push({ type: "read", key });
    const value = this.objects.get(key) ?? null;
    return this.readHook ? this.readHook(value, ++this.readCount) : value;
  }
  rewrite(key: string, mutate: (stored: any) => void) {
    const stored = JSON.parse(this.objects.get(key)!.text);
    mutate(stored);
    const text = JSON.stringify(stored);
    this.objects.set(key, { text, etag: `"${hashText(text)}"` });
  }
}
const ingest = (store: LocalLedgerBlobStore, input = envelope(), tenant = TENANT) =>
  ingestNativeObservationInbox(store, input, tenant);

describe("native observation inbox append-only admission", () => {
  it("persists the complete original envelope, readbacks exact bytes and uses real server time", async () => {
    const store = new MemoryStore();
    const input = envelope();
    const before = Date.now();
    const result = await ingest(store, input);
    const after = Date.now();
    const saved = JSON.parse(store.objects.get(KEY)!.text);
    expect(saved).toEqual({
      schemaVersion: 1, protocol: NATIVE_OBSERVATION_INBOX_PROTOCOL,
      authority: "ingestion_only", status: "recibido_sin_validar", storeId: 1,
      deviceId: DEVICE, businessDate: DAY, cameraName: "handoff", ...input,
      receivedAt: result.receipt.receivedAt,
    });
    expect(saved.documentJson).toBe(input.documentJson);
    expect(JSON.parse(saved.documentJson).records[2].payloadJson).toContain("\n");
    expect(Date.parse(saved.receivedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(saved.receivedAt)).toBeLessThanOrEqual(after);
    expect(store.calls).toEqual([
      { type: "put", key: KEY, text: store.objects.get(KEY)!.text, expected: null },
      { type: "read", key: KEY },
    ]);
    expect(result).toEqual({
      success: true, disposition: "created", retryable: false,
      receipt: {
        protocol: NATIVE_OBSERVATION_INBOX_RECEIPT, persisted: true,
        authority: "ingestion_only", status: "recibido_sin_validar",
        storeId: 1, deviceId: DEVICE, businessDate: DAY, cameraName: "handoff",
        sequence: 2, documentSha256: input.documentSha256, observationsPersisted: 3,
        receivedAt: saved.receivedAt, payloadAuthority: "sender_supplied_claims_only",
        nativeLedgerAdvanced: false, nativeProofCreated: false, externalAiInvoked: false,
        physicalDeliveryCountCreated: false, countsAreSales: false,
      },
    });
    expect(saved.apiKey).toBeUndefined();
  });

  it("returns the same receipt for identical replay without overwriting timestamp or object bytes", async () => {
    const store = new MemoryStore();
    await ingest(store);
    store.rewrite(KEY, saved => { saved.receivedAt = "2026-01-21T04:00:00.000Z"; });
    const original = { ...store.objects.get(KEY)! };
    const replay = await ingest(store);
    const replayAgain = await ingest(store);
    expect(replay.disposition).toBe("already_persisted");
    expect(replay.receipt.receivedAt).toBe("2026-01-21T04:00:00.000Z");
    expect(replayAgain.receipt).toEqual(replay.receipt);
    expect(store.objects.get(KEY)).toEqual(original);
    expect(store.calls.filter(c => c.type === "put").every(c => c.expected === null)).toBe(true);
  });

  it("rejects valid different document/hash in the same revision and never updates", async () => {
    const store = new MemoryStore();
    await ingest(store);
    const original = store.objects.get(KEY);
    const changed = observation(3); changed.detectorScore = 0.7;
    await expect(ingest(store, envelope([observation(1), observation(2), changed])))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.objects.get(KEY)).toEqual(original);
    expect(store.calls.filter(c => c.type === "put").every(c => c.expected === null)).toBe(true);
  });

  it("treats serialization changes as different immutable bytes", async () => {
    const store = new MemoryStore();
    const input = envelope(); await ingest(store, input);
    const documentJson = JSON.stringify(JSON.parse(input.documentJson), null, 2);
    await expect(ingest(store, { ...input, documentJson, documentSha256: hashText(documentJson) }))
      .rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("admits later revision independently while a native ledger is held and never reads it", async () => {
    const store = new MemoryStore();
    const nativeKey = `local-cup-ledger/v1/store-1/${DEVICE}/${DAY}.json`;
    const held = { text: JSON.stringify({ serverFence: { state: "held", token: "fixture-held-fence" } }), etag: '"held"' };
    store.objects.set(nativeKey, held);
    await ingest(store, envelope([observation(1)], 1));
    const result = await ingest(store);
    expect(result.receipt.sequence).toBe(2);
    expect(store.objects.get(nativeKey)).toBe(held);
    expect(store.calls.every(c => c.key.startsWith("native-evidence-inbox/v1/"))).toBe(true);
    expect(store.objects.has(KEY)).toBe(true);
  });

  it("does not impose ledger monotonicity or require previous revision or claims", async () => {
    const store = new MemoryStore();
    await ingest(store, envelope([observation(3)], 8));
    const older = await ingest(store, envelope([], 2));
    expect(older.receipt.observationsPersisted).toBe(0);
    expect(older.receipt.nativeLedgerAdvanced).toBe(false);
  });

  it("separates authenticated tenants and devices without accepting caller storeId", async () => {
    const store = new MemoryStore();
    await ingest(store);
    const otherTenant = await ingest(store, envelope(), { ...TENANT, id: 2 });
    expect(otherTenant.receipt.storeId).toBe(2);
    const otherDevice = "00000000-0000-4000-8000-000000000002";
    const empty = mutateDocument(envelope([]), doc => { doc.deviceId = otherDevice; });
    expect((await ingest(store, empty)).receipt.deviceId).toBe(otherDevice);
    expect(store.objects.size).toBe(3);
  });

  it("serializes simultaneous identical creates into one object with identical receipts", async () => {
    const store = new MemoryStore();
    const results = await Promise.all([ingest(store), ingest(store)]);
    expect(results.map(r => r.disposition).sort()).toEqual(["already_persisted", "created"]);
    expect(results[0].receipt).toEqual(results[1].receipt);
    expect(store.objects.size).toBe(1);
  });

  it("rejects a simultaneous conflicting create without changing the winning bytes", async () => {
    const store = new MemoryStore();
    const results = await Promise.allSettled([ingest(store), ingest(store, envelope([observation(3)]))]);
    expect(results[0].status).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "CONFLICT" } });
    expect(JSON.parse(store.objects.get(KEY)!.text).documentJson).toBe(envelope().documentJson);
  });
});

describe("local ledger integrity and scope validation", () => {
  it("uses the authenticated store timezone in the real parser", async () => {
    await expect(ingest(new MemoryStore())).resolves.toMatchObject({ success: true });
    const store = new MemoryStore();
    await expect(ingest(store, envelope(), { id: 1, timezone: "UTC" }))
      .rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(store.calls).toEqual([]);
  });

  it.each([
    ["missing document identity", (doc: any) => { delete doc.deviceId; }],
    ["missing day", (doc: any) => { delete doc.businessDate; }],
    ["missing protocol", (doc: any) => { delete doc.protocol; }],
    ["foreign observation scope", (doc: any) => {
      const row = JSON.parse(doc.records[0].payloadJson); row.deviceId = "00000000-0000-4000-8000-000000000002";
      doc.records[0].payloadJson = JSON.stringify(row); doc.records[0].payloadSha256 = hashText(doc.records[0].payloadJson);
    }],
    ["forged observation identity", (doc: any) => {
      const row = JSON.parse(doc.records[0].payloadJson); row.observationId = "f".repeat(64);
      doc.records[0].payloadJson = JSON.stringify(row); doc.records[0].payloadSha256 = hashText(doc.records[0].payloadJson);
    }],
    ["duplicate observations", (doc: any) => { doc.records.push(doc.records[0]); }],
    ["invalid payload hash", (doc: any) => { doc.records[0].payloadSha256 = "b".repeat(64); }],
    ["future business day", (doc: any) => { doc.businessDate = "2999-01-01"; }],
  ])("rejects %s before I/O", async (_name, mutate) => {
    const store = new MemoryStore();
    await expect(ingest(store, mutateDocument(envelope(), mutate))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(store.calls).toEqual([]);
  });

  it.each([
    { id: 0, timezone: TENANT.timezone },
    { id: Number.MAX_SAFE_INTEGER + 1, timezone: TENANT.timezone },
    { id: 1, timezone: "" },
    { id: 1, timezone: "Invalid/Zone" },
    { timezone: TENANT.timezone },
    { id: 1 },
  ])("rejects missing or invalid authenticated tenant %j before I/O", async tenant => {
    const store = new MemoryStore();
    await expect(ingest(store, envelope(), tenant as typeof TENANT)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(store.calls).toEqual([]);
  });

  it("rejects document hash mismatch and unsafe/missing sequence before I/O", async () => {
    for (const input of [
      { ...envelope(), documentSha256: "e".repeat(64) },
      { ...envelope(), sequence: 0 },
      { ...envelope(), sequence: Number.MAX_SAFE_INTEGER + 1 },
      { ...envelope(), documentJson: "{" },
      { documentJson: envelope().documentJson, documentSha256: envelope().documentSha256 },
    ]) {
      const store = new MemoryStore();
      await expect(ingest(store, input as ReturnType<typeof envelope>)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(store.calls).toEqual([]);
    }
  });

  it("rejects invalid calendar days even in an empty document", async () => {
    const input = mutateDocument(envelope([]), doc => { doc.businessDate = "2026-02-31"; });
    await expect(ingest(new MemoryStore(), input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("uses a strict transport schema and does not allow sender store/device/day/authority", () => {
    const input = { ...envelope(), apiKey: "fixture-only" };
    expect(nativeObservationInboxInput.parse(input)).toEqual(input);
    for (const extra of [{ storeId: 2 }, { deviceId: DEVICE }, { businessDate: DAY }, { authority: "native" }]) {
      expect(nativeObservationInboxInput.safeParse({ ...input, ...extra }).success).toBe(false);
    }
    expect(nativeObservationInboxInput.safeParse(envelope()).success).toBe(false);
  });

  it("builds only exact revision namespace keys and rejects traversal/missing identity", () => {
    const scope = { storeId: 1, deviceId: DEVICE, businessDate: DAY, sequence: 2 };
    expect(nativeObservationInboxKey(scope)).toBe(KEY);
    for (const change of [{ storeId: 0 }, { deviceId: "../" }, { deviceId: undefined },
      { businessDate: "2026-01-20/../../" }, { businessDate: "2026-02-31" }, { sequence: 0 }]) {
      expect(() => nativeObservationInboxKey({ ...scope, ...change } as typeof scope)).toThrow();
    }
  });
});

describe("conservative readback and capability failures", () => {
  it("requires conditional-create origin and stable identity capabilities before I/O", async () => {
    for (const capabilities of [undefined, { conditionalPutAtOrigin: true }, { stableObjectIdentity: true },
      { conditionalPutAtOrigin: false, stableObjectIdentity: true }]) {
      const read = vi.fn(); const compareAndPut = vi.fn();
      const store = { read, compareAndPut, objectFenceCapabilities: capabilities } as unknown as LocalLedgerBlobStore;
      await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
      expect(read).not.toHaveBeenCalled(); expect(compareAndPut).not.toHaveBeenCalled();
    }
  });

  it.each(["timeout", "generic_409_not_LedgerConflict"])("does not turn an ambiguous write error %s into a receipt", async message => {
    const store = new MemoryStore(); store.putError = Error(message);
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(store.calls.map(c => c.type)).toEqual(["put"]);
  });

  it("never acknowledges missing object after an ACK or LedgerConflict", async () => {
    for (const conflict of [false, true]) {
      const store = new MemoryStore(); store.readHook = () => null;
      if (conflict) store.putError = new LedgerConflict("fixture_conflict_without_object");
      await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    }
  });

  it("never acknowledges a read error", async () => {
    const store = new MemoryStore(); store.readHook = () => { throw Error("read_unavailable"); };
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });

  it.each(["", 'W/"weak"', "unquoted"])("rejects missing/weak object identity %s", async etag => {
    const store = new MemoryStore(); store.readHook = value => value && ({ ...value, etag });
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });

  it("requires full exact candidate bytes after successful create, not just matching document", async () => {
    const store = new MemoryStore(); store.readHook = value => {
      const saved = JSON.parse(value!.text); saved.receivedAt = "2026-01-21T04:00:00.000Z";
      return { text: JSON.stringify(saved), etag: '"changed"' };
    };
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });

  it.each([
    ["protocol", (saved: any) => { saved.protocol = "ojala_local_cup_ledger_v1"; }, "INTERNAL_SERVER_ERROR"],
    ["authority", (saved: any) => { saved.authority = "native_cv"; }, "INTERNAL_SERVER_ERROR"],
    ["scope", (saved: any) => { saved.storeId = 2; }, "CONFLICT"],
    ["device", (saved: any) => { saved.deviceId = "00000000-0000-4000-8000-000000000002"; }, "CONFLICT"],
    ["sequence", (saved: any) => { saved.sequence = 9; }, "CONFLICT"],
    ["future receivedAt", (saved: any) => { saved.receivedAt = "2999-01-01T00:00:00.000Z"; }, "INTERNAL_SERVER_ERROR"],
    ["invalid receivedAt", (saved: any) => { saved.receivedAt = "garbage"; }, "INTERNAL_SERVER_ERROR"],
    ["checksum", (saved: any) => { saved.documentSha256 = "d".repeat(64); }, "INTERNAL_SERVER_ERROR"],
    ["unexpected fence", (saved: any) => { saved.serverFence = { state: "held" }; }, "INTERNAL_SERVER_ERROR"],
  ])("rejects replay stored %s corruption", async (_name, mutate, code) => {
    const store = new MemoryStore(); await ingest(store);
    store.rewrite(KEY, mutate);
    await expect(ingest(store)).rejects.toMatchObject({ code });
  });

  it("rejects malformed JSON on replay", async () => {
    const store = new MemoryStore(); await ingest(store);
    store.objects.set(KEY, { text: "{", etag: '"invalid"' });
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });

  it.each(["bytes", "etag", "disappearance"])("does not ACK replay %s drift on its second readback", async mode => {
    const store = new MemoryStore(); await ingest(store);
    let reads = 0;
    store.readHook = value => {
      if (++reads === 1) return value;
      if (mode === "disappearance") return null;
      return { text: value!.text + (mode === "bytes" ? " " : ""), etag: mode === "etag" ? '"drift"' : value!.etag };
    };
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
});


describe("exact revision metadata-only receipt", () => {
  const scope = () => ({ storeId: 1, deviceId: DEVICE, businessDate: DAY, sequence: 2, documentSha256: envelope().documentSha256 });
  it("reads the persisted revision without a write or native ledger dependency", async () => {
    const store = new MemoryStore(); const expected = await ingest(store); store.calls = [];
    await expect(readNativeObservationInboxReceipt(store, scope(), TENANT.timezone)).resolves.toEqual(expected.receipt);
    expect(store.calls.map(c => c.type)).toEqual(["read", "read"]);
    expect(store.calls.every(c => c.key === KEY)).toBe(true);
  });
  it("returns null only for a real object absence", async () => {
    await expect(readNativeObservationInboxReceipt(new MemoryStore(), scope(), TENANT.timezone)).resolves.toBeNull();
  });
  it("does not convert read failure into absence", async () => {
    const store = new MemoryStore(); store.read = async () => { throw Error("fixture GET403"); };
    await expect(readNativeObservationInboxReceipt(store, scope(), TENANT.timezone)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
  it.each([
    [new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403), "stage=object_get; blocker=ledger_storage_read_failed; upstream_status=403"],
    [Error("Storage signed URL failed (403): secret-body https://secret.invalid/?token=private"), "stage=presign_get; blocker=storage_signed_url_request_failed; upstream_status=403"],
  ])("returns only allowlisted stage/status for failed read %j, never absence or raw secrets", async (failure, diagnostic) => {
    const store = new MemoryStore(); store.read = async () => { throw failure; };
    let caught: any;
    try { await readNativeObservationInboxReceipt(store, scope(), TENANT.timezone); }
    catch (error) { caught = error; }
    expect(caught).toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(caught.message).toContain(diagnostic);
    expect(caught.message).not.toMatch(/secret-body|secret\.invalid|token=private/);
    expect(store.calls).toEqual([]);
  });
  it("keeps post-create GET403 unconfirmed and reports object_get without another PUT", async () => {
    const store = new MemoryStore();
    store.readHook = () => { throw new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403); };
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR",
      message: "Observation inbox readback unavailable; no receipt confirmed [stage=object_get; blocker=ledger_storage_read_failed; upstream_status=403]" });
    expect(store.calls.map(call => call.type)).toEqual(["put", "read"]);
  });
  it("rejects a mismatched hash rather than echoing a requested receipt", async () => {
    const store = new MemoryStore(); await ingest(store);
    await expect(readNativeObservationInboxReceipt(store, { ...scope(), documentSha256: "f".repeat(64) }, TENANT.timezone)).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("rejects drift between independent reads", async () => {
    const store = new MemoryStore(); await ingest(store); let reads = 0;
    store.readHook = value => ++reads === 1 ? value : { ...value!, etag: '"changed"' };
    await expect(readNativeObservationInboxReceipt(store, scope(), TENANT.timezone)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
});
