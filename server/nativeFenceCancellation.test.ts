import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_OJALA_DEVICE, LOCAL_LEDGER_PROTOCOL, hashText, parseLocalLedger, storedLedger, checkStored, ledgerStorageKey, localLedgerFenceSchema } from "./localCupLedger";
import { LedgerConflict, readLocalEvidenceObservation, saveLocalLedger, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";
import { acquireNativeLedgerObjectFence, assertNativeLedgerFenceStillOwned, releaseNativeLedgerObjectFence, type NativeLedgerFenceHandle } from "./localCupLedgerObjectFence";
import { commitNativeFenceCancellation, previewNativeFenceCancellation, NATIVE_FENCE_CANCELLATION_ALLOWLIST,
  type NativeFenceCancellationDeps } from "./nativeFenceCancellation";
import { NATIVE_FENCE_ADDITIONAL_PREPARATION, previewAdditionalNativeFenceCancellation } from "./nativeFenceCancellation";
import { nativeHistoricalRebindFixture } from "./nativeHistoricalZoneRebind.fixture";
import { nativeRebindRowFingerprint } from "./nativeHistoricalZoneAudit";

vi.mock("./_core/env", () => ({ ENV: Object.freeze({}) }));
vi.mock("./storage", () => ({ storageGetSignedUrl: vi.fn(() => { throw Error("network_forbidden"); }) }));
const network = vi.fn(() => { throw Error("network_forbidden"); });
const actor = { id: 99, storeId: 1, role: "admin" };
const capabilities = { conditionalPutAtOrigin: true, stableObjectIdentity: true } as const;
class MemoryStore implements LocalLedgerBlobStore {
  readonly objectFenceCapabilities = capabilities;
  objects = new Map<string, BlobRead>();
  writes: { key: string; text: string; expected: string | null }[] = [];
  afterPut: null | ((key: string) => void) = null;
  beforePut: null | ((key: string) => void) = null;
  readHook: null | ((key: string) => void) = null;
  constructor(readonly label: string, readonly trace: string[]) {}
  async read(key: string) { this.trace.push(this.label + ":get"); this.readHook?.(key); return this.objects.get(key) ? { ...this.objects.get(key)! } : null; }
  async compareAndPut(key: string, text: string, expected: string | null) {
    this.trace.push(this.label + ":put"); this.writes.push({ key, text, expected });
    this.beforePut?.(key);
    if ((this.objects.get(key)?.etag ?? null) !== expected) throw new LedgerConflict("origin_cas_conflict");
    this.objects.set(key, { text, etag: `"${hashText(text)}"` }); this.afterPut?.(key);
  }
}
function setup(index = 0, additional = false) {
  const entry = additional ? NATIVE_FENCE_ADDITIONAL_PREPARATION : NATIVE_FENCE_CANCELLATION_ALLOWLIST[index], trace: string[] = [];
  const base = nativeHistoricalRebindFixture(), businessDate = entry.businessDate, at = businessDate + "T22:03:00.000Z";
  const observation = { ...base.observation, schema: "ojala_local_cup_observation_v1" as const, deviceId: DEFAULT_OJALA_DEVICE,
    observationId: hashText(DEFAULT_OJALA_DEVICE + "/handoff/" + base.observation.sourceEventId), businessDate,
    startedAt: at, enteredHandoffZone: true, size: "unknown" as const, sizeBasis: "local_model_has_no_size_classes" as const,
    physicalDeliveryConfirmed: false as const, salesCreated: false as const,
    sameFrameEvidence: { ...base.observation.sameFrameEvidence!, capturedAt: at } };
  const row = { ...base.row, id: entry.eventId, businessDate, capturedAt: new Date(at), reviewNotes: null,
    sourceDetail: `native_local_cv_only_v1:${observation.observationId}` };
  const payloadJson = JSON.stringify(observation), documentJson = JSON.stringify({ schemaVersion: 1, protocol: LOCAL_LEDGER_PROTOCOL,
    deviceId: DEFAULT_OJALA_DEVICE, businessDate, cameraName: "handoff", records: [{ revision: 1, payloadJson, payloadSha256: hashText(payloadJson) }] });
  const parsed = parseLocalLedger({ sequence: 1, documentJson, documentSha256: hashText(documentJson) }, "UTC");
  const original = storedLedger(parsed, 1), key = ledgerStorageKey(1, DEFAULT_OJALA_DEVICE, businessDate);
  const beforeText = JSON.stringify(original), beforeEtag = `"${hashText(beforeText)}"`;
  const fence = localLedgerFenceSchema.parse({ protocol: "ojala_local_ledger_object_fence_v1", state: "held", token: entry.token,
    purpose: "native_evidence_finalize", eventId: entry.eventId, operationSha256: "e".repeat(64), acquiredAt: new Date().toISOString(),
    version: { observedEtag: beforeEtag, sequence: 1, documentSha256: parsed.input.documentSha256,
      observationId: observation.observationId, recordRevision: 1, payloadSha256: hashText(payloadJson) } });
  const text = JSON.stringify({ ...original, serverFence: fence }), ledger = new MemoryStore("ledger", trace), backup = new MemoryStore("backup", trace);
  ledger.objects.set(key, { text, etag: `"${hashText(text)}"` });
  let active = false;
  const s = { row, locks: 0, hook: null as null | (() => Promise<void>), queue: Promise.resolve() };
  const deps: NativeFenceCancellationDeps = { ledger, backup, timeZone: "UTC", rows: {
    async read() { trace.push("sql:select"); return structuredClone(s.row); },
    async withLockedRow(_eventId, _storeId, fn) {
      const previous = s.queue; let unlock!: () => void; s.queue = new Promise<void>(resolve => { unlock = resolve; });
      await previous; s.locks++; active = true; trace.push("sql:lock");
      try { await s.hook?.(); s.hook = null; return await fn(structuredClone(s.row)); }
      finally { active = false; trace.push("sql:unlock"); unlock(); }
    },
  } };
  ledger.beforePut = () => { expect(active).toBe(true); };
  backup.beforePut = () => { expect(active).toBe(true); };
  const input = { deviceId: DEFAULT_OJALA_DEVICE, ...entry };
  const held = { ...ledger.objects.get(key)! };
  const handle = { store: ledger, scope: { storeId: 1, deviceId: DEFAULT_OJALA_DEVICE, businessDate, observationId: observation.observationId,
    eventId: row.id, purpose: "native_evidence_finalize", operationSha256: "e".repeat(64), timeZone: "UTC" },
    key, text, etag: held.etag, fence, observation,
    auditBinding: { ...fence.version, fenceToken: fence.token, fencedEtag: held.etag, operationSha256: fence.operationSha256 } } as NativeLedgerFenceHandle;
  return { deps, ledger, backup, trace, s, input, original, parsed, key, held, handle, observation, beforeText, beforeEtag };
}
beforeEach(() => { network.mockClear(); vi.stubGlobal("fetch", network); });
afterEach(() => { expect(network).not.toHaveBeenCalled(); vi.unstubAllGlobals(); });

describe("administrative native fence cancellation (no SQL writes, no real IO)", () => {
  it("prepares only the independently verified exact additional event, never enables commit", async () => {
    const f = setup(0, true);
    const draft = await previewAdditionalNativeFenceCancellation(actor, { eventId: 1230061 }, f.deps);
    expect(draft).toMatchObject({ status: "preview", draftExecuteAllowed: false, commitBlocked: true,
      commitBlockedReason: "native_cancellation_preparation_only", backupWritten: false,
      commitInput: NATIVE_FENCE_ADDITIONAL_PREPARATION });
    expect(NATIVE_FENCE_CANCELLATION_ALLOWLIST).toHaveLength(5);
    expect(NATIVE_FENCE_CANCELLATION_ALLOWLIST.some(v => v.eventId === 1230061)).toBe(false);
    expect(f.trace).toEqual(["sql:select", "ledger:get"]);
    f.trace.length = 0;
    await expect(commitNativeFenceCancellation(actor, draft.commitInput, f.deps)).rejects.toThrow("not_allowlisted");
    await expect(previewNativeFenceCancellation(actor, f.input, f.deps)).rejects.toThrow("not_allowlisted");
    expect(f.trace).toEqual([]); expect(f.ledger.writes).toEqual([]); expect(f.backup.writes).toEqual([]); expect(f.s.locks).toBe(0);
  });
  it.each([{ eventId: 1230060 }, { eventId: 1230062 }, { eventId: 1230061, token: NATIVE_FENCE_ADDITIONAL_PREPARATION.token },
    { eventId: 1230061, businessDate: "2026-12-10" }, { eventId: 1230061, storeId: 1 }, { eventIds: [1230061] }])("rejects additional scope override %j before IO", async input => {
    const f = setup(0, true); await expect(previewAdditionalNativeFenceCancellation(actor, input, f.deps)).rejects.toThrow(); expect(f.trace).toEqual([]);
  });
  it.each(["token", "event", "date", "row", "image"]) ("revalidates additional fresh exact %s using unchanged preview guards", async mode => {
    const f = setup(0, true);
    if (mode === "row") f.s.row.analysisAttempts = 1;
    else if (mode === "image") f.s.row.imageSha256 = "f".repeat(64);
    else {
      const saved = JSON.parse(f.ledger.objects.get(f.key)!.text);
      if (mode === "token") saved.serverFence.token = "00000000-0000-4000-8000-000000000001";
      if (mode === "event") saved.serverFence.eventId = 1230060;
      if (mode === "date") saved.documentJson = saved.documentJson.replaceAll("2026-12-10", "2026-12-09");
      f.ledger.objects.get(f.key)!.text = JSON.stringify(saved);
    }
    await expect(previewAdditionalNativeFenceCancellation(actor, { eventId: 1230061 }, f.deps)).rejects.toThrow();
    expect(f.ledger.writes).toEqual([]); expect(f.backup.writes).toEqual([]); expect(f.s.locks).toBe(0);
  });
  it.each([{ ...actor, role: "staff" }, { ...actor, storeId: 2 }, { ...actor, id: 0 }])("rejects additional actor %j before IO", async invalid => {
    const f = setup(0, true); await expect(previewAdditionalNativeFenceCancellation(invalid, { eventId: 1230061 }, f.deps)).rejects.toThrow(); expect(f.trace).toEqual([]);
  });
  it.each([0, 1, 2, 3, 4])("previews exact allowlisted hold %s using GET/SELECT only", async index => {
    const f = setup(index), before = structuredClone(f.s.row);
    const result = await previewNativeFenceCancellation(actor, f.input, f.deps);
    expect(result.commitInput).toMatchObject({ ...f.input, expectedLedgerEtag: f.held.etag, expectedLedgerSha256: hashText(f.held.text),
      expectedRowFingerprint: nativeRebindRowFingerprint(before), confirmIndeterminate: true, legacyWritersDrained: true });
    expect(result.backupWritten).toBe(false); expect(f.ledger.writes).toHaveLength(0); expect(f.backup.writes).toHaveLength(0); expect(f.s.locks).toBe(0);
    expect(JSON.stringify(result)).not.toContain("imageKey"); expect(JSON.stringify(result)).not.toContain("documentJson");
  });
  it("backs up exact original bytes and full row before terminal CAS under row lock", async () => {
    const f = setup(), beforeRow = structuredClone(f.s.row), p = await previewNativeFenceCancellation(actor, f.input, f.deps);
    p.commitInput.cancelledAt = "2026-12-01T00:00:00.000Z"; // Planned time is NOT execution time.
    f.trace.length = 0;
    const r = await commitNativeFenceCancellation(actor, p.commitInput, f.deps);
    expect(r).toMatchObject({ disposition: "cancelled", sqlOutcome: "indeterminate", released: false, committedSqlClaimed: false, sqlWritesPerformed: false,
      retryable: false, legacyWritersDrainedVerifiedBySystem: false });
    expect(f.trace).toEqual(["sql:lock", "ledger:get", "backup:put", "backup:get", "ledger:put", "ledger:get", "sql:unlock"]);
    expect(f.backup.writes[0].expected).toBeNull(); expect(f.ledger.writes[0].expected).toBe(f.held.etag);
    const backup = JSON.parse(f.backup.writes[0].text), saved = JSON.parse(f.ledger.objects.get(f.key)!.text);
    expect(Buffer.from(backup.ledgerBytesBase64, "base64").toString("utf8")).toBe(f.held.text);
    expect(backup.rowSnapshot).toHaveLength(Object.keys(beforeRow).length);
    expect(hashText(f.backup.writes[0].text)).toBe(p.backupSha256);
    for (const field of ["documentJson", "documentSha256", "receivedAt", "sequence"] as const) expect(saved[field]).toEqual(f.original[field]);
    expect(saved.serverFence).toMatchObject({ state: "cancelled", sqlOutcome: "indeterminate", version: f.handle.fence.version,
      cancellation: { actor: { userId: 99, storeId: 1, role: "admin" }, cancellationId: p.commitInput.cancellationId,
        requestedAt: p.commitInput.cancelledAt, expectedRowFingerprint: p.expectedRowFingerprint, backupKey: p.backupKey, backupSha256: p.backupSha256 } });
    expect(Date.parse(saved.serverFence.cancellation.cancelledAt)).toBeGreaterThan(Date.parse(p.commitInput.cancelledAt));
    expect(f.s.row).toEqual(beforeRow); expect(JSON.stringify(r)).not.toMatch(/https:|imageKey|documentJson|captureMetadata/);
  });
  it("creates backup first even if GET for nonexistent private object would return 403", async () => {
    const f = setup(), p = await previewNativeFenceCancellation(actor, f.input, f.deps);
    f.backup.readHook = key => { if (!f.backup.objects.has(key)) throw Error("private_missing_get_403"); };
    expect(await commitNativeFenceCancellation(actor, p.commitInput, f.deps)).toMatchObject({ disposition: "cancelled" });
    expect(f.trace.indexOf("backup:put")).toBeLessThan(f.trace.indexOf("backup:get"));
  });
  it("cached exact old held GET cannot authorize SQL after cancellation: origin no-op CAS rejects", async () => {
    const f = setup(), p = await previewNativeFenceCancellation(actor, f.input, f.deps);
    await commitNativeFenceCancellation(actor, p.commitInput, f.deps);
    const realRead = f.ledger.read.bind(f.ledger);
    f.ledger.read = async key => key === f.key ? { ...f.held } : realRead(key);
    const sqlUpdate = vi.fn();
    await expect(f.deps.rows.withLockedRow(f.input.eventId, 1, async () => {
      await assertNativeLedgerFenceStillOwned(f.handle); sqlUpdate();
    })).rejects.toBeInstanceOf(LedgerConflict);
    expect(sqlUpdate).not.toHaveBeenCalled();
    expect(JSON.parse(f.ledger.objects.get(f.key)!.text).serverFence.state).toBe("cancelled");
  });
  it.each([{ ...actor, role: "manager" }, { ...actor, storeId: 2 }, { ...actor, id: 0 }])("rejects actor %j before any IO", async invalid => {
    const f = setup(); await expect(previewNativeFenceCancellation(invalid, f.input, f.deps)).rejects.toThrow(); expect(f.trace).toEqual([]);
  });
  it.each([ { token: "00000000-0000-4000-8000-000000000001" }, { eventId: 1230057 }, { businessDate: "2026-12-06" },
    { deviceId: "00000000-0000-4000-8000-000000000001" }, { storeId: 2 } ])("rejects unallowlisted/foreign caller input %j", async delta => {
    const f = setup(); await expect(previewNativeFenceCancellation(actor, { ...f.input, ...delta }, f.deps)).rejects.toThrow(); expect(f.trace).toEqual([]);
  });
  it.each([ { confirmIndeterminate: false }, { legacyWritersDrained: false }, { sqlOutcome: "committed" } ])("requires exact declarations %j", async delta => {
    const f = setup(), p = await previewNativeFenceCancellation(actor, f.input, f.deps); f.trace.length = 0;
    await expect(commitNativeFenceCancellation(actor, { ...p.commitInput, ...delta }, f.deps)).rejects.toThrow(); expect(f.trace).toEqual([]);
  });
  it.each(["row", "etag", "hash", "backup"])("stale %s fails before backup/CAS", async mode => {
    const f = setup(), p = await previewNativeFenceCancellation(actor, f.input, f.deps);
    if (mode === "row") f.s.row.analysisReason = "concurrent change";
    if (mode === "etag") f.ledger.objects.get(f.key)!.etag = '"changed"';
    if (mode === "hash") p.commitInput.expectedLedgerSha256 = "f".repeat(64);
    if (mode === "backup") p.commitInput.backupKey += "wrong";
    await expect(commitNativeFenceCancellation(actor, p.commitInput, f.deps)).rejects.toThrow();
    expect(f.backup.writes).toHaveLength(0); expect(f.ledger.writes).toHaveLength(0);
  });
  it.each([ { analysisStatus: "approved_by_ai" }, { analysisAttempts: 1 }, { analysisEvidenceJson: "{}" },
    { analysisLeaseToken: "lease" }, { analysisLeaseUntil: new Date("2000-01-01") }, { reviewedAt: new Date() },
    { reviewedByUserId: 2 }, { reviewNotes: "human review" }, { storeId: 2 }, { cupEventId: "another-event" }, { imageSha256: "f".repeat(64) } ])("rejects non-pristine row %j", async delta => {
    const f = setup(); Object.assign(f.s.row, delta);
    await expect(previewNativeFenceCancellation(actor, f.input, f.deps)).rejects.toThrow(); expect(f.backup.writes).toHaveLength(0);
  });
  it.each(["backup_ack", "backup_readback", "ledger_ack", "ledger_readback"])("lost %s returns unknown, never internally retries; recovery only reads", async mode => {
    const f = setup(), p = await previewNativeFenceCancellation(actor, f.input, f.deps);
    if (mode === "backup_ack") f.backup.afterPut = () => { throw Error("ACK lost"); };
    if (mode === "backup_readback") f.backup.afterPut = () => { f.backup.readHook = () => { throw Error("GET lost"); }; };
    if (mode === "ledger_ack") f.ledger.afterPut = () => { throw Error("ACK lost"); };
    if (mode === "ledger_readback") f.ledger.afterPut = () => { f.ledger.readHook = () => { throw Error("GET lost"); }; };
    expect(await commitNativeFenceCancellation(actor, p.commitInput, f.deps)).toMatchObject({ disposition: "unknown", retryable: false });
    const count = [f.backup.writes.length, f.ledger.writes.length];
    f.backup.afterPut = f.backup.readHook = f.ledger.afterPut = f.ledger.readHook = null;
    const recovery = await commitNativeFenceCancellation(actor, p.commitInput, f.deps);
    expect(recovery.disposition).toBe(mode.startsWith("ledger") ? "already_cancelled" : "unknown");
    expect(f.ledger.writes.length).toBe(count[1]);
    // cancelled recovery is read-only. Held+existing backup attempts only
    // conditional CREATE (conflicts), never a second ledger CAS.
    expect(f.backup.writes.length).toBe(count[0] + (mode.startsWith("backup") ? 1 : 0));
  });
  it("rejects a different cancellation operation after successful cancellation, no PUT", async () => {
    const f = setup(), p = await previewNativeFenceCancellation(actor, f.input, f.deps);
    await commitNativeFenceCancellation(actor, p.commitInput, f.deps);
    await expect(commitNativeFenceCancellation(actor, { ...p.commitInput, cancellationId: "00000000-0000-4000-8000-000000000001" }, f.deps)).rejects.toThrow("different_operation");
    expect(f.ledger.writes).toHaveLength(1); expect(f.backup.writes).toHaveLength(1);
  });
  it("old acquired handle cannot authorize SQL, release, or undo cancelled by stale pre-held PUT", async () => {
    const f = setup(), p = await previewNativeFenceCancellation(actor, f.input, f.deps);
    await f.deps.rows.withLockedRow(f.input.eventId, 1, async () => assertNativeLedgerFenceStillOwned(f.handle));
    await commitNativeFenceCancellation(actor, p.commitInput, f.deps);
    await expect(assertNativeLedgerFenceStillOwned(f.handle)).rejects.toThrow("not_owned");
    await expect(releaseNativeLedgerObjectFence(f.handle, "a".repeat(64))).rejects.toThrow("not_owner");
    f.ledger.beforePut = null;
    await expect(f.ledger.compareAndPut(f.key, f.beforeText, f.beforeEtag)).rejects.toBeInstanceOf(LedgerConflict);
    await expect(f.ledger.compareAndPut(f.key, f.held.text, f.held.etag)).rejects.toBeInstanceOf(LedgerConflict);
    expect(JSON.parse(f.ledger.objects.get(f.key)!.text).serverFence.state).toBe("cancelled");
  });
  it("preserves cancelled nonce after sequence advances but quarantines ALL native observations that day", async () => {
    const f = setup(), p = await previewNativeFenceCancellation(actor, f.input, f.deps);
    await commitNativeFenceCancellation(actor, p.commitInput, f.deps);
    const cancelled = JSON.parse(f.ledger.objects.get(f.key)!.text).serverFence;
    checkStored(JSON.parse(f.ledger.objects.get(f.key)!.text), 1, f.input.deviceId, f.input.businessDate, "UTC");
    f.ledger.beforePut = null;
    const next = parseLocalLedger({ ...f.parsed.input, sequence: 2 }, "UTC");
    await saveLocalLedger(f.ledger, next, 1, "UTC");
    expect(JSON.parse(f.ledger.objects.get(f.key)!.text).serverFence).toEqual(cancelled);
    for (const observationId of [f.observation.observationId, "f".repeat(64)]) {
      await expect(readLocalEvidenceObservation(f.ledger, 1, f.input.deviceId, f.input.businessDate, observationId, "UTC")).rejects.toThrow("ledger_cancelled");
      await expect(acquireNativeLedgerObjectFence(f.ledger, { ...f.handle.scope, observationId })).rejects.toThrow("ledger_cancelled");
    }
  });
  it("lock race: cancellation first invalidates pre-acquired handle, finalizer first changes row and bars cancellation", async () => {
    const f = setup(), p = await previewNativeFenceCancellation(actor, f.input, f.deps);
    const cancellation = commitNativeFenceCancellation(actor, p.commitInput, f.deps);
    const finalizer = f.deps.rows.withLockedRow(f.input.eventId, 1, async () => {
      await assertNativeLedgerFenceStillOwned(f.handle); throw Error("SQL UPDATE must never be reached");
    });
    await cancellation; await expect(finalizer).rejects.toThrow("not_owned");
    const g = setup(1), q = await previewNativeFenceCancellation(actor, g.input, g.deps);
    const winningFinalizer = g.deps.rows.withLockedRow(g.input.eventId, 1, async () => {
      await assertNativeLedgerFenceStillOwned(g.handle); g.s.row.analysisAttempts = 1;
    });
    const losingCancellation = commitNativeFenceCancellation(actor, q.commitInput, g.deps);
    await winningFinalizer; await expect(losingCancellation).rejects.toThrow("not_pristine_pending");
    expect(g.backup.writes).toHaveLength(0); expect(g.ledger.writes).toHaveLength(1); // Ownership no-op CAS only.
  });
});
