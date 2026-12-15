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
    const legacy = { text: '{"serverFence":{"state":"held"}}', etag: '"held"' };
    store.objects.set(foreignKey, legacy);
    await ingest(store); await read(store);
    expect(store.objects.get(foreignKey)).toBe(legacy);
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
