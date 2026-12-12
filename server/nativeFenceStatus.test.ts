import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_OJALA_DEVICE,
  LOCAL_LEDGER_PROTOCOL,
  hashText,
  ledgerStorageKey,
  localLedgerFenceSchema,
  parseLocalLedger,
  storedLedger,
} from "./localCupLedger";
import { LedgerStorageError, type BlobRead } from "./localCupLedgerStorage";
import {
  NATIVE_FENCE_CANCELLATION_PROTOCOL,
  type NativeFenceCancellationActor,
} from "./nativeFenceCancellation";
import {
  NATIVE_REBIND_ROW_COLUMNS,
  nativeRebindRowFingerprint,
} from "./nativeHistoricalZoneAudit";
import type { FrigateHandoffVisualEvent } from "../drizzle/schema";
import { nativeHistoricalRebindFixture } from "./nativeHistoricalZoneRebind.fixture";
import {
  readNativeFenceStatus,
  type NativeFenceStatusDeps,
} from "./nativeFenceStatus";

vi.mock("./_core/env", () => ({ ENV: Object.freeze({}) }));
vi.mock("./storage", () => ({
  storageGetSignedUrl: () => {
    throw Error("network_forbidden");
  },
}));
const actor: NativeFenceCancellationActor = {
  id: 99,
  storeId: 1,
  role: "admin",
};
const eventId = 321,
  token = "00000000-0000-4000-8000-000000000002",
  cancellationId = "00000000-0000-4000-8000-000000000003";
const secret =
  "Bearer SECRET https://bucket.invalid/object?X-Amz-Signature=SECRET private/image.jpg";
const forbidden = vi.fn(() => {
  throw Error("unexpected_mutation_or_network");
});
function setup() {
  const base = nativeHistoricalRebindFixture(),
    trace: string[] = [],
    businessDate = "2026-07-18";
  const observation = {
    ...base.observation,
    schema: "ojala_local_cup_observation_v1",
    deviceId: DEFAULT_OJALA_DEVICE,
    observationId: hashText(
      DEFAULT_OJALA_DEVICE + "/handoff/" + base.observation.sourceEventId
    ),
    enteredHandoffZone: true,
    size: "unknown",
    sizeBasis: "local_model_has_no_size_classes",
    physicalDeliveryConfirmed: false,
    salesCreated: false,
  };
  const row: FrigateHandoffVisualEvent = {
    ...base.row,
    id: eventId,
    reviewNotes: null,
    sourceDetail: `native_local_cv_only_v1:${observation.observationId}`,
  };
  const payloadJson = JSON.stringify(observation),
    documentJson = JSON.stringify({
      schemaVersion: 1,
      protocol: LOCAL_LEDGER_PROTOCOL,
      deviceId: DEFAULT_OJALA_DEVICE,
      businessDate,
      cameraName: "handoff",
      records: [
        { revision: 1, payloadJson, payloadSha256: hashText(payloadJson) },
      ],
    });
  const parsed = parseLocalLedger(
    { sequence: 1, documentJson, documentSha256: hashText(documentJson) },
    "UTC"
  );
  const original = storedLedger(parsed, 1),
    originalText = JSON.stringify(original);
  const fence = localLedgerFenceSchema.parse({
    protocol: "ojala_local_ledger_object_fence_v1",
    state: "held",
    token,
    purpose: "native_evidence_finalize",
    eventId,
    operationSha256: "e".repeat(64),
    acquiredAt: "2026-07-18T23:00:00.000Z",
    version: {
      observedEtag: `"${hashText(originalText)}"`,
      documentSha256: parsed.input.documentSha256,
      sequence: 1,
      observationId: observation.observationId,
      recordRevision: 1,
      payloadSha256: hashText(payloadJson),
    },
  });
  const key = ledgerStorageKey(1, DEFAULT_OJALA_DEVICE, businessDate),
    document = { ...original, serverFence: fence };
  const objects = new Map<string, BlobRead>(),
    backups = new Map<string, BlobRead>();
  const store = (map: Map<string, BlobRead>, label: string) => ({
    async read(key: string) {
      trace.push(`${label}:${key}`);
      return map.get(key) ?? null;
    },
    compareAndPut: forbidden,
    put: forbidden,
    delete: forbidden,
  });
  const ledger = store(objects, "ledger"),
    backup = store(backups, "backup");
  const rows = {
    read: vi.fn(async (id: number, storeId: number) => {
      trace.push(`sql:${id}:${storeId}`);
      return structuredClone(row);
    }),
    withLockedRow: forbidden,
    update: forbidden,
    transaction: forbidden,
  };
  const deps: NativeFenceStatusDeps = { ledger, backup, rows, timeZone: "UTC" };
  const save = () => {
    const text = JSON.stringify(document);
    objects.set(key, { text, etag: `"${hashText(text)}"` });
  };
  const cancel = (mutateBackup?: (doc: any) => void) => {
    save();
    const held = objects.get(key)!;
    const backupDoc = {
      protocol: NATIVE_FENCE_CANCELLATION_PROTOCOL,
      storeId: 1,
      token,
      ledgerEtag: held.etag,
      ledgerBytesBase64: Buffer.from(held.text, "utf8").toString("base64"),
      rowSnapshot: NATIVE_REBIND_ROW_COLUMNS.map(k => [
        k,
        row[k] instanceof Date ? (row[k] as Date).toISOString() : row[k],
      ]),
    };
    mutateBackup?.(backupDoc);
    const text = JSON.stringify(backupDoc),
      backupSha256 = hashText(text);
    const backupKey = `private/native-fence-cancellations/v1/store-1/${token}/${backupSha256}.json`;
    backups.set(backupKey, { text, etag: `"${backupSha256}"` });
    document.serverFence = localLedgerFenceSchema.parse({
      ...document.serverFence,
      state: "cancelled",
      sqlOutcome: "indeterminate",
      cancellation: {
        actor: { userId: actor.id, storeId: 1, role: "admin" },
        cancelledAt: "2026-07-19T00:00:00.000Z",
        requestedAt: "2026-07-19T00:00:00.000Z",
        cancellationId,
        expectedRowFingerprint: nativeRebindRowFingerprint(row),
        expectedLedgerEtag: held.etag,
        expectedLedgerSha256: hashText(held.text),
        backupSha256,
        backupKey,
        operationSha256: "f".repeat(64),
        confirmIndeterminate: true,
        legacyWritersDrained: true,
        legacyWritersDrainedVerifiedBySystem: false,
      },
    });
    save();
    return { backupKey, backupDoc };
  };
  save();
  return {
    deps,
    row,
    rows,
    trace,
    key,
    ledger,
    backup,
    objects,
    backups,
    document,
    fence,
    save,
    cancel,
  };
}
beforeEach(() => {
  forbidden.mockClear();
  vi.stubGlobal("fetch", forbidden);
});
afterEach(() => {
  expect(forbidden).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
describe("native fence status strictly SELECT/GET only", () => {
  it("reads exact scoped row before server-derived ledger day; held requires no write capabilities", async () => {
    const f = setup();
    expect(await readNativeFenceStatus(actor, { eventId }, f.deps)).toEqual({
      state: "held",
      sourceNative: "legacy",
      matchesRequestedEvent: true,
      fenceToken: token,
      cancellationId: null,
      backup: { state: "not_applicable" },
    });
    expect(f.trace).toEqual([`sql:${eventId}:1`, `ledger:${f.key}`]);
    expect(f.rows.read).toHaveBeenCalledWith(eventId, 1);
    expect(f.ledger).not.toHaveProperty("objectFenceCapabilities");
  });
  it.each([
    { ...actor, role: "staff" },
    { ...actor, role: "manager" },
    { ...actor, storeId: 2 },
    { ...actor, id: 0 },
  ])("rejects actor %j before any IO", async invalid => {
    const f = setup();
    await expect(
      readNativeFenceStatus(invalid, { eventId }, f.deps)
    ).rejects.toThrow(/^native_cancellation_/);
    expect(f.trace).toEqual([]);
  });
  it.each([
    { eventId: 0 },
    { eventId: -1 },
    { eventId: 1.1 },
    { eventId: Number.MAX_SAFE_INTEGER + 1 },
    { eventId, storeId: 1 },
    { eventId, token },
    { eventId, businessDate: "2026-07-18" },
    { eventId, deviceId: DEFAULT_OJALA_DEVICE },
    { eventId, backupKey: "arbitrary" },
    { eventIds: [eventId] },
  ])("rejects unsafe input %j without IO", async raw => {
    const f = setup();
    await expect(readNativeFenceStatus(actor, raw, f.deps)).rejects.toThrow();
    expect(f.trace).toEqual([]);
  });
  it.each([
    null,
    { storeId: 2 },
    { id: eventId + 1 },
    { businessDate: "../../2026-07-18" },
    { cameraName: "other" },
    { sourceDetail: "native_local_cv_only_v1:" + "b".repeat(64) },
  ])("unverifiable row %j never reads storage", async delta => {
    const f = setup();
    f.rows.read.mockResolvedValue(
      delta === null ? (null as any) : ({ ...f.row, ...delta } as any)
    );
    expect(
      await readNativeFenceStatus(actor, { eventId }, f.deps)
    ).toMatchObject({ state: "unverifiable", cancellationId: null });
    expect(f.trace).toEqual([]);
  });
  it.each(["native_evidence_inbox_v1:synthetic-inbox", "ordinary_snapshot"])(
    "reports no_legacy for %s without reading a legacy ledger",
    async sourceDetail => {
      const f = setup();
      f.row.sourceDetail = sourceDetail;
      expect(await readNativeFenceStatus(actor, { eventId }, f.deps)).toEqual({
        state: "not_legacy",
        sourceNative: "no_legacy",
        cancellationId: null,
        backup: { state: "not_applicable" },
      });
      expect(f.trace).toEqual([`sql:${eventId}:1`]);
    }
  );
  it.each(["missing_ledger", "missing_fence", "get_404"])(
    "reports actual absence %s",
    async mode => {
      const f = setup();
      if (mode === "missing_ledger") f.objects.clear();
      if (mode === "missing_fence") {
        delete (f.document as any).serverFence;
        f.save();
      }
      if (mode === "get_404")
        f.ledger.read = async () => {
          throw new LedgerStorageError(secret, "object_get", 404);
        };
      expect(
        await readNativeFenceStatus(actor, { eventId }, f.deps)
      ).toMatchObject({ state: "none", cancellationId: null });
    }
  );
  it("reports released without claiming a cancellation or reading backup", async () => {
    const f = setup();
    f.document.serverFence = localLedgerFenceSchema.parse({
      ...f.fence,
      state: "released",
      releasedAt: "2026-07-19T00:00:00.000Z",
      sqlOutcome: "committed_readback_confirmed",
      committedRowFingerprint: "a".repeat(64),
    });
    f.save();
    expect(
      await readNativeFenceStatus(actor, { eventId }, f.deps)
    ).toMatchObject({
      state: "released",
      matchesRequestedEvent: true,
      cancellationId: null,
      backup: { state: "not_applicable" },
    });
    expect(f.trace).toHaveLength(2);
  });
  it.each(["held", "cancelled", "released"])(
    "preserves foreign-event %s day fence, never false none",
    async state => {
      const f = setup();
      if (state === "cancelled") f.cancel();
      if (state === "released")
        f.document.serverFence = localLedgerFenceSchema.parse({
          ...f.fence,
          state: "released",
          releasedAt: "2026-07-19T00:00:00.000Z",
          sqlOutcome: "committed_readback_confirmed",
          committedRowFingerprint: "a".repeat(64),
        });
      f.save();
      f.row.id = eventId + 1;
      expect(
        await readNativeFenceStatus(actor, { eventId: eventId + 1 }, f.deps)
      ).toMatchObject({
        state,
        matchesRequestedEvent: false,
        fenceToken: token,
      });
    }
  );
  it("confirms cancellationId AND readable backup, preserving a changed current SQL row", async () => {
    const f = setup(),
      { backupKey } = f.cancel();
    f.row.analysisAttempts = 1;
    f.row.reviewNotes = "later review";
    expect(await readNativeFenceStatus(actor, { eventId }, f.deps)).toEqual({
      state: "cancelled",
      sourceNative: "legacy",
      matchesRequestedEvent: true,
      fenceToken: token,
      cancellationId,
      backup: { state: "readable_verified", sha256Verified: true },
    });
    expect(f.trace).toEqual([
      `sql:${eventId}:1`,
      `ledger:${f.key}`,
      `backup:${backupKey}`,
    ]);
  });
  it.each([403, 500, 404, 0])(
    "retains confirmed cancellation on backup GET error %s; only 404 is absent",
    async status => {
      const f = setup();
      f.cancel();
      f.backup.read = async () => {
        throw status
          ? new LedgerStorageError(secret, "object_get", status)
          : Error(secret);
      };
      const result = await readNativeFenceStatus(actor, { eventId }, f.deps);
      expect(result).toMatchObject({
        state: "cancelled",
        cancellationId,
        backup: { state: status === 404 ? "absent" : "unreadable" },
      });
      expect(JSON.stringify(result)).not.toMatch(
        /SECRET|https:|private\/|Bearer/
      );
    }
  );
  it("reports genuinely absent backup separately from confirmed cancellation", async () => {
    const f = setup();
    f.cancel();
    f.backups.clear();
    expect(
      await readNativeFenceStatus(actor, { eventId }, f.deps)
    ).toMatchObject({
      state: "cancelled",
      cancellationId,
      backup: { state: "absent" },
      errorCode: "native_fence_status_backup_absent",
    });
  });
  it("checksum failure is unreadable, not absent", async () => {
    const f = setup(),
      { backupKey } = f.cancel();
    f.backups.get(backupKey)!.text += " ";
    expect(
      await readNativeFenceStatus(actor, { eventId }, f.deps)
    ).toMatchObject({
      state: "cancelled",
      cancellationId,
      backup: { state: "unreadable", sha256Verified: false },
      errorCode: "native_fence_status_backup_checksum",
    });
  });
  it.each(["token", "sha", "tenant"])(
    "never GETs a forged audit backup key %s",
    async mode => {
      const f = setup();
      f.cancel();
      const fence = f.document.serverFence;
      if (fence.state !== "cancelled") throw Error("fixture");
      fence.cancellation.backupKey = fence.cancellation.backupKey.replace(
        mode === "token"
          ? token
          : mode === "sha"
            ? fence.cancellation.backupSha256
            : "store-1",
        mode === "token"
          ? cancellationId
          : mode === "sha"
            ? "a".repeat(64)
            : "store-2"
      );
      f.save();
      const result = await readNativeFenceStatus(actor, { eventId }, f.deps);
      expect(result.state).toBe(
        mode === "tenant" ? "unverifiable" : "cancelled"
      );
      if (mode !== "tenant")
        expect(result).toMatchObject({
          backup: { state: "unreadable" },
          errorCode: "native_fence_status_backup_identity",
        });
      expect(f.trace).toHaveLength(2);
    }
  );
  it.each([
    "protocol",
    "tenant",
    "token",
    "row_columns",
    "row_fingerprint",
    "original_schema",
    "original_token",
    "original_version",
    "base64",
    "etag",
  ])(
    "rejects schema/binding corruption %s even with correct backup SHA",
    async mode => {
      const f = setup();
      f.cancel(doc => {
        if (mode === "protocol") doc.protocol = "wrong";
        if (mode === "tenant") doc.storeId = 2;
        if (mode === "token") doc.token = cancellationId;
        if (mode === "row_columns") doc.rowSnapshot[0][0] = "unknown";
        if (mode === "row_fingerprint") doc.rowSnapshot[0][1] = eventId + 1;
        if (mode === "base64") doc.ledgerBytesBase64 = "%%%";
        if (mode === "etag") doc.ledgerEtag = 'W/"weak"';
        if (mode.startsWith("original_")) {
          const original = JSON.parse(
            Buffer.from(doc.ledgerBytesBase64, "base64").toString("utf8")
          );
          if (mode === "original_schema") original.schemaVersion = 99;
          if (mode === "original_token")
            original.serverFence.token = cancellationId;
          if (mode === "original_version")
            original.serverFence.version.sequence = 99;
          doc.ledgerBytesBase64 = Buffer.from(
            JSON.stringify(original),
            "utf8"
          ).toString("base64");
        }
      });
      expect(
        await readNativeFenceStatus(actor, { eventId }, f.deps)
      ).toMatchObject({
        state: "cancelled",
        cancellationId,
        backup: { state: "unreadable", sha256Verified: true },
        errorCode: "native_fence_status_backup_invalid",
      });
    }
  );
  it.each([
    "protocol",
    "token",
    "released",
    "version",
    "row_identity",
    "row_order",
  ])(
    "checks original snapshot %s beyond recalculated content SHA",
    async mode => {
      const f = setup(),
        { backupKey } = f.cancel();
      const backup = JSON.parse(f.backups.get(backupKey)!.text),
        original = JSON.parse(
          Buffer.from(backup.ledgerBytesBase64, "base64").toString("utf8")
        );
      if (mode === "protocol")
        original.serverFence.protocol = "different_protocol";
      if (mode === "token") original.serverFence.token = cancellationId;
      if (mode === "released")
        original.serverFence = {
          ...original.serverFence,
          state: "released",
          releasedAt: "2026-07-19T00:00:00.000Z",
          sqlOutcome: "committed_readback_confirmed",
          committedRowFingerprint: "a".repeat(64),
        };
      if (mode === "version") original.serverFence.version.recordRevision = 99;
      if (mode === "row_identity") backup.rowSnapshot[0][1] = eventId + 1;
      if (mode === "row_order")
        [backup.rowSnapshot[0], backup.rowSnapshot[1]] = [
          backup.rowSnapshot[1],
          backup.rowSnapshot[0],
        ];
      const originalText = JSON.stringify(original);
      backup.ledgerBytesBase64 = Buffer.from(originalText, "utf8").toString(
        "base64"
      );
      const text = JSON.stringify(backup),
        sha = hashText(text),
        key = `private/native-fence-cancellations/v1/store-1/${token}/${sha}.json`;
      f.backups.clear();
      f.backups.set(key, { text, etag: `"${sha}"` });
      if (f.document.serverFence.state !== "cancelled") throw Error("fixture");
      Object.assign(f.document.serverFence.cancellation, {
        expectedLedgerSha256: hashText(originalText),
        expectedRowFingerprint: hashText(JSON.stringify(backup.rowSnapshot)),
        backupSha256: sha,
        backupKey: key,
      });
      f.save();
      expect(
        await readNativeFenceStatus(actor, { eventId }, f.deps)
      ).toMatchObject({
        state: "cancelled",
        cancellationId,
        backup: { state: "unreadable", sha256Verified: true },
        errorCode: "native_fence_status_backup_invalid",
      });
    }
  );
  it("reads a confirmed cancelled fence after the ledger sequence advances, verifying the original backup", async () => {
    const f = setup();
    f.cancel();
    f.document.sequence = 2;
    f.save();
    expect(
      await readNativeFenceStatus(actor, { eventId }, f.deps)
    ).toMatchObject({
      state: "cancelled",
      cancellationId,
      backup: { state: "readable_verified", sha256Verified: true },
    });
  });
  it("rejects a weak backup read ETag without mutating a confirmed cancellation", async () => {
    const f = setup(),
      { backupKey } = f.cancel();
    f.backups.get(backupKey)!.etag = 'W/"weak"';
    expect(
      await readNativeFenceStatus(actor, { eventId }, f.deps)
    ).toMatchObject({
      state: "cancelled",
      cancellationId,
      backup: { state: "unreadable", sha256Verified: true },
      errorCode: "native_fence_status_backup_invalid",
    });
  });
  it.each(["row_read", "ledger_read", "ledger_invalid", "ledger_identity"])(
    "sanitizes %s without keys, URLs, bytes, SQL or secrets",
    async stage => {
      const f = setup();
      if (stage === "row_read") f.rows.read.mockRejectedValue(Error(secret));
      if (stage === "ledger_read")
        f.ledger.read = async () => {
          throw new LedgerStorageError(secret, "object_get", 403);
        };
      if (stage === "ledger_invalid") f.objects.get(f.key)!.text = secret;
      if (stage === "ledger_identity") {
        f.fence.version.observationId = "b".repeat(64);
        f.document.serverFence = localLedgerFenceSchema.parse({
          ...f.fence,
          state: "released",
          releasedAt: "2026-07-19T00:00:00.000Z",
          sqlOutcome: "committed_readback_confirmed",
          committedRowFingerprint: "a".repeat(64),
        });
        f.save();
      }
      const result = await readNativeFenceStatus(actor, { eventId }, f.deps);
      expect(result).toMatchObject({
        state: "unverifiable",
        errorCode: `native_fence_status_${stage}`,
      });
      expect(JSON.stringify(result)).not.toMatch(
        /SECRET|https:|private\/|Bearer|imageKey|documentJson|rowSnapshot|SELECT/
      );
    }
  );
});
