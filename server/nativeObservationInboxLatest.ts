import { z } from "zod";
import { summarizeLocalLedger } from "./localCupLedger";
import {
  LedgerConflict,
  requireLocalLedgerObjectFenceCapabilities,
  type BlobRead,
  type LocalLedgerBlobStore,
} from "./localCupLedgerStorage";
import { localLedgerFailureDiagnostic } from "./localLedgerRouteErrors";
import { NativeObservationInboxError, readNativeObservationInboxSnapshot } from "./nativeObservationInbox";

export const NATIVE_OBSERVATION_INBOX_LATEST_PROTOCOL = "ojala_native_observation_inbox_latest_v1";
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const device = z.string().uuid().regex(/^[a-f0-9-]{36}$/);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const at = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(at.getTime()) && at.toISOString().slice(0, 10) === value;
});
const scopeSchema = z.object({ storeId: id, deviceId: device, businessDate: day });
const revisionSchema = scopeSchema.extend({ sequence: id, documentSha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const confirmedObservationInboxLatestSchema = revisionSchema.extend({
  schemaVersion: z.literal(1),
  protocol: z.literal(NATIVE_OBSERVATION_INBOX_LATEST_PROTOCOL),
  receivedAt: z.iso.datetime(),
  registeredAt: z.iso.datetime().optional(),
}).strict();
export type ConfirmedObservationInboxLatestScope = z.infer<typeof scopeSchema>;
export type ConfirmedObservationInboxLatestRevision = z.infer<typeof revisionSchema>;
export type ConfirmedObservationInboxLatestMetadata = z.infer<typeof confirmedObservationInboxLatestSchema>;
const MAX_ATTEMPTS = 3;
const strongEtag = (etag: string) => /^"[\x21\x23-\x7e\x80-\xff]+"$/.test(etag);

function fail(message: string, error?: unknown): never {
  if (error !== undefined) {
    const diagnostic = localLedgerFailureDiagnostic(error);
    if (diagnostic.blockerCode !== "unclassified_failure") {
      message += ` [stage=${diagnostic.stage}; blocker=${diagnostic.blockerCode}`
        + (diagnostic.upstreamStatus === undefined ? "" : `; upstream_status=${diagnostic.upstreamStatus}`) + "]";
    }
  }
  throw new NativeObservationInboxError("INTERNAL_SERVER_ERROR", message);
}

export function confirmedObservationInboxLatestKey(scope: ConfirmedObservationInboxLatestScope) {
  const checked = scopeSchema.parse(scope);
  return `private/native-observation-inbox-latest/v1/store-${checked.storeId}/${checked.deviceId}/${checked.businessDate}.json`;
}

function validateScope(scope: ConfirmedObservationInboxLatestScope, timeZone: string) {
  try {
    const checked = scopeSchema.parse(scope);
    if (typeof timeZone !== "string" || !timeZone.trim()) throw Error("timezone_required");
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return checked;
  } catch {
    throw new NativeObservationInboxError("BAD_REQUEST", "Invalid latest observation inbox scope or timezone");
  }
}

async function readIndex(store: LocalLedgerBlobStore, key: string): Promise<BlobRead | null> {
  let actual: BlobRead | null;
  try { actual = await store.read(key); }
  catch (error) { return fail("Latest observation inbox index read unavailable", error); }
  // Only the adapter's actual object-404 is represented by null. A 403 is an error.
  if (actual && !strongEtag(actual.etag)) return fail("Latest observation inbox index identity missing or weak");
  return actual;
}

function checkIndex(actual: BlobRead, scope: ConfirmedObservationInboxLatestScope) {
  let metadata: ConfirmedObservationInboxLatestMetadata;
  try { metadata = confirmedObservationInboxLatestSchema.parse(JSON.parse(actual.text)); }
  catch { return fail("Stored latest observation inbox index is invalid"); }
  if (metadata.storeId !== scope.storeId || metadata.deviceId !== scope.deviceId || metadata.businessDate !== scope.businessDate) {
    throw new NativeObservationInboxError("CONFLICT", "Latest observation inbox index scope conflicts");
  }
  for (const timestamp of [metadata.receivedAt, metadata.registeredAt]) {
    if (timestamp !== undefined && (!Number.isFinite(Date.parse(timestamp)) || Date.parse(timestamp) > Date.now() + 120000)) {
      return fail("Stored latest observation inbox index time is invalid");
    }
  }
  return metadata;
}

/** Check the complete original schema/hash/records, never a reconstructed ledger.
 * Surround the revision's two GETs with two index GETs. A moving pointer requires
 * a fresh bounded attempt; it never permits returning the old revision as latest.
 */
async function confirmedIndex(
  indexStore: LocalLedgerBlobStore,
  revisionStore: LocalLedgerBlobStore,
  scope: ConfirmedObservationInboxLatestScope,
  timeZone: string,
) {
  const key = confirmedObservationInboxLatestKey(scope);
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const actual = await readIndex(indexStore, key);
    if (!actual) {
      if (attempt === 0) return null;
      return fail("Latest observation inbox index disappeared during confirmation");
    }
    const metadata = checkIndex(actual, scope);
    const snapshot = await readNativeObservationInboxSnapshot(revisionStore, {
      ...scope, sequence: metadata.sequence, documentSha256: metadata.documentSha256,
    }, timeZone);
    if (!snapshot) return fail("Latest observation inbox original revision is missing");
    if (snapshot.stored.receivedAt !== metadata.receivedAt) return fail("Latest observation inbox original receipt time conflicts");
    const fresh = await readIndex(indexStore, key);
    if (!fresh) return fail("Latest observation inbox index disappeared during confirmation");
    if (fresh.etag !== actual.etag || fresh.text !== actual.text) continue;
    return { actual: fresh, metadata, snapshot };
  }
  return fail("Latest observation inbox index changed during bounded confirmation");
}

/** Called only after ingestion ACK. Writes metadata in this private namespace;
 * never writes/recreates the original revision, a legacy ledger, or SQL.
 */
export async function registerConfirmedObservationInboxLatest(
  indexStore: LocalLedgerBlobStore,
  revisionStore: LocalLedgerBlobStore,
  scope: ConfirmedObservationInboxLatestRevision,
  timeZone: string,
): Promise<ConfirmedObservationInboxLatestMetadata> {
  const identity = validateScope(scope, timeZone);
  let revision: ConfirmedObservationInboxLatestRevision;
  try { revision = revisionSchema.parse(scope); }
  catch { throw new NativeObservationInboxError("BAD_REQUEST", "Invalid latest observation inbox revision identity"); }
  try {
    requireLocalLedgerObjectFenceCapabilities(indexStore);
    requireLocalLedgerObjectFenceCapabilities(revisionStore);
  } catch { return fail("Latest observation inbox requires origin conditional-write and stable-object capabilities"); }
  const original = await readNativeObservationInboxSnapshot(revisionStore, revision, timeZone);
  if (!original) return fail("Latest observation inbox original revision is missing; no index registered");
  const candidate: ConfirmedObservationInboxLatestMetadata = {
    schemaVersion: 1,
    protocol: NATIVE_OBSERVATION_INBOX_LATEST_PROTOCOL,
    ...revision,
    receivedAt: original.stored.receivedAt,
    registeredAt: new Date().toISOString(),
  };
  const key = confirmedObservationInboxLatestKey(identity);
  const text = JSON.stringify(candidate);
  const readback = async () => {
    const confirmed = await confirmedIndex(indexStore, revisionStore, identity, timeZone);
    if (!confirmed || confirmed.actual.text !== text) return fail("Latest observation inbox exact index write readback mismatch");
    return confirmed.metadata;
  };
  try {
    // Never infer absence from a prior GET (especially 403). Always try the
    // conditional create first, and only LedgerConflict admits the CAS path.
    await indexStore.compareAndPut(key, text, null);
  } catch (error) {
    if (!(error instanceof LedgerConflict)) return fail("Latest observation inbox conditional create unconfirmed", error);
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const current = await confirmedIndex(indexStore, revisionStore, identity, timeZone);
      if (!current) return fail("Latest observation inbox create conflict without a confirmed index");
      if (current.metadata.sequence === revision.sequence && current.metadata.documentSha256 !== revision.documentSha256) {
        throw new NativeObservationInboxError("CONFLICT", "Latest observation inbox same sequence has a different document hash");
      }
      // Identical replay and late arrivals preserve all existing pointer bytes,
      // original receipt time, registration time, and the higher revision.
      if (current.metadata.sequence >= revision.sequence) return current.metadata;
      try { await indexStore.compareAndPut(key, text, current.actual.etag); }
      catch (error) {
        if (error instanceof LedgerConflict) continue;
        return fail("Latest observation inbox conditional update unconfirmed", error);
      }
      return readback();
    }
    return fail("Latest observation inbox concurrent update exhausted bounded retries");
  }
  return readback();
}

/** Read-only dashboard view: exactly one complete latest revision, not a union. */
export async function readLatestConfirmedObservationInbox(
  indexStore: LocalLedgerBlobStore,
  revisionStore: LocalLedgerBlobStore,
  scope: ConfirmedObservationInboxLatestScope,
  timeZone: string,
) {
  const identity = validateScope(scope, timeZone);
  const confirmed = await confirmedIndex(indexStore, revisionStore, identity, timeZone);
  if (!confirmed) return null;
  return {
    sequence: confirmed.metadata.sequence,
    documentSha256: confirmed.metadata.documentSha256,
    ...summarizeLocalLedger(confirmed.snapshot.parsed, confirmed.snapshot.stored.receivedAt),
    source: "native_evidence_inbox" as const,
    sourceAuthority: "ingestion_only" as const,
    lastReadAt: new Date().toISOString(),
    inboxAvailability: "received" as const,
  };
}
