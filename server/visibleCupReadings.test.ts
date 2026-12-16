import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LedgerConflict, LedgerStorageError, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";
import { ingestVisibleCupReadings, readVisibleCupReadings, visibleCupReadingsInput, visibleCupReadingsKey, VisibleCupReadingsError } from "./visibleCupReadings";

// Only the platform adapter/environment are blocked; the domain under test is real.
vi.mock("./storage", () => ({ storageGetSignedUrl: () => { throw Error("platform_storage_forbidden"); } }));
vi.mock("./_core/env", () => ({ ENV: {} }));
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const DEVICE = "00000000-0000-4000-8000-000000000001";
const OTHER_DEVICE = "00000000-0000-4000-8000-000000000002";
const TENANT = { id: 1, timezone: "America/Mazatlan" };
const NOW = "2026-12-15T01:35:11.000Z";
// Exact five original lines from /home/ubuntu/upload/visible-cups.jsonl.
const FIXTURE = [
  '{"observed_at":"2026-12-12T13:13:51-07:00","visible_cups":2,"labels":["pint","sin etiqueta"]}',
  '{"observed_at":"2026-12-12T19:07:34-07:00","visible_cups":2,"labels":["sin etiqueta","sin etiqueta"]}',
  '{"observed_at":"2026-12-12T19:11:06-07:00","visible_cups":1,"labels":["sin etiqueta"]}',
  '{"observed_at":"2026-12-14T16:29:47-07:00","visible_cups":0,"labels":[]}',
  '{"observed_at":"2026-12-14T18:08:07-07:00","visible_cups":2,"labels":["pint","pint"]}',
].join("\n") + "\n";
const lines = FIXTURE.trimEnd().split("\n");
const scope = (businessDate = "2026-12-14", storeId = 1, deviceId = DEVICE) => ({ storeId, deviceId, businessDate });
const key = (businessDate = "2026-12-14") => visibleCupReadingsKey(scope(businessDate));
const input = (jsonlText = FIXTURE, deviceId = DEVICE) => ({ deviceId, jsonlText });
const line = (observed_at = "2026-12-14T18:00:00-07:00", visible_cups = 1, labels = ["pint"]) => JSON.stringify({ observed_at, visible_cups, labels });

class MemoryStore implements LocalLedgerBlobStore {
  readonly objectFenceCapabilities = { conditionalPutAtOrigin: true, stableObjectIdentity: true } as const;
  objects = new Map<string, BlobRead>();
  calls: Array<{ type: "read" | "put"; key: string; expected?: string | null; text?: string }> = [];
  readHook?: (value: BlobRead | null, count: number, key: string) => BlobRead | null;
  putHook?: (key: string, text: string, expected: string | null) => void;
  readCount = 0;
  async read(key: string) {
    this.calls.push({ type: "read", key });
    const value = this.objects.get(key) ?? null;
    return this.readHook ? this.readHook(value, ++this.readCount, key) : value;
  }
  async compareAndPut(key: string, text: string, expected: string | null) {
    this.calls.push({ type: "put", key, text, expected });
    this.putHook?.(key, text, expected);
    if ((this.objects.get(key)?.etag ?? null) !== expected) throw new LedgerConflict("memory_cas_conflict");
    this.objects.set(key, { text, etag: `"${hash(text)}"` });
  }
  rewrite(key: string, mutate: (document: any) => void) {
    const document = JSON.parse(this.objects.get(key)!.text);
    mutate(document);
    const text = JSON.stringify(document);
    this.objects.set(key, { text, etag: `"${hash(text)}"` });
  }
  puts() { return this.calls.filter(call => call.type === "put"); }
}
const ingest = (store: LocalLedgerBlobStore, jsonlText = FIXTURE, tenant = TENANT) => ingestVisibleCupReadings(store, input(jsonlText), tenant);
const read = (store: LocalLedgerBlobStore, day = "2026-12-14", timezone = TENANT.timezone) => readVisibleCupReadings(store, scope(day), timezone);
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("network_forbidden"); }));
});
afterEach(() => { expect(fetch).not.toHaveBeenCalled(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("original visible cup snapshots", () => {
  it("persists the five actual lines in two tenant-local dates with exact GET readback", async () => {
    const store = new MemoryStore();
    const result = await ingest(store);
    expect(result).toEqual({ success: true, receipt: {
      protocol: "ojala_visible_cup_readings_receipt_v1", authority: "visible_snapshot_only",
      storeId: 1, deviceId: DEVICE, sourceFileSha256: hash(FIXTURE), readingsPersisted: 5,
      days: [{ businessDate: "2026-12-12", readings: 3, totalStoredReadings: 3 },
        { businessDate: "2026-12-14", readings: 2, totalStoredReadings: 2 }],
      physicalDeliveryCountCreated: false, salesCreated: false,
    } });
    const records = [];
    for (const day of result.receipt.days) {
      const doc = JSON.parse(store.objects.get(key(day.businessDate))!.text);
      expect(Object.keys(doc).sort()).toEqual(["schemaVersion", "protocol", "authority", "storeId", "deviceId", "businessDate", "records"].sort());
      expect(doc).toMatchObject({ schemaVersion: 1, protocol: "ojala_visible_cup_readings_v1", authority: "visible_snapshot_only", ...scope(day.businessDate) });
      records.push(...doc.records);
      const putIndex = store.calls.findIndex(call => call.type === "put" && call.key === key(day.businessDate));
      expect(store.calls[putIndex + 1]).toEqual({ type: "read", key: key(day.businessDate) });
    }
    expect(records.map(record => record.sourceLine)).toEqual(lines);
    expect(records.map(record => record.observedAt)).toEqual(lines.map(raw => JSON.parse(raw).observed_at));
    expect(records.map(record => record.visibleCups)).toEqual([2, 2, 1, 0, 2]);
    records.forEach(record => {
      expect(record.sourceLineSha256).toBe(hash(record.sourceLine));
      expect(record.receivedAt).toBe(NOW);
      expect(record.id).toBe(hash(`${DEVICE}/${new Date(record.observedAt).toISOString()}`));
      expect(Object.keys(record).sort()).toEqual(["id", "observedAt", "visibleCups", "labels", "sourceLine", "sourceLineSha256", "receivedAt"].sort());
    });
    expect(store.calls.every(call => call.key.startsWith(`private/visible-cup-readings/v1/store-1/${DEVICE}/`))).toBe(true);
    expect(store.puts().every(call => call.expected === null)).toBe(true);
  });
  it("repeated files are idempotent and do not overwrite reception times or create units", async () => {
    const store = new MemoryStore(); const first = await ingest(store);
    const original = Array.from(store.objects.entries()); store.calls = [];
    vi.setSystemTime("2026-12-15T02:00:00.000Z");
    expect(await ingest(store)).toEqual(first);
    expect(await ingest(store)).toEqual(first);
    expect(Array.from(store.objects.entries())).toEqual(original);
    expect(store.puts()).toEqual([]);
    expect(store.calls.map(call => call.type)).toEqual(Array(8).fill("read"));
  });
  it("preserves unknown labels and their exact spelling/whitespace, without a size taxonomy", async () => {
    const store = new MemoryStore(); const labels = ["otro tamaño 🥤", "  PINT sin calibrar  "];
    await ingest(store, line(undefined, 2, labels));
    expect((await read(store))!.latest!.labels).toEqual(labels);
  });
  it("zero is an actual reading, unlike a real 404", async () => {
    const store = new MemoryStore();
    expect(await read(store)).toBeNull();
    await ingest(store, lines[3]); store.calls = [];
    expect(await read(store)).toEqual({ ...scope(), source: "beelink_visible_cups_jsonl", authority: "visible_snapshot_only",
      records: [expect.objectContaining({ visibleCups: 0, labels: [], observedAt: "2026-12-14T16:29:47-07:00" })],
      latest: expect.objectContaining({ visibleCups: 0, labels: [] }), lastReadAt: NOW, physicalDeliveryCount: null });
    expect(store.calls).toEqual([{ type: "read", key: key() }]);
  });
  it("orders out-of-order batches by observation time, not receipt or input order", async () => {
    const store = new MemoryStore();
    await ingest(store, lines.slice().reverse().join("\n"));
    const view = await read(store);
    expect(view!.records.map(record => record.sourceLine)).toEqual(lines.slice(3));
    expect(view!.latest!.observedAt).toBe("2026-12-14T18:08:07-07:00");
    await ingest(store, line("2026-12-14T17:00:00-07:00"));
    expect((await read(store))!.latest).toEqual(view!.latest);
  });
  it("dedups semantic duplicates but retains the first raw line, including CR/whitespace", async () => {
    const store = new MemoryStore(); const first = `  ${lines[4]} \r`;
    const equivalent = JSON.stringify({ labels: ["pint", "pint"], visible_cups: 2, observed_at: "2026-12-15T01:08:07.000Z" });
    const result = await ingest(store, first + "\n" + equivalent + "\n");
    expect(result.receipt).toMatchObject({ readingsPersisted: 2, days: [{ readings: 2, totalStoredReadings: 1, businessDate: "2026-12-14" }] });
    const record = (await read(store))!.latest!;
    expect(record.sourceLine).toBe(first);
    expect(record.sourceLineSha256).toBe(hash(first));
    expect(record.observedAt).toBe("2026-12-14T18:08:07-07:00");
    const before = store.objects.get(key()); store.calls = [];
    await ingest(store, equivalent);
    expect(store.objects.get(key())).toEqual(before); expect(store.puts()).toEqual([]);
  });
  it("does not collapse distinct sub-millisecond observations and normalizes equivalent precision", async () => {
    const store = new MemoryStore();
    await ingest(store, [line("2026-12-15T01:08:07.0002Z"), line("2026-12-15T01:08:07.00010Z"), line("2026-12-14T18:08:07.000100-07:00")].join("\n"));
    const records = (await read(store))!.records;
    expect(records).toHaveLength(2);
    expect(records.map(record => record.observedAt)).toEqual(["2026-12-15T01:08:07.00010Z", "2026-12-15T01:08:07.0002Z"]);
    expect(new Set(records.map(record => record.id)).size).toBe(2);
  });
  it("appends using the exact current strong ETag and leaves prior records unchanged", async () => {
    const store = new MemoryStore(); await ingest(store, lines[3]);
    const original = store.objects.get(key())!; const firstRecord = JSON.parse(original.text).records[0]; store.calls = [];
    const result = await ingest(store, lines[4]);
    expect(result.receipt.days).toEqual([{ businessDate: "2026-12-14", readings: 1, totalStoredReadings: 2 }]);
    expect(store.puts()[0].expected).toBe(original.etag);
    expect((await read(store))!.records[0]).toEqual(firstRecord);
  });
  it("never reads or changes existing legacy ledgers/photos/fences/analysis", async () => {
    const store = new MemoryStore();
    const foreignKey = `local-cup-ledger/v1/store-1/${DEVICE}/2026-12-14.json`;
    const legacy = { text: '{"serverFence":{"state":"held"},"sales":[{"id":123}],"physicalDeliveryCount":9}', etag: '"held"' };
    store.objects.set(foreignKey, legacy);
    const cancelledKey = `private/native-fence-cancellations/v1/store-1/${DEVICE}/${"a".repeat(64)}.json`;
    const cancelled = { text: '{"state":"cancelled","sqlOutcome":"indeterminate"}', etag: '"cancelled"' };
    store.objects.set(cancelledKey, cancelled);
    await ingest(store); await read(store);
    expect(store.objects.get(foreignKey)).toBe(legacy);
    expect(store.objects.get(cancelledKey)).toBe(cancelled);
    expect(store.calls.every(call => call.key.startsWith("private/visible-cup-readings/v1/"))).toBe(true);
  });
});

describe("strict input, observation integrity and scope", () => {
  it("validates only the proposed strict authenticated transport envelope", () => {
    const valid = { apiKey: "memory-only", ...input() };
    expect(visibleCupReadingsInput.parse(valid)).toEqual(valid);
    for (const changed of [{ apiKey: "" }, { apiKey: "a".repeat(2049) }, { apiKey: undefined }, { deviceId: DEVICE.toUpperCase().replace("00000000", "ABCDEFAB") },
      { deviceId: "../device" }, { jsonlText: "" }, { jsonlText: "a".repeat(524289) }, { storeId: 2 }, { authority: "sales" }, { businessDate: "2026-12-14" }]) {
      expect(visibleCupReadingsInput.safeParse({ ...valid, ...changed }).success).toBe(false);
    }
  });
  it.each([
    "", "\n", " ", "{", "[]", FIXTURE + "\n", lines[0] + "\n\n" + lines[1],
    JSON.stringify({ observedAt: "2026-12-14T18:00:00-07:00", visible_cups: 1, labels: ["pint"] }),
    JSON.stringify({ observed_at: "2026-12-14T18:00:00-07:00", visible_cups: 1, labels: ["pint"], storeId: 1 }),
    line("2026-12-14T18:00:00"), line("2026-02-30T18:00:00-07:00"), line("not-a-time"), line("2026-12-15T01:37:12Z"),
    line(undefined, -1, []), line(undefined, 1.1, ["pint"]), line(undefined, 1001, Array(1001).fill("pint")),
    line(undefined, 0, ["pint"]), line(undefined, 2, ["pint"]), line(undefined, 1, [""]), line(undefined, 1, ["  "]), line(undefined, 1, ["a".repeat(257)]),
    JSON.stringify({ observed_at: "2026-12-14T18:00:00-07:00", visible_cups: "1", labels: ["pint"] }),
    JSON.stringify({ observed_at: "2026-12-14T18:00:00-07:00", visible_cups: 1, labels: [null] }),
  ])("rejects invalid strict JSONL before I/O (%#)", async jsonlText => {
    const store = new MemoryStore();
    await expect(ingest(store, jsonlText)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(store.calls).toEqual([]);
  });
  it("accepts exactly the 120 second aware future tolerance, not 121 seconds", async () => {
    await expect(ingest(new MemoryStore(), line("2026-12-15T01:37:11.000Z"))).resolves.toMatchObject({ success: true });
    await expect(ingest(new MemoryStore(), line("2026-12-15T01:37:12.000Z"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(ingest(new MemoryStore(), line("2026-12-15T01:37:11.000001Z"))).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("enforces UTF-8 byte bounds, even when the character count fits", async () => {
    const store = new MemoryStore(); const jsonlText = line() + " ".repeat(1) + "\t" + "é".repeat(270000);
    expect(jsonlText.length).toBeLessThan(524288);
    await expect(ingest(store, jsonlText)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(store.calls).toEqual([]);
  });
  it.each([
    { id: 0, timezone: TENANT.timezone }, { id: Number.MAX_SAFE_INTEGER + 1, timezone: TENANT.timezone },
    { id: 1, timezone: "Invalid/Zone" }, { id: 1, timezone: "" }, { id: 1 }, { timezone: TENANT.timezone },
  ])("rejects invalid tenant %j before I/O", async tenant => {
    const store = new MemoryStore();
    await expect(ingest(store, FIXTURE, tenant as typeof TENANT)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(store.calls).toEqual([]);
  });
  it("does not allow authenticated API keys or client scope fields in domain input", async () => {
    const store = new MemoryStore();
    for (const extra of [{ apiKey: "secret" }, { storeId: 2 }, { deviceId: "../" }]) {
      await expect(ingestVisibleCupReadings(store, { ...input(), ...extra }, TENANT)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(store.calls).toEqual([]);
  });
  it("validates private key scope, calendar dates and lowercase UUIDs", () => {
    expect(visibleCupReadingsKey(scope())).toBe(`private/visible-cup-readings/v1/store-1/${DEVICE}/2026-12-14.json`);
    for (const extra of [{ storeId: 0 }, { businessDate: "2026-02-30" }, { businessDate: "2026-12-14/../" }, { deviceId: "ABCDEFAB-0000-4000-8000-000000000001" }, { deviceId: "../" }, { extra: true }]) {
      expect(() => visibleCupReadingsKey({ ...scope(), ...extra })).toThrow(VisibleCupReadingsError);
    }
  });
  it("groups by tenant timezone, not the source offset or UTC date", async () => {
    const mazatlan = new MemoryStore(); const utc = new MemoryStore();
    expect((await ingest(mazatlan)).receipt.days.map(day => [day.businessDate, day.readings])).toEqual([["2026-12-12", 3], ["2026-12-14", 2]]);
    expect((await ingest(utc, FIXTURE, { id: 1, timezone: "UTC" })).receipt.days.map(day => [day.businessDate, day.readings])).toEqual([["2026-12-12", 1], ["2026-12-13", 2], ["2026-12-14", 1], ["2026-12-15", 1]]);
    await expect(read(mazatlan, "2026-12-14", "UTC")).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
  it("handles timezone midnight boundaries and DST duplicate local clock times", async () => {
    const store = new MemoryStore();
    const batch = [line("2026-11-01T01:30:00-04:00"), line("2026-11-01T01:30:00-05:00"), line("2026-11-01T03:59:59Z")].join("\n");
    const result = await ingest(store, batch, { id: 1, timezone: "America/New_York" });
    expect(result.receipt.days.map(day => [day.businessDate, day.readings])).toEqual([["2026-10-31", 1], ["2026-11-01", 2]]);
    expect((await read(store, "2026-11-01", "America/New_York"))!.records).toHaveLength(2);
  });
  it("keeps separate authenticated tenants and devices", async () => {
    const store = new MemoryStore();
    await ingest(store, lines[4]); await ingest(store, lines[4], { ...TENANT, id: 2 });
    await ingestVisibleCupReadings(store, input(lines[4], OTHER_DEVICE), TENANT);
    expect(store.objects.size).toBe(3);
    expect((await readVisibleCupReadings(store, scope("2026-12-14", 2), TENANT.timezone))!.storeId).toBe(2);
    expect((await readVisibleCupReadings(store, scope("2026-12-14", 1, OTHER_DEVICE), TENANT.timezone))!.latest!.id).not.toBe((await read(store))!.latest!.id);
  });
  it.each([line("2026-12-14T18:08:07-07:00", 1), line("2026-12-14T18:08:07-07:00", 2, ["pint", "unknown"])])("same timestamp with different fields conflicts without overwriting (%#)", async changed => {
    const store = new MemoryStore(); await ingest(store, lines[4]); const original = store.objects.get(key()); store.calls = [];
    await expect(ingest(store, changed)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.objects.get(key())).toBe(original); expect(store.puts()).toEqual([]);
  });
  it("detects an intra-file identity conflict before any I/O", async () => {
    const store = new MemoryStore();
    await expect(ingest(store, lines[4] + "\n" + line("2026-12-15T01:08:07Z", 1))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.calls).toEqual([]);
  });
  it("preflights all day conflicts before persisting another day", async () => {
    const store = new MemoryStore(); await ingest(store, lines[4]); store.calls = [];
    await expect(ingest(store, lines[0] + "\n" + line("2026-12-14T18:08:07-07:00", 1))).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.objects.has(key("2026-12-12"))).toBe(false); expect(store.puts()).toEqual([]);
  });
});

describe("strong GET, bounded origin CAS and no false receipts", () => {
  it("acknowledges every submitted scene when another writer appends after PUT before GET", async () => {
    const store = new MemoryStore(); const competing = new MemoryStore();
    await ingest(competing, line("2026-12-14T18:10:00-07:00", 5, Array(5).fill("pint")));
    const appended = JSON.parse(competing.objects.get(key())!.text).records[0];
    const batch = [line("2026-12-14T18:00:00-07:00", 10, Array(10).fill("pint")),
      line("2026-12-14T18:01:00-07:00", 10, Array(10).fill("pint"))].join("\n");
    let advanced = false;
    store.readHook = (value, _count, objectKey) => {
      if (!value || advanced) return value;
      advanced = true;
      store.rewrite(objectKey, doc => { doc.records.push(appended); });
      return store.objects.get(objectKey)!;
    };
    expect((await ingest(store, batch)).receipt.days).toEqual([
      { businessDate: "2026-12-14", readings: 2, totalStoredReadings: 3 },
    ]);
    expect(store.puts()).toHaveLength(1);
    const confirmed = await read(store);
    expect(confirmed!.records.map(record => record.visibleCups)).toEqual([10, 10, 5]);
    expect(confirmed!.latest!.visibleCups).toBe(5);
    expect(confirmed!.physicalDeliveryCount).toBeNull();
  });
  it("simultaneous different ingests both receive receipts and preserve both scene identities", async () => {
    const store = new MemoryStore();
    const scenes = [line("2026-12-14T18:00:00-07:00", 10, Array(10).fill("pint")),
      line("2026-12-14T18:01:00-07:00", 10, Array(10).fill("pint"))];
    const results = await Promise.all(scenes.map(scene => ingest(store, scene)));
    expect(results.every(result => result.success && result.receipt.readingsPersisted === 1)).toBe(true);
    expect(results.every(result => result.receipt.physicalDeliveryCountCreated === false && result.receipt.salesCreated === false)).toBe(true);
    const view = await read(store);
    expect(view!.records.map(record => record.sourceLine)).toEqual(scenes);
    expect(view!.latest!.visibleCups).toBe(10);
    expect(new Set(view!.records.map(record => record.id)).size).toBe(2);
  });
  it("confirms read-only replay after a concurrent append while preserving the first raw line and reception", async () => {
    const store = new MemoryStore(); const competing = new MemoryStore();
    const first = `  ${lines[4]} \r`;
    await ingest(store, first);
    const original = JSON.parse(store.objects.get(key())!.text).records[0];
    vi.setSystemTime("2026-12-15T02:00:00.000Z");
    await ingest(competing, line("2026-12-14T18:10:00-07:00", 5, Array(5).fill("pint")));
    const appended = JSON.parse(competing.objects.get(key())!.text).records[0];
    store.calls = []; store.readCount = 0;
    store.readHook = (value, count, objectKey) => {
      if (count !== 2) return value;
      store.rewrite(objectKey, doc => { doc.records.push(appended); });
      return store.objects.get(objectKey)!;
    };
    const equivalent = JSON.stringify({ labels: ["pint", "pint"], visible_cups: 2, observed_at: "2026-12-15T01:08:07.000Z" });
    expect((await ingest(store, equivalent)).receipt.days[0].totalStoredReadings).toBe(2);
    expect(store.puts()).toEqual([]);
    expect((await read(store))!.records[0]).toEqual(original);
    expect((await read(store))!.latest!.visibleCups).toBe(5);
  });
  it.each(["weak", "missing", "unchanged"])("never acknowledges a larger replay with %s ETag evidence", async mode => {
    const store = new MemoryStore(); const competing = new MemoryStore();
    await ingest(store, lines[4]);
    const original = store.objects.get(key())!;
    await ingest(competing, line("2026-12-14T18:10:00-07:00"));
    const appended = JSON.parse(competing.objects.get(key())!.text).records[0];
    store.calls = []; store.readCount = 0;
    store.readHook = (value, count) => {
      if (count === 1) return value;
      const doc = JSON.parse(value!.text); doc.records.push(appended);
      return { text: JSON.stringify(doc), etag: mode === "weak" ? 'W/"weak"' : mode === "missing" ? "" : original.etag };
    };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(store.puts()).toEqual([]);
  });
  it("confirms a concurrent append after first conditional creation when the initial GET was forbidden", async () => {
    const store = new MemoryStore(); const competing = new MemoryStore();
    await ingest(competing, line("2026-12-14T18:10:00-07:00"));
    const appended = JSON.parse(competing.objects.get(key())!.text).records[0];
    let advanced = false;
    store.readHook = (value, _count, objectKey) => {
      if (!value) throw new LedgerStorageError("denied", "object_get", 403);
      if (advanced) return value;
      advanced = true;
      store.rewrite(objectKey, doc => { doc.records.push(appended); });
      return store.objects.get(objectKey)!;
    };
    expect((await ingest(store, lines[4])).receipt.days[0].totalStoredReadings).toBe(2);
    expect(store.puts()).toHaveLength(1);
    expect(store.puts()[0].expected).toBeNull();
  });
  it.each(["timeout", "403"])("recovers a persisted reading after post-PUT GET %s with zero additional replay writes", async mode => {
    const store = new MemoryStore();
    store.readHook = value => {
      if (!value) return null;
      if (mode === "403") throw new LedgerStorageError("private", "object_get", 403);
      throw Error("readback_timeout");
    };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(store.puts()).toHaveLength(1);
    expect(store.calls.map(call => call.type)).toEqual(mode === "timeout"
      ? ["read", "put", "read", "read"] : ["read", "put", "read"]);
    const original = store.objects.get(key())!;
    store.readHook = undefined; store.calls = [];
    vi.setSystemTime("2026-12-15T02:00:00.000Z");
    expect((await ingest(store, lines[4])).receipt.readingsPersisted).toBe(1);
    expect(store.objects.get(key())).toEqual(original);
    expect(store.puts()).toEqual([]);
    await ingest(store, line("2026-12-14T18:10:00-07:00", 5, Array(5).fill("pint")));
    const view = await read(store);
    expect(view!.records[0]).toEqual(JSON.parse(original.text).records[0]);
    expect(view!.latest!.visibleCups).toBe(5);
  });
  it("recovers a persisted PUT whose response was lost without an additional replay write", async () => {
    const store = new MemoryStore();
    store.putHook = (objectKey, text, expected) => {
      expect(expected).toBeNull();
      store.objects.set(objectKey, { text, etag: `"${hash(text)}"` });
      throw Error("response_lost_after_origin_persisted");
    };
    expect((await ingest(store, lines[4])).receipt.days).toEqual([
      { businessDate: "2026-12-14", readings: 1, totalStoredReadings: 1 },
    ]);
    expect(store.calls.map(call => call.type)).toEqual(["read", "put", "read"]);
    const original = store.objects.get(key())!;
    store.putHook = undefined; store.calls = [];
    vi.setSystemTime("2026-12-15T02:00:00.000Z");
    expect((await ingest(store, lines[4])).receipt.readingsPersisted).toBe(1);
    expect(store.objects.get(key())).toEqual(original);
    expect(store.puts()).toEqual([]);
    await ingest(store, line("2026-12-14T18:10:00-07:00", 5, Array(5).fill("pint")));
    expect((await read(store))!.records[0]).toEqual(JSON.parse(original.text).records[0]);
    expect((await read(store))!.latest!.visibleCups).toBe(5);
  });
  it.each([false, true])("confirms persisted append with lost PUT ACK and concurrent advance=%s, preserving original rows", async advance => {
    const store = new MemoryStore(); const competing = new MemoryStore();
    await ingest(store, lines[3]);
    const original = JSON.parse(store.objects.get(key())!.text).records[0];
    await ingest(competing, line("2026-12-14T18:10:00-07:00", 5, Array(5).fill("pint")));
    const appended = JSON.parse(competing.objects.get(key())!.text).records[0];
    const previousEtag = store.objects.get(key())!.etag;
    store.calls = []; store.readCount = 0;
    store.putHook = (objectKey, text, expected) => {
      expect(expected).toBe(previousEtag);
      store.objects.set(objectKey, { text, etag: `"${hash(text)}"` });
      if (advance) store.rewrite(objectKey, doc => { doc.records.push(appended); });
      throw new LedgerStorageError("ledger_storage_write_failed_500", "object_put", 500);
    };
    expect((await ingest(store, `  ${lines[4]} \r`)).receipt.days[0].totalStoredReadings).toBe(advance ? 3 : 2);
    expect(store.calls.map(call => call.type)).toEqual(["read", "put", "read"]);
    const persisted = store.objects.get(key())!;
    expect(JSON.parse(persisted.text).records[0]).toEqual(original);
    expect(JSON.parse(persisted.text).records[1]).toMatchObject({ sourceLine: `  ${lines[4]} \r`, receivedAt: NOW });
    store.putHook = undefined; store.calls = []; store.readHook = undefined;
    vi.setSystemTime("2026-12-15T02:00:00.000Z");
    await ingest(store, lines[4]);
    expect(store.puts()).toEqual([]);
    expect(store.objects.get(key())).toEqual(persisted);
    await ingest(store, line("2026-12-14T18:11:00-07:00", 5, Array(5).fill("pint")));
    expect((await read(store))!.records).toHaveLength(advance ? 4 : 3);
    expect((await read(store))!.latest!.visibleCups).toBe(5);
  });
  it.each(["timeout", "500"])("reconciles transient post-PUT GET %s in the same call with exactly one additional GET", async mode => {
    const store = new MemoryStore();
    store.readHook = (value, count) => {
      if (count !== 2) return value;
      if (mode === "500") throw new LedgerStorageError("ledger_storage_read_failed_500", "object_get", 500);
      throw new DOMException("private signed URL", "TimeoutError");
    };
    expect((await ingest(store, lines[4])).receipt.days[0].totalStoredReadings).toBe(1);
    expect(store.calls.map(call => call.type)).toEqual(["read", "put", "read", "read"]);
    const original = store.objects.get(key())!;
    store.calls = []; store.readHook = undefined;
    vi.setSystemTime("2026-12-15T02:00:00.000Z");
    await ingest(store, lines[4]);
    expect(store.puts()).toEqual([]); expect(store.objects.get(key())).toEqual(original);
  });
  it("confirms intact concurrent append during the one additional post-PUT GET", async () => {
    const store = new MemoryStore(); const competing = new MemoryStore();
    await ingest(competing, line("2026-12-14T18:10:00-07:00"));
    const appended = JSON.parse(competing.objects.get(key())!.text).records[0];
    store.readHook = (value, count, objectKey) => {
      if (count === 2) throw Error("transient_read_failure");
      if (count === 3) {
        store.rewrite(objectKey, doc => { doc.records.push(appended); });
        return store.objects.get(objectKey)!;
      }
      return value;
    };
    expect((await ingest(store, lines[4])).receipt.days[0].totalStoredReadings).toBe(2);
    expect(store.calls.map(call => call.type)).toEqual(["read", "put", "read", "read"]);
  });
  it.each(["timeout", "403", "missing", "corrupt", "weak", "mismatch"])("never acknowledges %s on the only additional GET or performs more reads/writes", async mode => {
    const store = new MemoryStore();
    store.readHook = (value, count) => {
      if (count === 1) return value;
      if (count === 2 || mode === "timeout") throw Error("transient_read_failure");
      if (mode === "403") throw new LedgerStorageError("private forbidden body", "object_get", 403);
      if (mode === "missing") return null;
      if (mode === "corrupt") return { ...value!, text: "{" };
      if (mode === "weak") return { ...value!, etag: 'W/"weak"' };
      return { ...value!, text: value!.text + " " };
    };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(store.calls.map(call => call.type)).toEqual(["read", "put", "read", "read"]);
  });
  it.each(["lost_ack", "transient_get"])("first conditional creation handles %s after initial forbidden GET without another PUT", async mode => {
    const store = new MemoryStore();
    store.readHook = (value, count) => {
      if (count === 1) throw new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403);
      if (mode === "transient_get" && count === 2) throw Error("transient_read_failure");
      return value;
    };
    if (mode === "lost_ack") store.putHook = (objectKey, text, expected) => {
      expect(expected).toBeNull();
      store.objects.set(objectKey, { text, etag: `"${hash(text)}"` });
      throw Error("response_lost_after_origin_persisted");
    };
    expect((await ingest(store, lines[4])).receipt.readingsPersisted).toBe(1);
    expect(store.puts()).toHaveLength(1); expect(store.puts()[0].expected).toBeNull();
    expect(store.calls.map(call => call.type)).toEqual(mode === "lost_ack"
      ? ["read", "put", "read"] : ["read", "put", "read", "read"]);
  });
  it.each(["timeout", "missing", "corrupt"])("first conditional creation with lost ACK and %s readback never confirms or dispatches again", async mode => {
    const store = new MemoryStore();
    store.readHook = (value, count) => {
      if (count === 1) throw new LedgerStorageError("private denied", "object_get", 403);
      if (mode === "timeout") throw Error("read_timeout");
      if (mode === "missing") return null;
      return { ...value!, text: "{" };
    };
    store.putHook = (objectKey, text) => {
      store.objects.set(objectKey, { text, etag: `"${hash(text)}"` });
      throw Error("response_lost_after_origin_persisted");
    };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(store.calls.map(call => call.type)).toEqual(["read", "put", "read"]);
  });
  it.each(["403", "timeout", "missing", "corrupt", "weak", "different_raw", "different_receivedAt", "tenant"])("lost PUT ACK never acknowledges %s reconciliation evidence or retries a second GET", async mode => {
    const store = new MemoryStore();
    store.putHook = (objectKey, text) => {
      store.objects.set(objectKey, { text, etag: `"${hash(text)}"` });
      throw Error("private_lost_ack");
    };
    store.readHook = (value, count) => {
      if (count === 1) return value;
      if (mode === "403") throw new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403);
      if (mode === "timeout") throw Error("read_timeout");
      if (mode === "missing") return null;
      if (mode === "corrupt") return { ...value!, text: "{" };
      if (mode === "weak") return { ...value!, etag: 'W/"weak"' };
      const doc = JSON.parse(value!.text);
      if (mode === "different_raw") {
        doc.records[0].sourceLine += " "; doc.records[0].sourceLineSha256 = hash(doc.records[0].sourceLine);
      }
      if (mode === "different_receivedAt") doc.records[0].receivedAt = "2026-12-15T01:34:00.000Z";
      if (mode === "tenant") doc.storeId = 2;
      const text = JSON.stringify(doc);
      return { text, etag: `"${hash(text)}"` };
    };
    await expect(ingest(store, lines[4])).rejects.toBeInstanceOf(VisibleCupReadingsError);
    expect(store.calls.map(call => call.type)).toEqual(["read", "put", "read"]);
    const original = store.objects.get(key());
    store.readHook = undefined; store.putHook = undefined; store.calls = [];
    await expect(ingest(store, lines[4])).resolves.toMatchObject({ success: true });
    expect(store.puts()).toEqual([]); expect(store.objects.get(key())).toEqual(original);
  });
  it("simultaneous identical ingests both confirm when the first persisted PUT loses its ACK", async () => {
    const store = new MemoryStore();
    let lost = false;
    store.putHook = (objectKey, text, expected) => {
      if (lost) return;
      lost = true; expect(expected).toBeNull();
      store.objects.set(objectKey, { text, etag: `"${hash(text)}"` });
      throw Error("persisted_put_ack_lost");
    };
    const results = await Promise.all([ingest(store, lines[4]), ingest(store, lines[4])]);
    expect(results[0]).toEqual(results[1]);
    expect(store.puts()).toHaveLength(2); // The second writer loses its preflight CAS, then replays read-only.
    expect((await read(store))!.records).toHaveLength(1);
  });
  it("simultaneous different scenes receive ACKs even when one persisted PUT loses its response", async () => {
    const store = new MemoryStore(); let lost = false;
    const scenes = [line("2026-12-14T18:00:00-07:00", 10, Array(10).fill("pint")),
      line("2026-12-14T18:01:00-07:00", 10, Array(10).fill("pint"))];
    store.putHook = (objectKey, text) => {
      if (lost) return;
      lost = true;
      store.objects.set(objectKey, { text, etag: `"${hash(text)}"` });
      throw Error("response_lost_after_origin_persisted");
    };
    const results = await Promise.all(scenes.map(scene => ingest(store, scene)));
    expect(results.every(result => result.success)).toBe(true);
    const records = (await read(store))!.records;
    expect(records.map(record => record.sourceLine)).toEqual(scenes);
    expect(new Set(records.map(record => record.id)).size).toBe(2);
  });
  it("two scenes with 10 visible cups yield latest 10, then a next scene yields latest 5, never a sum", async () => {
    const store = new MemoryStore();
    const first = line("2026-12-14T18:00:00-07:00", 10, Array(10).fill("pint"));
    const second = line("2026-12-14T18:01:00-07:00", 10, Array(10).fill("pint"));
    await ingest(store, `${first}\n${second}`);
    expect((await read(store))!.latest!.visibleCups).toBe(10);
    expect((await read(store))!.records).toHaveLength(2);
    await ingest(store, line("2026-12-14T18:02:00-07:00", 5, Array(5).fill("pint")));
    const view = await read(store);
    expect(view!.latest!.visibleCups).toBe(5);
    expect(view!.records.map(record => record.visibleCups)).toEqual([10, 10, 5]);
    expect(view!.physicalDeliveryCount).toBeNull();
    expect(store.calls.every(call => call.key.startsWith("private/visible-cup-readings/v1/"))).toBe(true);
  });
  it.each([
    ["missing requested identity", (doc: any) => { doc.records.shift(); }],
    ["changed identity", (doc: any) => {
      const record = doc.records[0]; record.observedAt = "2026-12-14T17:59:59-07:00";
      record.sourceLine = line(record.observedAt, record.visibleCups, record.labels);
      record.sourceLineSha256 = hash(record.sourceLine);
      record.id = hash(`${DEVICE}/${new Date(record.observedAt).toISOString()}`);
    }],
    ["changed cups", (doc: any) => {
      const record = doc.records[0]; record.visibleCups = 0; record.labels = [];
      record.sourceLine = line(record.observedAt, record.visibleCups, record.labels);
      record.sourceLineSha256 = hash(record.sourceLine);
    }],
    ["changed labels", (doc: any) => {
      const record = doc.records[0]; record.labels = ["unknown"];
      record.sourceLine = line(record.observedAt, record.visibleCups, record.labels);
      record.sourceLineSha256 = hash(record.sourceLine);
    }],
    ["changed equivalent timestamp", (doc: any) => {
      const record = doc.records[0]; record.observedAt = new Date(record.observedAt).toISOString();
      record.sourceLine = line(record.observedAt, record.visibleCups, record.labels);
      record.sourceLineSha256 = hash(record.sourceLine);
    }],
    ["changed original raw bytes and hash", (doc: any) => {
      doc.records[0].sourceLine += " "; doc.records[0].sourceLineSha256 = hash(doc.records[0].sourceLine);
    }],
    ["changed original receivedAt", (doc: any) => { doc.records[0].receivedAt = "2026-12-15T01:34:00.000Z"; }],
    ["invalid unrelated append hash", (doc: any) => { doc.records.at(-1).sourceLineSha256 = "a".repeat(64); }],
    ["duplicate appended identity", (doc: any) => { doc.records.push(doc.records.at(-1)); }],
    ["foreign tenant", (doc: any) => { doc.storeId = 2; }],
    ["foreign device", (doc: any) => { doc.deviceId = OTHER_DEVICE; }],
    ["wrong business date", (doc: any) => { doc.businessDate = "2026-12-13"; }],
  ] as const)("never acknowledges a larger readback with %s", async (_name, mutate) => {
    const store = new MemoryStore(); const competing = new MemoryStore();
    await ingest(competing, [line("2026-12-14T18:10:00-07:00"), line("2026-12-14T18:11:00-07:00")].join("\n"));
    const appended = JSON.parse(competing.objects.get(key())!.text).records;
    store.readHook = value => {
      if (!value) return null;
      const doc = JSON.parse(value.text);
      doc.records.push(...appended); mutate(doc);
      const text = JSON.stringify(doc);
      return { text, etag: `"${hash(text)}"` };
    };
    await expect(ingest(store, line())).rejects.toBeInstanceOf(VisibleCupReadingsError);
    expect(store.puts()).toHaveLength(1);
  });
  it("never acknowledges an append that dropped a pre-existing row even when all submitted rows remain", async () => {
    const store = new MemoryStore(); const competing = new MemoryStore();
    await ingest(store, lines[3]);
    await ingest(competing, [line("2026-12-14T18:10:00-07:00"), line("2026-12-14T18:11:00-07:00")].join("\n"));
    const appended = JSON.parse(competing.objects.get(key())!.text).records;
    store.readHook = value => {
      if (!value || JSON.parse(value.text).records.length !== 2) return value;
      const doc = JSON.parse(value.text); doc.records.shift(); doc.records.push(...appended);
      const text = JSON.stringify(doc);
      return { text, etag: `"${hash(text)}"` };
    };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(JSON.parse(store.objects.get(key())!.text).records.map((record: any) => record.visibleCups)).toEqual([0, 2]);
  });
  it.each([undefined, { conditionalPutAtOrigin: true }, { stableObjectIdentity: true }, { conditionalPutAtOrigin: false, stableObjectIdentity: true }])("fails closed without required adapter capabilities (%#)", async capabilities => {
    const store = { read: vi.fn(), compareAndPut: vi.fn(), objectFenceCapabilities: capabilities } as unknown as LocalLedgerBlobStore;
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    await expect(read(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(store.read).not.toHaveBeenCalled(); expect(store.compareAndPut).not.toHaveBeenCalled();
  });
  it.each(["", 'W/"weak"', "unquoted", '""', '"injected\nheader"'])("rejects missing/weak/invalid GET ETags before any overwrite (%#)", async etag => {
    const store = new MemoryStore(); await ingest(store, lines[3]); store.calls = [];
    store.readHook = value => value && ({ ...value, etag });
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    await expect(read(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(store.puts()).toEqual([]);
  });
  it("retries competing writers with a fresh GET and fresh ETag, never loses their records", async () => {
    const store = new MemoryStore(); await ingest(store, lines[3]); store.calls = [];
    const competing = line("2026-12-14T17:00:00-07:00");
    const other = new MemoryStore(); await ingest(other, competing); const competingRecord = JSON.parse(other.objects.get(key())!.text).records[0];
    let first = true;
    store.putHook = objectKey => {
      if (!first) return; first = false;
      store.rewrite(objectKey, doc => { doc.records.push(competingRecord); });
      throw new LedgerConflict("competing_writer");
    };
    const result = await ingest(store, lines[4]);
    expect(result.receipt.days[0].totalStoredReadings).toBe(3);
    expect(store.puts()).toHaveLength(2);
    expect(store.puts()[1].expected).not.toBe(store.puts()[0].expected);
    expect((await read(store))!.records.map(record => record.visibleCups)).toEqual([0, 1, 2]);
  });
  it("stops after three CAS conflicts and does not issue a receipt", async () => {
    const store = new MemoryStore(); store.putHook = () => { throw new LedgerConflict("always_conflict"); };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.puts()).toHaveLength(3); expect(store.objects.size).toBe(0);
  });
  it("allows the third CAS attempt after two conflicts", async () => {
    const store = new MemoryStore(); let conflicts = 0;
    store.putHook = () => { if (conflicts++ < 2) throw new LedgerConflict("retry"); };
    await expect(ingest(store, lines[4])).resolves.toMatchObject({ success: true });
    expect(store.puts()).toHaveLength(3);
  });
  it("rejects newly discovered semantic conflict after losing CAS", async () => {
    const store = new MemoryStore(); const other = new MemoryStore();
    await ingest(other, line("2026-12-14T18:08:07-07:00", 1));
    store.putHook = objectKey => { store.objects.set(objectKey, other.objects.get(objectKey)!); throw new LedgerConflict("competing_identity"); };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "CONFLICT" });
    expect(store.puts()).toHaveLength(1);
  });
  it("simultaneous identical ingests dedup to one reading", async () => {
    const store = new MemoryStore();
    const result = await Promise.all([ingest(store, lines[4]), ingest(store, lines[4])]);
    expect(result[0]).toEqual(result[1]); expect((await read(store))!.records).toHaveLength(1);
  });
  it.each([new Error("ambiguous timeout https://secret.invalid/?key=secret"), new LedgerStorageError("secret body", "object_put", 403), new Error("generic409")])("does not retry ambiguous or forbidden PUT as a CAS conflict (%#)", async failure => {
    const store = new MemoryStore(); store.putHook = () => { throw failure; };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "Visible cup readings conditional write unconfirmed" });
    expect(store.puts()).toHaveLength(1);
  });
  it("403 is never absence and messages never contain upstream URLs/secrets", async () => {
    const store = new MemoryStore(); store.readHook = () => { throw new LedgerStorageError("https://private.invalid/?token=secret", "object_get", 403); };
    await expect(read(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "Visible cup readings GET unavailable" });
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "Visible cup readings GET unavailable" });
    expect(store.puts()).toHaveLength(1);expect(store.puts()[0].expected).toBeNull();
  });
  it("allows first conditional origin creation when a missing object's GET is forbidden, not inferred absent",async()=>{
    const store=new MemoryStore();store.readHook=value=>{if(!value)throw new LedgerStorageError("denied","object_get",403);return value;};
    expect((await ingest(store,lines[4])).receipt.readingsPersisted).toBe(1);
    expect(store.puts()).toHaveLength(1);expect(store.puts()[0].expected).toBeNull();
    expect((await read(store))!.records).toHaveLength(1);
  });
  it("never overwrites an existing unreadable object during first conditional creation",async()=>{
    const store=new MemoryStore();await ingest(store,lines[3]);const original=store.objects.get(key());store.calls=[];
    store.readHook=()=>{throw new LedgerStorageError("denied","object_get",403);};
    await expect(ingest(store,lines[4])).rejects.toMatchObject({code:"INTERNAL_SERVER_ERROR"});
    expect(store.puts()).toHaveLength(1);expect(store.puts()[0].expected).toBeNull();expect(store.objects.get(key())).toBe(original);
  });
  it("does not accept wrong first-create readback after an unreadable initial GET",async()=>{
    const store=new MemoryStore();store.readHook=value=>{if(!value)throw new LedgerStorageError("denied","object_get",403);return {...value,text:value.text+" "};};
    await expect(ingest(store,lines[4])).rejects.toMatchObject({code:"INTERNAL_SERVER_ERROR",message:"Visible cup readings first exact GET readback mismatch"});
    expect(store.puts()).toHaveLength(1);
  });
  it.each(["absence", "weak", "bytes", "corrupt", "403"])("does not acknowledge post-PUT %s readback", async mode => {
    const store = new MemoryStore();
    store.readHook = value => {
      if (!value) return null;
      if (mode === "absence") return null;
      if (mode === "weak") return { ...value, etag: 'W/"weak"' };
      if (mode === "bytes") return { ...value, text: value.text + " " };
      if (mode === "corrupt") return { ...value, text: "{" };
      throw new LedgerStorageError("private URL", "object_get", 403);
    };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(store.puts()).toHaveLength(1);
  });
  it("rejects structurally valid but different exact bytes after PUT", async () => {
    const store = new MemoryStore(); store.readHook = value => {
      if (!value) return null;
      const document = JSON.parse(value.text); document.records[0].receivedAt = "2026-12-15T01:34:00.000Z";
      return { ...value, text: JSON.stringify(document) };
    };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
  });
  it.each(["absence", "etag", "bytes"])("rejects duplicate replay GET %s drift without a PUT", async mode => {
    const store = new MemoryStore(); await ingest(store, lines[4]); store.calls = []; store.readCount = 0;
    store.readHook = (value, count) => {
      if (count === 1) return value;
      if (mode === "absence") return null;
      return { ...value!, text: value!.text + (mode === "bytes" ? " " : ""), etag: mode === "etag" ? '"drift"' : value!.etag };
    };
    await expect(ingest(store, lines[4])).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(store.puts()).toEqual([]);
  });
  it("does not fabricate a cross-day receipt if a later day write fails", async () => {
    const store = new MemoryStore(); store.putHook = objectKey => { if (objectKey === key()) throw Error("late_failure"); };
    await expect(ingest(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" });
    expect(store.objects.has(key("2026-12-12"))).toBe(true);
    expect(store.objects.has(key())).toBe(false);
    // There is no cross-object transaction; a retry safely completes the batch.
    store.putHook = undefined; expect((await ingest(store)).receipt.readingsPersisted).toBe(5);
  });
});

describe("safe optional failure diagnostics, never private causes", () => {
  it.each([
    [new LedgerStorageError("ledger_storage_read_failed_403", "object_get", 403), { stage: "object_get", blockerCode: "ledger_storage_read_failed", upstreamStatus: 403 }],
    [new LedgerStorageError("https://private.invalid/?token=private-secret", "object_get", 403), { stage: "object_get", blockerCode: "ledger_storage_read_failed", upstreamStatus: 403 }],
    [new Error("Storage signed URL failed (503): private-secret https://private.invalid"), { stage: "presign_get", blockerCode: "storage_signed_url_request_failed", upstreamStatus: 503 }],
    [new DOMException("private-secret", "TimeoutError"), { stage: "object_get", blockerCode: "request_interrupted" }],
    [new Error("private-secret https://private.invalid"), { stage: "object_get", blockerCode: "unclassified_failure" }],
    [new LedgerStorageError("private-secret", "object_get", 999), { stage: "object_get", blockerCode: "unclassified_failure" }],
  ] as const)("classifies GET failure safely (%#)", async (failure, diagnostic) => {
    const store = new MemoryStore(); store.readHook = () => { throw failure; };
    const error = await read(store).catch(error => error);
    expect(error).toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "Visible cup readings GET unavailable", diagnostic });
    expect(Object.keys(error.diagnostic).sort()).toEqual(Object.keys(diagnostic).sort());
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toMatch(/private-secret|private\.invalid|token=/);
    expect(store.puts()).toEqual([]);
  });
  it.each([
    [new LedgerStorageError("ledger_storage_write_failed_500", "object_put", 500), { stage: "object_put", blockerCode: "ledger_storage_write_failed", upstreamStatus: 500 }],
    [new LedgerStorageError("private-secret", "object_put", 403), { stage: "object_put", blockerCode: "ledger_storage_write_failed", upstreamStatus: 403 }],
    [new LedgerStorageError("private-secret", "presign_put", 502), { stage: "presign_put", blockerCode: "ledger_storage_presign_failed", upstreamStatus: 502 }],
    [new Error("native_rebind_object_fence_cas_ack_unconfirmed"), { stage: "object_put", blockerCode: "native_rebind_object_fence_cas_ack_unconfirmed" }],
    [new Error("private-secret https://private.invalid/?token=private-secret"), { stage: "object_put", blockerCode: "unclassified_failure" }],
  ] as const)("preserves safe PUT diagnostic when the independent GET proves no persisted candidate (%#)", async (failure, diagnostic) => {
    const store = new MemoryStore(); store.putHook = () => { throw failure; };
    const error = await ingest(store, lines[4]).catch(error => error);
    expect(error).toMatchObject({ code: "INTERNAL_SERVER_ERROR", message: "Visible cup readings conditional write unconfirmed", diagnostic });
    expect(Object.keys(error.diagnostic).sort()).toEqual(Object.keys(diagnostic).sort());
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toMatch(/private-secret|private\.invalid|token=/);
    expect(store.calls.map(call => call.type)).toEqual(["read", "put", "read"]);
  });
  it("reports fixed safe validation blockers rather than raw parser or document contents", async () => {
    const store = new MemoryStore();
    await expect(ingest(store, "private-secret")).rejects.toMatchObject({ diagnostic: { stage: "reference_validation", blockerCode: "visible_input_invalid" } });
    store.objects.set(key(), { text: "private-secret", etag: '"strong"' });
    await expect(read(store)).rejects.toMatchObject({ diagnostic: { stage: "stored_validation", blockerCode: "visible_stored_document_invalid" } });
    store.objects.clear();
    await ingest(store, lines[4]);
    store.rewrite(key(), doc => { doc.records[0].sourceLineSha256 = "a".repeat(64); });
    await expect(read(store)).rejects.toMatchObject({ diagnostic: { stage: "stored_validation", blockerCode: "visible_stored_integrity_invalid" } });
    store.rewrite(key(), doc => { doc.storeId = 2; });
    await expect(read(store)).rejects.toMatchObject({ diagnostic: { stage: "stored_validation", blockerCode: "visible_stored_scope_conflict" } });
  });
});

describe("strict persisted document queries, always zero PUT", () => {
  it("returns latest null for a valid empty persisted document", async () => {
    const store = new MemoryStore(); await ingest(store, lines[4]); store.rewrite(key(), doc => { doc.records = []; }); store.calls = [];
    expect(await read(store)).toMatchObject({ records: [], latest: null, physicalDeliveryCount: null }); expect(store.puts()).toEqual([]);
  });
  it.each([
    ["protocol", (doc: any) => { doc.protocol = "legacy"; }, "INTERNAL_SERVER_ERROR"],
    ["authority", (doc: any) => { doc.authority = "physical"; }, "INTERNAL_SERVER_ERROR"],
    ["version", (doc: any) => { doc.schemaVersion = 2; }, "INTERNAL_SERVER_ERROR"],
    ["extra document fields", (doc: any) => { doc.sales = 2; }, "INTERNAL_SERVER_ERROR"],
    ["tenant", (doc: any) => { doc.storeId = 2; }, "CONFLICT"],
    ["device", (doc: any) => { doc.deviceId = OTHER_DEVICE; }, "CONFLICT"],
    ["date", (doc: any) => { doc.businessDate = "2026-12-13"; }, "CONFLICT"],
    ["raw hash", (doc: any) => { doc.records[0].sourceLineSha256 = "a".repeat(64); }, "INTERNAL_SERVER_ERROR"],
    ["record id", (doc: any) => { doc.records[0].id = "b".repeat(64); }, "INTERNAL_SERVER_ERROR"],
    ["record count", (doc: any) => { doc.records[0].visibleCups = 99; }, "INTERNAL_SERVER_ERROR"],
    ["record labels", (doc: any) => { doc.records[0].labels = ["unknown"]; }, "INTERNAL_SERVER_ERROR"],
    ["original timestamp", (doc: any) => { doc.records[0].observedAt = "2026-12-15T01:08:07Z"; }, "INTERNAL_SERVER_ERROR"],
    ["extra record fields", (doc: any) => { doc.records[0].cupUnitIds = ["invented"]; }, "INTERNAL_SERVER_ERROR"],
    ["duplicate ids", (doc: any) => { doc.records.push(doc.records[0]); }, "INTERNAL_SERVER_ERROR"],
    ["future receipt", (doc: any) => { doc.records[0].receivedAt = "2999-01-01T00:00:00.000Z"; }, "INTERNAL_SERVER_ERROR"],
    ["invalid receipt", (doc: any) => { doc.records[0].receivedAt = "yesterday"; }, "INTERNAL_SERVER_ERROR"],
    ["noncanonical receipt", (doc: any) => { doc.records[0].receivedAt = "2026-12-15T01:35:11Z"; }, "INTERNAL_SERVER_ERROR"],
    ["receipt predates observation", (doc: any) => { doc.records[0].receivedAt = "2026-12-12T00:00:00.000Z"; }, "INTERNAL_SERVER_ERROR"],
    ["invalid raw source JSON", (doc: any) => { doc.records[0].sourceLine = "{"; doc.records[0].sourceLineSha256 = hash("{"); }, "INTERNAL_SERVER_ERROR"],
    ["multiline source", (doc: any) => { doc.records[0].sourceLine += "\n"; doc.records[0].sourceLineSha256 = hash(doc.records[0].sourceLine); }, "INTERNAL_SERVER_ERROR"],
    ["raw source extra fields", (doc: any) => { const source = JSON.parse(doc.records[0].sourceLine); source.sales = 1; doc.records[0].sourceLine = JSON.stringify(source); doc.records[0].sourceLineSha256 = hash(doc.records[0].sourceLine); }, "INTERNAL_SERVER_ERROR"],
  ] as const)("rejects stored %s corruption without a PUT", async (_name, mutate, code) => {
    const store = new MemoryStore(); await ingest(store, lines[4]); store.rewrite(key(), mutate); store.calls = [];
    await expect(read(store)).rejects.toMatchObject({ code }); expect(store.puts()).toEqual([]);
  });
  it("rejects future observed_at even when rawline, hash and id are self-consistent", async () => {
    const store = new MemoryStore(); await ingest(store, lines[4]);
    store.rewrite(key(), doc => {
      const record = doc.records[0]; record.observedAt = "2026-12-14T18:39:00-07:00";
      record.sourceLine = line(record.observedAt, 2, record.labels); record.sourceLineSha256 = hash(record.sourceLine);
      record.id = hash(`${DEVICE}/${new Date(record.observedAt).toISOString()}`);
    }); store.calls = [];
    await expect(read(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(store.puts()).toEqual([]);
  });
  it("rejects wrong-day observations even with self-consistent source fields and ids", async () => {
    const store = new MemoryStore(); await ingest(store, lines[4]);
    store.rewrite(key(), doc => {
      const record = doc.records[0]; record.observedAt = "2026-12-13T18:08:07-07:00";
      record.sourceLine = line(record.observedAt, 2, record.labels); record.sourceLineSha256 = hash(record.sourceLine);
      record.id = hash(`${DEVICE}/${new Date(record.observedAt).toISOString()}`);
    }); store.calls = [];
    await expect(read(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(store.puts()).toEqual([]);
  });
  it("rejects unsorted stored observations rather than silently repairing a query", async () => {
    const store = new MemoryStore(); await ingest(store, lines.slice(3).join("\n"));
    store.rewrite(key(), doc => { doc.records.reverse(); }); store.calls = [];
    await expect(read(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(store.puts()).toEqual([]);
  });
  it("rejects malformed stored JSON without writing", async () => {
    const store = new MemoryStore(); store.objects.set(key(), { text: "{", etag: '"strong"' });
    await expect(read(store)).rejects.toMatchObject({ code: "INTERNAL_SERVER_ERROR" }); expect(store.puts()).toEqual([]);
  });
  it("rejects bad read scope/timezone before I/O", async () => {
    const store = new MemoryStore();
    await expect(readVisibleCupReadings(store, { ...scope(), businessDate: "2026-02-30" }, TENANT.timezone)).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(read(store, "2026-12-14", "Invalid/Zone")).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(store.calls).toEqual([]);
  });
});
