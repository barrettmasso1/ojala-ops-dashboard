import { z } from "zod";
import { localLedgerInputSchema, parseLocalLedger, type ParsedLocalLedger } from "./localCupLedger";
import { localLedgerFailureDiagnostic } from "./localLedgerRouteErrors";
import {
  LedgerConflict,
  requireLocalLedgerObjectFenceCapabilities,
  type BlobRead,
  type LocalLedgerBlobStore,
} from "./localCupLedgerStorage";

/** Sender claims only. This namespace has no native-ledger or CV authority. */
export const NATIVE_OBSERVATION_INBOX_PROTOCOL = "ojala_native_observation_inbox_v1";
export const NATIVE_OBSERVATION_INBOX_RECEIPT = "ojala_native_observation_inbox_receipt_v1";
export const nativeObservationInboxInput = localLedgerInputSchema.extend({
  apiKey: z.string().min(1).max(2048),
}).strict();
export type NativeObservationInboxInput = z.infer<typeof nativeObservationInboxInput>;
type LedgerEnvelope = z.infer<typeof localLedgerInputSchema>;

export class NativeObservationInboxError extends Error {
  constructor(public readonly code: "BAD_REQUEST" | "CONFLICT" | "INTERNAL_SERVER_ERROR", message: string) {
    super(message);
    this.name = "NativeObservationInboxError";
  }
}

const deviceSchema = z.string().uuid().regex(/^[a-f0-9-]{36}$/);
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(day => {
  const at = new Date(`${day}T00:00:00.000Z`);
  return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === day;
});
const storedInboxSchema = localLedgerInputSchema.extend({
  schemaVersion: z.literal(1),
  protocol: z.literal(NATIVE_OBSERVATION_INBOX_PROTOCOL),
  authority: z.literal("ingestion_only"),
  status: z.literal("recibido_sin_validar"),
  storeId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  deviceId: deviceSchema,
  businessDate: daySchema,
  cameraName: z.literal("handoff"),
  receivedAt: z.iso.datetime(),
}).strict();
type StoredInbox = z.infer<typeof storedInboxSchema>;
type InboxScope = { storeId: number; deviceId: string; businessDate: string; sequence: number };

export function nativeObservationInboxKey(scope: InboxScope) {
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(scope.storeId);
  deviceSchema.parse(scope.deviceId);
  daySchema.parse(scope.businessDate);
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(scope.sequence);
  return `native-evidence-inbox/v1/store-${scope.storeId}/${scope.deviceId}/${scope.businessDate}/revision-${scope.sequence}.json`;
}

function persistedFailure(message: string, error?: unknown): never {
  if (error !== undefined) {
    const diagnostic = localLedgerFailureDiagnostic(error);
    if (diagnostic.blockerCode !== "unclassified_failure") {
      message += ` [stage=${diagnostic.stage}; blocker=${diagnostic.blockerCode}`
        + (diagnostic.upstreamStatus === undefined ? "" : `; upstream_status=${diagnostic.upstreamStatus}`) + "]";
    }
  }
  throw new NativeObservationInboxError("INTERNAL_SERVER_ERROR", message);
}

async function readConfirmed(store: LocalLedgerBlobStore, key: string): Promise<BlobRead> {
  let actual: BlobRead | null;
  try { actual = await store.read(key); }
  catch (error) { return persistedFailure("Observation inbox readback unavailable; no receipt confirmed", error); }
  if (!actual || !/^[\"][\x21\x23-\x7e\x80-\xff]+[\"]$/.test(actual.etag)) {
    return persistedFailure("Observation inbox object identity missing; no receipt confirmed");
  }
  return actual;
}

function checkStored(text: string, scope: InboxScope, timeZone: string) {
  let stored: StoredInbox;
  let parsed: ParsedLocalLedger;
  try {
    stored = storedInboxSchema.parse(JSON.parse(text));
    parsed = parseLocalLedger({ sequence: stored.sequence, documentJson: stored.documentJson,
      documentSha256: stored.documentSha256 }, timeZone);
  } catch {
    return persistedFailure("Stored observation inbox object is invalid; no receipt confirmed");
  }
  if (stored.storeId !== scope.storeId || stored.deviceId !== scope.deviceId
      || stored.businessDate !== scope.businessDate || stored.sequence !== scope.sequence
      || parsed.document.deviceId !== stored.deviceId || parsed.document.businessDate !== stored.businessDate
      || parsed.document.cameraName !== stored.cameraName) {
    throw new NativeObservationInboxError("CONFLICT", "Stored observation inbox scope or revision conflicts");
  }
  if (!Number.isFinite(Date.parse(stored.receivedAt)) || Date.parse(stored.receivedAt) > Date.now() + 120000) {
    return persistedFailure("Stored observation inbox receipt time is invalid");
  }
  return { stored, parsed };
}

function requireSameEnvelope(stored: StoredInbox, input: LedgerEnvelope) {
  if (stored.sequence !== input.sequence || stored.documentSha256 !== input.documentSha256
      || stored.documentJson !== input.documentJson) {
    throw new NativeObservationInboxError("CONFLICT", "Observation inbox revision already exists with different document bytes or hash");
  }
}

/**
 * The only write is a conditional create in the inbox namespace. No daily-ledger
 * read, update, fence acquisition/finalization, SQL, analysis or count dependency.
 * The authenticated tenant is supplied by the server, never by the sender.
 */
export async function ingestNativeObservationInbox(
  store: LocalLedgerBlobStore,
  input: LedgerEnvelope,
  tenant: { id: number; timezone: string },
) {
  // Real admission time, not a sender timestamp or synthetic receipt time.
  const receivedAt = new Date();
  let parsed: ParsedLocalLedger;
  let scope: InboxScope;
  let key: string;
  try {
    if (!tenant || typeof tenant.timezone !== "string" || !tenant.timezone.trim()) throw Error("store_scope_required");
    const envelope = localLedgerInputSchema.strict().parse(input);
    parsed = parseLocalLedger(envelope, tenant.timezone, receivedAt);
    scope = { storeId: tenant.id, deviceId: parsed.document.deviceId,
      businessDate: parsed.document.businessDate, sequence: parsed.input.sequence };
    key = nativeObservationInboxKey(scope);
  } catch {
    throw new NativeObservationInboxError("BAD_REQUEST", "Invalid observation batch envelope, tenant scope or local ledger integrity");
  }
  try { requireLocalLedgerObjectFenceCapabilities(store); }
  catch { return persistedFailure("Observation inbox requires origin conditional-create and stable-object capabilities"); }

  const candidate: StoredInbox = {
    schemaVersion: 1,
    protocol: NATIVE_OBSERVATION_INBOX_PROTOCOL,
    authority: "ingestion_only",
    status: "recibido_sin_validar",
    storeId: scope.storeId,
    deviceId: scope.deviceId,
    businessDate: scope.businessDate,
    cameraName: parsed.document.cameraName,
    sequence: parsed.input.sequence,
    documentJson: parsed.input.documentJson,
    documentSha256: parsed.input.documentSha256,
    receivedAt: receivedAt.toISOString(),
  };
  const candidateText = JSON.stringify(candidate);
  let disposition: "created" | "already_persisted" = "created";
  try {
    // Never read-then-update; an existing revision is immutable, including time.
    await store.compareAndPut(key, candidateText, null);
  } catch (error) {
    if (!(error instanceof LedgerConflict)) {
      return persistedFailure("Observation inbox conditional create unconfirmed; no receipt issued", error);
    }
    disposition = "already_persisted";
  }

  let actual = await readConfirmed(store, key);
  if (disposition === "created" && actual.text !== candidateText) {
    return persistedFailure("Observation inbox exact create readback mismatch; no receipt issued");
  }
  let checked = checkStored(actual.text, scope, tenant.timezone);
  requireSameEnvelope(checked.stored, parsed.input);
  if (disposition === "already_persisted") {
    // A conflict is not an ACK. Confirm the same complete immutable object again;
    // reject disappearance, ETag drift or byte drift instead of returning input.
    const fresh = await readConfirmed(store, key);
    if (fresh.text !== actual.text || fresh.etag !== actual.etag) {
      return persistedFailure("Observation inbox replay readback changed; no receipt issued");
    }
    actual = fresh;
    checked = checkStored(actual.text, scope, tenant.timezone);
    requireSameEnvelope(checked.stored, parsed.input);
  }
  const { stored, parsed: confirmed } = checked;
  return {
    success: true as const,
    disposition,
    retryable: false as const,
    receipt: observationInboxReceipt(stored, confirmed),
  };
}

function observationInboxReceipt(stored: StoredInbox, confirmed: ParsedLocalLedger) {
  return {
      protocol: NATIVE_OBSERVATION_INBOX_RECEIPT,
      persisted: true as const,
      authority: stored.authority,
      status: stored.status,
      storeId: stored.storeId,
      deviceId: stored.deviceId,
      businessDate: stored.businessDate,
      cameraName: stored.cameraName,
      sequence: stored.sequence,
      documentSha256: stored.documentSha256,
      observationsPersisted: confirmed.observations.length,
      receivedAt: stored.receivedAt,
      payloadAuthority: "sender_supplied_claims_only" as const,
      nativeLedgerAdvanced: false as const,
      nativeProofCreated: false as const,
      externalAiInvoked: false as const,
      physicalDeliveryCountCreated: false as const,
      countsAreSales: false as const,
  };
}

export const nativeObservationInboxReceiptInput = z.object({
  apiKey: z.string().min(1).max(2048), deviceId: deviceSchema, businessDate: daySchema,
  sequence: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  documentSha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

/** Read an exact revision, not a mutable latest pointer; no writes or ledger access. */
export async function readNativeObservationInboxSnapshot(
  store: LocalLedgerBlobStore,
  scope: InboxScope & { documentSha256: string },
  timeZone: string,
) {
  let key: string;
  try {
    key = nativeObservationInboxKey(scope);
    z.string().regex(/^[a-f0-9]{64}$/).parse(scope.documentSha256);
  } catch { throw new NativeObservationInboxError("BAD_REQUEST", "Invalid observation inbox receipt identity"); }
  let actual: BlobRead | null;
  try { actual = await store.read(key); }
  catch (error) { return persistedFailure("Observation inbox readback unavailable; no receipt confirmed", error); }
  if (!actual) return null;
  if (!/^[\"][\x21\x23-\x7e\x80-\xff]+[\"]$/.test(actual.etag)) return persistedFailure("Observation inbox object identity missing; no receipt confirmed");
  const checked = checkStored(actual.text, scope, timeZone);
  if (checked.stored.documentSha256 !== scope.documentSha256) throw new NativeObservationInboxError("CONFLICT", "Observation inbox receipt document hash conflicts");
  const confirmed = await readConfirmed(store, key);
  if (confirmed.text !== actual.text || confirmed.etag !== actual.etag) return persistedFailure("Observation inbox readback changed; no receipt confirmed");
  return { ...checked, etag: confirmed.etag };
}

/** Existing public receipt remains metadata-only; the snapshot is server-internal. */
export async function readNativeObservationInboxReceipt(
  store: LocalLedgerBlobStore,
  scope: InboxScope & { documentSha256: string },
  timeZone: string,
) {
  const snapshot = await readNativeObservationInboxSnapshot(store, scope, timeZone);
  return snapshot ? observationInboxReceipt(snapshot.stored, snapshot.parsed) : null;
}
