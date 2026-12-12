import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { createHash } from "node:crypto";
import { createNativeInboxTask, NATIVE_INBOX_LEASE_MS, nativeInboxEvidenceWithTask, processNativeInboxTask } from "./nativeInboxAnalysis";
import { nativeInboxTaskFromRow } from "../shared/nativeInboxProcessing";
import { nativeHistoricalRebindFixture } from "./nativeHistoricalZoneRebind.fixture";
import { createNativeInboxAnalysisDbDependencies, readNativeInboxAnalysisImage, runNativeInboxAnalysisCycle } from "./nativeInboxAnalysisDb";
const external = vi.hoisted(() => ({ signed: vi.fn(), realDb: vi.fn(), analyze: vi.fn() }));
vi.mock("./db", () => ({ getDb: external.realDb, getHandoffVisualEventById: external.realDb,
  getActiveHandoffCameraZone: external.realDb, getActiveStoreById: external.realDb }));
vi.mock("./storage", () => ({ storageGetSignedUrl: external.signed }));
vi.mock("./_core/env", () => ({ ENV: Object.freeze({}) }));
vi.mock("./handoffVisualAnalysis", () => ({ analyzeHandoffVisualImage: external.analyze }));
const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
const hash = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const bytes = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 0xff, 0xd9]);
const dialect = new MySqlDialect();
const dbValue = (v: unknown): any => v instanceof Date ? v.toISOString().slice(0, 19).replace("T", " ") : v ?? null;
/** The ORIGINAL MySQL CAS predicates are executed (not inspected/mocked as always-success).
 * SQLite syntax adapters also simulate latin1 column bytes vs UTF-8 parameters;
 * CONVERT(... USING utf8mb4) uses SQLite's UTF-8 blobs, preserving exact comparisons.
 */
function memoryAdapter() {
  const f = nativeHistoricalRebindFixture(), row = f.row;
  row.sourceDetail = `native_evidence_inbox_v1:${f.deviceId}:${f.observationId}:${hash("observation")}`;
  row.imageKey = `native-evidence-inbox-images/store-1/handoff/${row.cupEventId}-${row.imageSha256}.jpg`;
  const task = createNativeInboxTask({ storeId: 1, eventId: row.id, imageSha256: row.imageSha256,
    sourceDetail: row.sourceDetail, captureMetadataJson: row.captureMetadataJson }, f.now);
  row.analysisEvidenceJson = JSON.stringify({ nativeInboxTask: task, preserved: { source: "fixture" } });
  const sqlite = new DatabaseSync(":memory:");
  sqlite.function("JSON_UNQUOTE", (value: any) => value);
  sqlite.function("latin1_bytes", (value: any) => value === null ? null : Buffer.from(String(value), "latin1"));
  sqlite.exec("CREATE TABLE stores (id INTEGER PRIMARY KEY, isActive INTEGER); INSERT INTO stores VALUES (1,1),(2,0),(3,1)");
  const dateKeys = Object.entries(row).filter(([key, value]) => value instanceof Date || /At$|Until$/.test(key)).map(([key]) => key);
  sqlite.exec(`CREATE TABLE frigateHandoffVisualEvents (${Object.entries(row).map(([key, value]) =>
    `\`${key}\` ${typeof value === "number" ? "INTEGER" : "TEXT"}`).join(",")})`);
  const keys = Object.keys(row);
  const insert = (value: any) => sqlite.prepare(`INSERT INTO frigateHandoffVisualEvents (${keys.map(k => `\`${k}\``).join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map(k => dbValue(value[k])));
  insert(row);
  const queries: Array<{ sql: string; params: any[] }> = [], writes: any[] = [];
  let hook: (() => void) | undefined, loseAck = false, time = f.now;
  function compile(condition: any) {
    const query = dialect.sqlToQuery(condition); queries.push(query);
    return { text: query.sql.replace(/BINARY CONVERT\(([^()]+) USING utf8mb4\)/g, "CAST($1 AS BLOB)")
      .replace(/BINARY LEFT\(([^,]+),\s*\?\)/g, "CAST(substr($1, 1, ?) AS BLOB)")
      .replace(/BINARY (`[^`]+`\.`[^`]+`)/g, "latin1_bytes($1)")
      .replace(/BINARY \?/g, "CAST(? AS BLOB)").replace(/BINARY /g, "")
      .replace(/LEFT\(([^,]+),\s*\?\)/g, "substr($1, 1, ?)"),
      params: query.params.map(value => typeof value === "string" && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d+$/.test(value)
        ? value.slice(0, 19) : dbValue(value)) };
  }
  function deserialize(value: any) {
    if (!value) return null;
    const result = { ...value };
    for (const key of dateKeys) if (result[key] !== null) result[key] = new Date(String(result[key]).replace(" ", "T") + "Z");
    return result;
  }
  const readRow = vi.fn(async ({ id, storeId }: { id: number; storeId: number }) => deserialize(sqlite.prepare(
    "SELECT * FROM frigateHandoffVisualEvents WHERE id=? AND storeId=?").get(id, storeId)));
  const fakeDb = {
    select() { let condition: any;
      const chain: any = { from() { return chain; }, where(c: any) { condition = c; return chain; }, orderBy() { return chain; },
        async limit(limit: number) { const q = compile(condition); return sqlite.prepare(`SELECT * FROM frigateHandoffVisualEvents WHERE ${q.text} ORDER BY receivedAt, id LIMIT ?`).all(...q.params, limit).map(deserialize); } };
      return chain;
    },
    update() { return { set(change: any) { return { async where(condition: any) {
      hook?.(); hook = undefined;
      const q = compile(condition), names = Object.keys(change);
      const result = sqlite.prepare(`UPDATE frigateHandoffVisualEvents SET ${names.map(k => `\`${k}\`=?`).join(",")} WHERE ${q.text}`).run(...names.map(k => dbValue(change[k])), ...q.params);
      if (result.changes) writes.push(change);
      if (loseAck && result.changes) { loseAck = false; throw Error("lost-ack-private-token"); }
      return [{ affectedRows: result.changes }];
    } }; } }; },
  };
  const deps = createNativeInboxAnalysisDbDependencies({ db: fakeDb as any, readRow,
    readStore: vi.fn(async id => id === 1 ? { id, timezone: "UTC" } : null), readZone: vi.fn(async () => f.zone),
    readImage: vi.fn(async () => bytes), analyze: vi.fn(async () => { throw Error("mock outage"); }),
    now: () => time, newToken: () => "fixture-token" });
  const edit = (change: any) => { const keys = Object.keys(change); sqlite.prepare(`UPDATE frigateHandoffVisualEvents SET ${keys.map(k => `\`${k}\`=?`).join(",")} WHERE id=123 AND storeId=1`).run(...keys.map(k => dbValue(change[k]))); };
  const read = () => readRow({ id: 123, storeId: 1 });
  async function claim() {
    const expected = await read(), original = nativeInboxTaskFromRow(expected!)!;
    return deps.claim({ expected: expected!, task: { ...original, status: "in_validation", attempts: original.attempts + 1,
      nextRetryAt: null, updatedAt: time.toISOString() }, token: "fixture-token", now: time,
      leaseUntil: new Date(time.getTime() + NATIVE_INBOX_LEASE_MS) });
  }
  return { ...f, row, task, sqlite, deps, queries, writes, insert, edit, read, claim,
    hook(fn: () => void) { hook = fn; }, loseAck() { loseAck = true; }, advance(ms: number) { time = new Date(time.getTime() + ms); },
    clock: () => time };
}
let dbs: InstanceType<typeof DatabaseSync>[] = [];
function fixture() { const f = memoryAdapter(); dbs.push(f.sqlite); return f; }
beforeEach(() => {
  vi.clearAllMocks(); external.realDb.mockImplementation(() => { throw Error("real database forbidden"); });
  external.analyze.mockImplementation(() => { throw Error("real model forbidden"); });
  vi.stubGlobal("fetch", vi.fn(() => { throw Error("real network forbidden"); }));
});
afterEach(() => { dbs.forEach(db => db.close()); dbs = []; expect(external.realDb).not.toHaveBeenCalled();
  expect(external.analyze).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });

describe("native inbox real CAS SQL adapter (in-memory SQL)", () => {
  it("atomic claim/readback, competing claim and completion preserve original image and review", async () => {
    const f = fixture(), claimed = await f.claim(); expect(claimed).toMatchObject({ analysisAttempts: 1, analysisLeaseToken: "fixture-token" });
    expect(await f.claim()).toBeNull();
    const task = { ...nativeInboxTaskFromRow(claimed!)!, status: "requires_review" as const, reason: "revisión" };
    const patch = { analysisEvidenceJson: nativeInboxEvidenceWithTask(claimed!, task), analysisLeaseToken: null,
      analysisLeaseUntil: null, nextRetryAt: null, lastAnalysisError: null };
    expect(await f.deps.commit({ expected: claimed!, patch, now: f.clock() })).toBe(true);
    const saved = await f.read(); expect(nativeInboxTaskFromRow(saved!)?.status).toBe("requires_review");
    expect(saved).toMatchObject({ imageKey: f.row.imageKey, captureMetadataJson: f.row.captureMetadataJson, reviewNotes: f.row.reviewNotes,
      analysisStatus: "pending_review", analysisAttempts: 1 });
    expect(f.writes).toHaveLength(2);
    expect(f.queries.at(-1)?.sql).toContain("BINARY");
  });
  it("latin1 retry evidence with an accented reason claims and commits using exact UTF-8 bytes", async () => {
    const f = fixture(), retryAt = new Date(f.now.getTime() - 1000);
    const task = { ...f.task, attempts: 1, reason: "El análisis está temporalmente indisponible; revisión.",
      nextRetryAt: retryAt.toISOString() };
    f.edit({ analysisAttempts: 1, nextRetryAt: retryAt, analysisEvidenceJson: nativeInboxEvidenceWithTask(f.row, task),
      reviewNotes: "Revisión sin modificar" });
    const before = await f.read(), claimed = await f.claim();
    expect(claimed).toMatchObject({ analysisAttempts: 2, analysisLeaseToken: "fixture-token" });
    expect(f.queries.at(-1)?.sql).toContain("BINARY CONVERT(`frigateHandoffVisualEvents`.`analysisEvidenceJson` USING utf8mb4) = BINARY CONVERT(? USING utf8mb4)");
    const finished = { ...nativeInboxTaskFromRow(claimed!)!, status: "requires_review" as const, reason: "Revisión humana." };
    expect(await f.deps.commit({ expected: claimed!, now: f.clock(), patch: {
      analysisEvidenceJson: nativeInboxEvidenceWithTask(claimed!, finished), analysisLeaseToken: null,
      analysisLeaseUntil: null, nextRetryAt: null, lastAnalysisError: null } })).toBe(true);
    const after = await f.read();
    expect(nativeInboxTaskFromRow(after!)).toMatchObject({ attempts: 2, status: "requires_review" });
    for (const key of ["imageKey", "imageSha256", "sourceDetail", "captureMetadataJson", "reviewNotes", "analysisStatus"] as const)
      expect(after![key]).toEqual(before![key]);
  });
  it.each(["REVISIÓN", "revision", "revisión "])("normalized encoding still rejects a concurrent exact-text change: %s", async changed => {
    const f = fixture(); f.edit({ reviewNotes: "revisión" }); f.hook(() => f.edit({ reviewNotes: changed }));
    expect(await f.claim()).toBeNull(); expect(f.writes).toHaveLength(0);
  });
  it("completion persists defined perception fields but never review status or notes", async () => {
    const f = fixture(), claimed = await f.claim();
    expect(f.writes[0]).not.toHaveProperty("personPresent");
    expect(await f.deps.commit({ expected: claimed!, now: f.clock(), patch: {
      analysisEvidenceJson: nativeInboxEvidenceWithTask(claimed!, { ...nativeInboxTaskFromRow(claimed!)!, status: "validated" }),
      analysisLeaseToken: null, analysisLeaseUntil: null, nextRetryAt: null, lastAnalysisError: null,
      personPresent: 1, gelatoCupPresent: 1, cupInHandoffZone: 1, analysisReason: "Evidencia visual validada.",
      analysisStatus: "approved_by_ai", reviewNotes: "forbidden overwrite" } as any })).toBe(true);
    expect(await f.read()).toMatchObject({ personPresent: 1, gelatoCupPresent: 1, cupInHandoffZone: 1,
      analysisReason: "Evidencia visual validada.", analysisStatus: "pending_review", reviewNotes: f.row.reviewNotes });
    expect(f.writes[1]).not.toHaveProperty("analysisStatus"); expect(f.writes[1]).not.toHaveProperty("reviewNotes");
  });
  it.each(["storeId", "imageKey", "imageSha256", "sourceDetail", "captureMetadataJson", "analysisEvidenceJson", "reviewNotes", "reviewedAt", "reviewedByUserId", "analysisStatus", "analysisLeaseToken"])("claim rejects concurrent %s change", async key => {
    const f = fixture(); f.hook(() => f.edit({ [key]: key === "storeId" ? 2 : key === "reviewedByUserId" ? 99 : key === "reviewedAt" ? f.now : key === "analysisStatus" ? "approved_by_manager" : "changed-value" }));
    expect(await f.claim()).toBeNull(); expect(f.writes).toHaveLength(0);
  });
  it.each(["reviewNotes", "analysisEvidenceJson", "reviewedAt", "reviewedByUserId", "analysisStatus", "imageKey", "sourceDetail", "captureMetadataJson", "analysisLeaseToken"])("completion rejects concurrent %s change", async key => {
    const f = fixture(), claimed = await f.claim();
    f.hook(() => f.edit({ [key]: key === "reviewedByUserId" ? 99 : key === "reviewedAt" ? f.now : key === "analysisStatus" ? "discarded_by_manager" : "changed-value" }));
    expect(await f.deps.commit({ expected: claimed!, now: f.clock(), patch: { analysisEvidenceJson: "{}", analysisLeaseToken: null,
      analysisLeaseUntil: null, nextRetryAt: null, lastAnalysisError: null } })).toBe(false);
    expect(f.writes).toHaveLength(1);
  });
  it("case-only description changes are protected by bytewise CAS", async () => {
    const f = fixture(), claimed = await f.claim(); f.edit({ reviewNotes: f.row.reviewNotes!.toUpperCase() });
    expect(await f.deps.commit({ expected: claimed!, now: f.clock(), patch: { analysisEvidenceJson: "{}", analysisLeaseToken: null,
      analysisLeaseUntil: null, nextRetryAt: null, lastAnalysisError: null } })).toBe(false);
  });
  it("expired token cannot finish after a replacement claim", async () => {
    const f = fixture(), old = await f.claim(); f.advance(NATIVE_INBOX_LEASE_MS + 1000);
    const current = await f.read(), task = nativeInboxTaskFromRow(current!)!;
    const next = await f.deps.claim({ expected: current!, task: { ...task, attempts: 2, status: "in_validation" }, token: "next-token",
      now: f.clock(), leaseUntil: new Date(f.clock().getTime() + NATIVE_INBOX_LEASE_MS) });
    expect(next?.analysisLeaseToken).toBe("next-token");
    expect(await f.deps.commit({ expected: old!, now: f.clock(), patch: { analysisEvidenceJson: "{}", analysisLeaseToken: null,
      analysisLeaseUntil: null, nextRetryAt: null, lastAnalysisError: null } })).toBe(false);
    expect((await f.read())?.analysisLeaseToken).toBe("next-token");
  });
  it("lost claim ACK leaves durable lease, replay waits and restart recovers same task", async () => {
    const f = fixture(); f.loseAck(); await expect(f.claim()).rejects.toThrow("lost-ack");
    expect((await f.read())?.analysisAttempts).toBe(1); expect(await f.claim()).toBeNull();
    f.advance(NATIVE_INBOX_LEASE_MS + 1000); expect(await f.claim()).toMatchObject({ analysisAttempts: 2 });
    expect(f.writes).toHaveLength(2); expect((await f.read())?.imageKey).toBe(f.row.imageKey);
  });
  it("lost completion ACK still persists terminal task, replay cannot claim or analyze again", async () => {
    const f = fixture(), claimed = await f.claim();
    const task = { ...nativeInboxTaskFromRow(claimed!)!, status: "requires_review" as const, reason: "revisión" };
    f.loseAck(); await expect(f.deps.commit({ expected: claimed!, now: f.clock(), patch: {
      analysisEvidenceJson: nativeInboxEvidenceWithTask(claimed!, task), analysisLeaseToken: null,
      analysisLeaseUntil: null, nextRetryAt: null, lastAnalysisError: null } })).rejects.toThrow("lost-ack");
    expect(nativeInboxTaskFromRow((await f.read())!)?.status).toBe("requires_review");
    expect(await f.claim()).toBeNull(); expect(f.deps.analyze).not.toHaveBeenCalled();
  });
  it("selection only explicit NEW marker/source and pending review, max two", async () => {
    const f = fixture();
    f.insert({ ...f.row, id: 124, analysisEvidenceJson: null });
    f.insert({ ...f.row, id: 125, sourceDetail: "native_local_cv_only:original" });
    f.insert({ ...f.row, id: 126, analysisEvidenceJson: "broken-json" });
    f.insert({ ...f.row, id: 127, analysisStatus: "approved_by_manager" });
    f.insert({ ...f.row, id: 128, reviewedByUserId: 99 });
    f.insert({ ...f.row, id: 129, sourceDetail: "native_evidence_inboxXv1:wrong" });
    f.insert({ ...f.row, id: 130, analysisLeaseUntil: new Date(f.now.getTime() + 5000) });
    f.insert({ ...f.row, id: 131, nextRetryAt: new Date(f.now.getTime() + 5000) });
    expect((await f.deps.listDue(100, f.now)).map(x => x.id)).toEqual([123]);
    expect(f.queries[0].params).toContain("native_evidence_inbox_v1:");
    expect(f.queries[0].sql).toContain("JSON_VALID");
  });
  it("inactive stores are filtered before LIMIT so their earliest tasks cannot starve active stores", async () => {
    const f = fixture(), earlier = new Date(f.row.receivedAt.getTime() - 5000);
    f.insert({ ...f.row, id: 124, storeId: 2, receivedAt: earlier });
    f.insert({ ...f.row, id: 125, storeId: 2, receivedAt: earlier });
    f.insert({ ...f.row, id: 126, storeId: 3 });
    f.insert({ ...f.row, id: 127, storeId: 99, receivedAt: earlier });
    expect((await f.deps.listDue(2, f.now)).map(row => row.id)).toEqual([123, 126]);
    expect(f.queries[0].sql).toContain("EXISTS (SELECT 1 FROM `stores`");
  });
  it("cycle uses injected actual SQL adapter and never writes unrelated fields", async () => {
    const f = fixture(); const before = await f.read();
    const result = await runNativeInboxAnalysisCycle({ dependencies: f.deps, now: f.clock });
    expect(result).toMatchObject({ selected: 1, processed: 1, errors: 0 });
    expect(nativeInboxTaskFromRow((await f.read())!)?.status).toBe("requires_review");
    expect(f.deps.analyze).not.toHaveBeenCalled(); // Synthetic bytes fail original fixture SHA before model.
    const after = await f.read();
    for (const key of ["imageKey", "captureMetadataJson", "sourceDetail", "analysisStatus", "reviewNotes", "visibleCupCount"] as const) expect(after![key]).toEqual(before![key]);
    expect(await runNativeInboxAnalysisCycle({ dependencies: f.deps, now: f.clock })).toMatchObject({ selected: 0 });
  });
  it("real SQL retry timestamp and task envelope stay due together, then validate once", async () => {
    const f = fixture(), capture = JSON.parse(f.row.captureMetadataJson);
    capture.image_sha256 = hash(bytes);
    const original = JSON.parse(capture.normalization_audit.sourceMetadataJson); original.image_sha256 = hash(bytes);
    capture.normalization_audit.sourceMetadataJson = JSON.stringify(original);
    capture.normalization_audit.sourceMetadataSha256 = hash(JSON.stringify(original));
    const metadata = JSON.stringify(capture), imageSha256 = hash(bytes);
    const task = createNativeInboxTask({ storeId: 1, eventId: 123, sourceDetail: f.row.sourceDetail!,
      imageSha256, captureMetadataJson: metadata }, f.now);
    f.edit({ imageSha256, captureMetadataJson: metadata,
      imageKey: `native-evidence-inbox-images/store-1/handoff/${f.row.cupEventId}-${imageSha256}.jpg`,
      analysisEvidenceJson: JSON.stringify({ nativeInboxTask: task }) });
    f.deps.analyze = vi.fn(async () => { throw Error("secret-outage"); });
    expect(await runNativeInboxAnalysisCycle({ dependencies: f.deps, now: f.clock })).toMatchObject({ selected: 1, processed: 1 });
    expect(nativeInboxTaskFromRow((await f.read())!)?.status).toBe("received");
    expect(await runNativeInboxAnalysisCycle({ dependencies: f.deps, now: f.clock })).toMatchObject({ selected: 0 });
    f.advance(121_000);
    f.deps.analyze = vi.fn(async (): Promise<import("./handoffVisualAnalysis").NormalizedHandoffVisualAnalysis> => ({ status: "approved_by_ai", confidence: "high", personPresent: true,
      gelatoCupPresent: true, cupInHandoffZone: true, visibleCupCount: 1, reason: "fixture",
      evidence: { personBoxes: [], gelatoCupBoxes: [], cupDescriptions: [{ slot: 1, size: "unknown", source: "unknown", note: "" }] } }));
    expect(await runNativeInboxAnalysisCycle({ dependencies: f.deps, now: f.clock })).toMatchObject({ selected: 1, processed: 1, errors: 0 });
    expect(nativeInboxTaskFromRow((await f.read())!)).toMatchObject({ status: "validated", attempts: 2 });
    expect(f.deps.analyze).toHaveBeenCalledTimes(1);
    expect(await runNativeInboxAnalysisCycle({ dependencies: f.deps, now: f.clock })).toMatchObject({ selected: 0 });
    expect(f.writes).toHaveLength(4);
  });
  it("cycle caps and starts two tasks concurrently without detached work", async () => {
    const f = fixture(); const started: number[] = []; let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const dependencies = { ...f.deps, readRow: vi.fn(async scope => { started.push(scope.id); await gate; return null; }) };
    const cycle = runNativeInboxAnalysisCycle({ dependencies, listDue: async () => [f.row, { ...f.row, id: 124 }, { ...f.row, id: 125 }], now: f.clock });
    await new Promise(r => setTimeout(r, 0)); expect(started).toEqual([123, 124]);
    expect(await runNativeInboxAnalysisCycle()).toMatchObject({ status: "already_running" });
    release(); expect(await cycle).toMatchObject({ selected: 2, held: 2 });
  });
});

describe("private image reader (mocked origin only)", () => {
  const key = "native-evidence-inbox-images/store-1/handoff/fixture-photo-001.jpg";
  it.each(["http://bucket.amazonaws.com/img", "https://127.0.0.1/img", "https://bucket.amazonaws.com.evil.test/img",
    "https://user:password@bucket.amazonaws.com/img", "https://bucket.amazonaws.com:444/img"])("rejects unsafe origin %s before fetch", async url => {
    external.signed.mockResolvedValue(url);
    await expect(readNativeInboxAnalysisImage({ key, maxBytes: 50 })).rejects.toThrow("native_inbox_image_read_unavailable");
    expect(fetch).not.toHaveBeenCalled();
  });
  it("reads exact bytes privately with redirects disabled and strict limits", async () => {
    external.signed.mockResolvedValue("https://bucket.s3.amazonaws.com/img?X-Amz-Signature=fixture");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(bytes, { status: 200, headers: { "content-length": String(bytes.length) } })));
    expect(await readNativeInboxAnalysisImage({ key, maxBytes: 50 })).toEqual(bytes);
    expect(fetch).toHaveBeenCalledWith(expect.any(URL), expect.objectContaining({ redirect: "error", cache: "no-store" }));
  });
  it.each(["size-header", "size-stream", "encoding", "unavailable"])("fails %s without exposing raw provider errors", async mode => {
    external.signed.mockResolvedValue("https://d36hbw14aib5lz.cloudfront.net/img?secret=fixture");
    vi.stubGlobal("fetch", vi.fn(async () => mode === "unavailable" ? new Response("private error", { status: 500 }) : new Response(bytes,
      { status: 200, headers: mode === "encoding" ? { "content-encoding": "gzip" } : mode === "size-header" ? { "content-length": "999" } : {} })));
    await expect(readNativeInboxAnalysisImage({ key, maxBytes: mode === "size-stream" ? 3 : 50 })).rejects.toThrow("native_inbox_image_read_unavailable");
  });
});
