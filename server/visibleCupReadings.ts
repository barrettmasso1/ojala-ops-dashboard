import { createHash } from "node:crypto";
import { z } from "zod";
import { LedgerConflict, LedgerStorageError, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";
import { localLedgerFailureDiagnostic, type LocalLedgerFailureDiagnostic } from "./localLedgerRouteErrors";

const PROTOCOL = "ojala_visible_cup_readings_v1" as const;
const AUTHORITY = "visible_snapshot_only" as const;
const MAX_INPUT = 524288;
const MAX_CAS_ATTEMPTS = 3;
const hash = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const deviceSchema = z.string().uuid().regex(/^[a-f0-9-]{36}$/);
const storeIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const daySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
});
const scopeSchema = z.object({ storeId: storeIdSchema, deviceId: deviceSchema, businessDate: daySchema }).strict();
const ingestInputSchema = z.object({ deviceId: deviceSchema, jsonlText: z.string().min(1).max(MAX_INPUT) }).strict();
export const visibleCupReadingsInput = ingestInputSchema.extend({ apiKey: z.string().min(1).max(2048) }).strict();
export type VisibleCupReadingsScope = z.infer<typeof scopeSchema>;

export class VisibleCupReadingsError extends Error {
  constructor(public readonly code: "BAD_REQUEST" | "CONFLICT" | "INTERNAL_SERVER_ERROR", message: string,
    public readonly diagnostic?: LocalLedgerFailureDiagnostic) {
    super(message);
    this.name = "VisibleCupReadingsError";
  }
}
const fail = (message: string, diagnostic?: LocalLedgerFailureDiagnostic): never => {
  throw new VisibleCupReadingsError("INTERNAL_SERVER_ERROR", message, diagnostic);
};
const conflict = (): never => { throw new VisibleCupReadingsError("CONFLICT", "Visible cup reading identity conflicts with existing fields",
  { stage: "stored_validation", blockerCode: "visible_reading_identity_conflict" }); };

function storageDiagnostic(error: unknown, stage: "object_get" | "object_put"): LocalLedgerFailureDiagnostic {
  const diagnostic = localLedgerFailureDiagnostic(error);
  if (diagnostic.blockerCode === "unclassified_failure" && error instanceof LedgerStorageError) {
    // Typed adapter metadata can classify opaque errors without inspecting or
    // retaining their private body. The shared allowlist bounds the HTTP status.
    const prefix = { object_get: "ledger_storage_read_failed", object_put: "ledger_storage_write_failed", presign_put: "ledger_storage_presign_failed" }[error.stage];
    const typed = localLedgerFailureDiagnostic(new Error(`${prefix}_${error.status}`));
    if (typed.stage !== "unknown") return typed;
  }
  return { ...diagnostic, stage: diagnostic.stage === "unknown" ? stage : diagnostic.stage };
}

const observedSchema = z.iso.datetime({ offset: true }).max(128);
const labelsSchema = z.array(z.string().min(1).max(256).refine(label => label.trim().length > 0)).max(1000);
const sourceSchema = z.object({
  observed_at: observedSchema,
  visible_cups: z.number().int().min(0).max(1000),
  labels: labelsSchema,
}).strict().refine(value => value.labels.length === value.visible_cups);
const recordSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  observedAt: observedSchema,
  visibleCups: z.number().int().min(0).max(1000),
  labels: labelsSchema,
  sourceLine: z.string().min(1).max(MAX_INPUT).refine(line => !line.includes("\n")),
  sourceLineSha256: z.string().regex(/^[a-f0-9]{64}$/),
  receivedAt: z.iso.datetime(),
}).strict();
export type VisibleCupReading = z.infer<typeof recordSchema>;
const documentSchema = z.object({
  schemaVersion: z.literal(1), protocol: z.literal(PROTOCOL), authority: z.literal(AUTHORITY),
  storeId: storeIdSchema, deviceId: deviceSchema, businessDate: daySchema,
  records: z.array(recordSchema),
}).strict();
type Document = z.infer<typeof documentSchema>;
type ParsedReading = VisibleCupReading & { businessDate: string };

export function visibleCupReadingsKey(scope: VisibleCupReadingsScope): string {
  const result = scopeSchema.safeParse(scope);
  if (!result.success) throw new VisibleCupReadingsError("BAD_REQUEST", "Invalid visible cup readings scope",
    { stage: "reference_validation", blockerCode: "visible_scope_invalid" });
  const { storeId, deviceId, businessDate } = result.data;
  return `private/visible-cup-readings/v1/store-${storeId}/${deviceId}/${businessDate}.json`;
}

function dayFormatter(timeZone: string) {
  if (typeof timeZone !== "string" || !timeZone.trim()) throw Error("invalid_timezone");
  return new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
}
function businessDay(at: string, formatter: Intl.DateTimeFormat): string {
  const parts = formatter.formatToParts(new Date(at));
  const part = (type: string) => parts.find(value => value.type === type)!.value;
  return daySchema.parse(`${part("year")}-${part("month")}-${part("day")}`);
}
// Preserve sub-millisecond precision: Date.toISOString alone would collapse
// distinct observations. Equivalent offsets and trailing fractional zeroes dedup.
function canonicalUtc(at: string): string {
  const iso = new Date(at).toISOString();
  const fraction = (at.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/)?.[1] ?? "").replace(/0+$/, "").padEnd(3, "0");
  return `${iso.slice(0, 19)}.${fraction}Z`;
}
function readingId(deviceId: string, observedAt: string): string {
  return hash(`${deviceId}/${canonicalUtc(observedAt)}`);
}
function compareInstants(a: string, b: string): number {
  const x = canonicalUtc(a), y = canonicalUtc(b);
  const seconds = x.slice(0, 19).localeCompare(y.slice(0, 19));
  if (seconds) return seconds;
  const xf = x.slice(20, -1), yf = y.slice(20, -1), length = Math.max(xf.length, yf.length);
  return xf.padEnd(length, "0").localeCompare(yf.padEnd(length, "0"));
}
function compareObservations(a: VisibleCupReading, b: VisibleCupReading): number {
  return compareInstants(a.observedAt, b.observedAt);
}
function sameReading(a: VisibleCupReading, b: VisibleCupReading): boolean {
  return canonicalUtc(a.observedAt) === canonicalUtc(b.observedAt)
    && a.visibleCups === b.visibleCups && JSON.stringify(a.labels) === JSON.stringify(b.labels);
}
function requireCapabilities(store: LocalLedgerBlobStore) {
  const capabilities = store.objectFenceCapabilities;
  if (capabilities?.conditionalPutAtOrigin !== true || capabilities.stableObjectIdentity !== true) {
    fail("Visible cup readings require direct-origin conditional writes and stable object identity",
      { stage: "configuration", blockerCode: "visible_storage_capability_unavailable" });
  }
}
async function get(store: LocalLedgerBlobStore, key: string): Promise<BlobRead | null> {
  let value: BlobRead | null;
  try { value = await store.read(key); }
  catch (error) { return fail("Visible cup readings GET unavailable", storageDiagnostic(error, "object_get")); }
  // The adapter may return null ONLY on a real 404, never a forbidden GET.
  if (value === null) return null;
  if (!value || typeof value.text !== "string" || typeof value.etag !== "string"
    || !/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(value.etag)) {
    return fail("Visible cup readings strong GET identity unavailable",
      { stage: "object_get", blockerCode: "visible_get_identity_unverifiable" });
  }
  return value;
}
function parseLines(jsonlText: string, deviceId: string, formatter: Intl.DateTimeFormat, now: Date): ParsedReading[] {
  if (Buffer.byteLength(jsonlText, "utf8") > MAX_INPUT) throw Error("input_too_large");
  const lines = jsonlText.split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (!lines.length) throw Error("empty_file");
  const identities = new Map<string, ParsedReading>();
  return lines.map(sourceLine => {
    const source = sourceSchema.parse(JSON.parse(sourceLine));
    if (compareInstants(source.observed_at, new Date(now.getTime() + 120000).toISOString()) > 0) throw Error("future_observation");
    const record: ParsedReading = {
      id: readingId(deviceId, source.observed_at), observedAt: source.observed_at,
      visibleCups: source.visible_cups, labels: source.labels, sourceLine,
      sourceLineSha256: hash(sourceLine), receivedAt: now.toISOString(),
      businessDate: businessDay(source.observed_at, formatter),
    };
    const previous = identities.get(record.id);
    if (previous && (previous.businessDate !== record.businessDate || !sameReading(previous, record))) conflict();
    identities.set(record.id, previous ?? record);
    return record;
  });
}
function checkDocument(text: string, scope: VisibleCupReadingsScope, formatter: Intl.DateTimeFormat): Document {
  let document: Document;
  try { document = documentSchema.parse(JSON.parse(text)); }
  catch { return fail("Stored visible cup readings document is invalid",
    { stage: "stored_validation", blockerCode: "visible_stored_document_invalid" }); }
  if (document.storeId !== scope.storeId || document.deviceId !== scope.deviceId || document.businessDate !== scope.businessDate) {
    throw new VisibleCupReadingsError("CONFLICT", "Stored visible cup readings scope conflicts",
      { stage: "stored_validation", blockerCode: "visible_stored_scope_conflict" });
  }
  try {
    const seen = new Set<string>();
    const now = Date.now();
    for (let index = 0; index < document.records.length; index++) {
      const record = document.records[index];
      const source = sourceSchema.parse(JSON.parse(record.sourceLine));
      if (hash(record.sourceLine) !== record.sourceLineSha256 || record.observedAt !== source.observed_at
        || record.visibleCups !== source.visible_cups || JSON.stringify(record.labels) !== JSON.stringify(source.labels)
        || record.id !== readingId(scope.deviceId, record.observedAt) || seen.has(record.id)
        || businessDay(record.observedAt, formatter) !== scope.businessDate
        || compareInstants(record.observedAt, new Date(now + 120000).toISOString()) > 0
        || Date.parse(record.receivedAt) > now + 120000
        || compareInstants(record.observedAt, new Date(Date.parse(record.receivedAt) + 120000).toISOString()) > 0
        || new Date(record.receivedAt).toISOString() !== record.receivedAt
        || (index > 0 && compareObservations(document.records[index - 1], record) >= 0)) {
        throw Error("invalid_record");
      }
      seen.add(record.id);
    }
  } catch { return fail("Stored visible cup reading integrity is invalid",
    { stage: "stored_validation", blockerCode: "visible_stored_integrity_invalid" }); }
  return document;
}
function merge(document: Document, input: ParsedReading[]): Document {
  const records = new Map(document.records.map(record => [record.id, record]));
  for (const { businessDate, ...record } of input) {
    if (businessDate !== document.businessDate) conflict();
    const previous = records.get(record.id);
    if (previous && !sameReading(previous, record)) conflict();
    // Semantic duplicates keep the first raw line and first reception timestamp.
    if (!previous) records.set(record.id, record);
  }
  return { ...document, records: Array.from(records.values()).sort(compareObservations) };
}

function confirmReadback(
  actual: BlobRead | null, expected: Document, candidateText: string,
  scope: VisibleCupReadingsScope, formatter: Intl.DateTimeFormat,
  message: string, unchanged?: BlobRead,
): Document {
  if (!actual) return fail(message, { stage: "object_get", blockerCode: "visible_readback_missing" });
  const confirmed = checkDocument(actual.text, scope, formatter);
  if (actual.text === candidateText && (!unchanged || actual.etag === unchanged.etag)) return confirmed;
  // The daily object can advance after our CAS (or during a read-only replay).
  // A fresh strong GET may confirm an append, but never a replacement: every
  // candidate row, including its original source bytes/hash/receivedAt, remains.
  // Equal-size byte/ETag drift is not evidence of an independent append.
  const mismatch = (): never => fail(message, { stage: "stored_validation", blockerCode: "visible_readback_mismatch" });
  if (confirmed.records.length <= expected.records.length || (unchanged && actual.etag === unchanged.etag)) return mismatch();
  const records = new Map(confirmed.records.map(record => [record.id, record]));
  for (const record of expected.records) {
    const persisted = records.get(record.id);
    if (!persisted || persisted.observedAt !== record.observedAt || persisted.visibleCups !== record.visibleCups
      || JSON.stringify(persisted.labels) !== JSON.stringify(record.labels)
      || persisted.sourceLine !== record.sourceLine || persisted.sourceLineSha256 !== record.sourceLineSha256
      || persisted.receivedAt !== record.receivedAt) return mismatch();
  }
  return confirmed;
}

function transientGetFailure(error: unknown): boolean {
  if (!(error instanceof VisibleCupReadingsError) || error.message !== "Visible cup readings GET unavailable") return false;
  const diagnostic = error.diagnostic;
  if (!diagnostic) return false;
  if (diagnostic.upstreamStatus !== undefined) {
    return diagnostic.upstreamStatus === 408 || diagnostic.upstreamStatus === 429 || diagnostic.upstreamStatus >= 500;
  }
  return diagnostic.blockerCode === "unclassified_failure" || diagnostic.blockerCode === "request_interrupted";
}

async function putAndConfirmReadback(
  store: LocalLedgerBlobStore, key: string, expectedEtag: string | null,
  candidate: Document, candidateText: string, scope: VisibleCupReadingsScope, formatter: Intl.DateTimeFormat,
  writeMessage: string, readbackMessage: string,
): Promise<{ actual: BlobRead; confirmed: Document }> {
  let writeFailure: LocalLedgerFailureDiagnostic | undefined;
  try { await store.compareAndPut(key, candidateText, expectedEtag); }
  catch (error) {
    if (error instanceof LedgerConflict) throw error;
    writeFailure = storageDiagnostic(error, "object_put");
  }
  // An uncertain PUT gets exactly one independent GET, never another PUT.
  // Only an acknowledged PUT permits one additional GET after a transient read
  // failure. Missing/corrupt/weak or mismatching evidence is never retried here.
  let actual: BlobRead | null;
  try { actual = await get(store, key); }
  catch (error) {
    if (writeFailure || !transientGetFailure(error)) throw error;
    actual = await get(store, key);
  }
  if (!actual && writeFailure) return fail(writeMessage, writeFailure);
  const confirmed = confirmReadback(actual, candidate, candidateText, scope, formatter,
    writeFailure ? writeMessage : readbackMessage);
  return { actual: actual!, confirmed };
}

/** Private visible snapshots only: no units, delivery counts, sales or other namespaces. */
export async function ingestVisibleCupReadings(
  store: LocalLedgerBlobStore,
  input: { deviceId: string; jsonlText: string },
  tenant: { id: number; timezone: string },
) {
  const receivedAt = new Date();
  let envelope: z.infer<typeof ingestInputSchema>, formatter: Intl.DateTimeFormat, readings: ParsedReading[], storeId: number;
  try {
    envelope = ingestInputSchema.parse(input);
    storeId = storeIdSchema.parse(tenant.id);
    formatter = dayFormatter(tenant.timezone);
    readings = parseLines(envelope.jsonlText, envelope.deviceId, formatter, receivedAt);
  } catch (error) {
    if (error instanceof VisibleCupReadingsError) throw error;
    throw new VisibleCupReadingsError("BAD_REQUEST", "Invalid visible cup readings file or tenant scope",
      { stage: "reference_validation", blockerCode: "visible_input_invalid" });
  }
  requireCapabilities(store);
  const grouped = new Map<string, ParsedReading[]>();
  for (const reading of readings) {
    const group = grouped.get(reading.businessDate);
    if (group) group.push(reading);
    else grouped.set(reading.businessDate, [reading]);
  }
  // Validate every current day and all semantic conflicts before starting writes.
  const pending = [];
  for (const businessDate of Array.from(grouped.keys()).sort()) {
    const scope = { storeId, deviceId: envelope.deviceId, businessDate };
    const key = visibleCupReadingsKey(scope);
    const empty: Document = { schemaVersion: 1, protocol: PROTOCOL, authority: AUTHORITY, ...scope, records: [] };
    let before: BlobRead | null;
    let confirmed: Document | undefined;
    try { before = await get(store, key); }
    catch (readError) {
      if (!(readError instanceof VisibleCupReadingsError) || readError.message !== "Visible cup readings GET unavailable") throw readError;
      // An unreadable GET is NOT absence. Origin If-None-Match proves whether a
      // first creation is possible without changing any existing object.
      const first = merge(empty, grouped.get(businessDate)!);
      const firstText = JSON.stringify(first);
      try {
        ({ actual: before, confirmed } = await putAndConfirmReadback(store, key, null, first, firstText, scope, formatter,
          "Visible cup readings first conditional creation unconfirmed", "Visible cup readings first exact GET readback mismatch"));
      }
      catch (writeError) {
        if (writeError instanceof LedgerConflict) throw readError;
        throw writeError;
      }
    }
    const document = before ? checkDocument(before.text, scope, formatter) : empty;
    merge(document, grouped.get(businessDate)!);
    pending.push({ scope, key, before, document, empty, input: grouped.get(businessDate)!, confirmed });
  }
  const days: Array<{ businessDate: string; readings: number; totalStoredReadings: number }> = [];
  for (const day of pending) {
    if (day.confirmed) {
      days.push({ businessDate: day.scope.businessDate, readings: day.input.length, totalStoredReadings: day.confirmed.records.length });
      continue;
    }
    let { before, document } = day;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const next = merge(document, day.input);
      const changed = !before || next.records.length !== document.records.length;
      const candidateText = changed ? JSON.stringify(next) : before!.text;
      let confirmed: Document;
      if (changed) {
        try {
          ({ confirmed } = await putAndConfirmReadback(store, day.key, before?.etag ?? null, next, candidateText, day.scope, formatter,
            "Visible cup readings conditional write unconfirmed", "Visible cup readings exact GET readback mismatch; no receipt confirmed"));
        }
        catch (error) {
          if (!(error instanceof LedgerConflict)) throw error;
          if (attempt === MAX_CAS_ATTEMPTS - 1) {
            throw new VisibleCupReadingsError("CONFLICT", "Visible cup readings concurrent update limit reached",
              { stage: "object_put", blockerCode: "visible_cas_conflict_limit" });
          }
          before = await get(store, day.key);
          document = before ? checkDocument(before.text, day.scope, formatter) : day.empty;
          continue;
        }
      } else {
        const actual = await get(store, day.key);
        confirmed = confirmReadback(actual, next, candidateText, day.scope, formatter,
          "Visible cup readings exact GET readback mismatch; no receipt confirmed", before!);
      }
      days.push({ businessDate: day.scope.businessDate, readings: day.input.length, totalStoredReadings: confirmed.records.length });
      break;
    }
  }
  return {
    success: true as const,
    receipt: {
      protocol: "ojala_visible_cup_readings_receipt_v1" as const, authority: AUTHORITY,
      storeId, deviceId: envelope.deviceId, sourceFileSha256: hash(envelope.jsonlText),
      readingsPersisted: readings.length, days,
      physicalDeliveryCountCreated: false as const, salesCreated: false as const,
    },
  };
}

/** Query only. Absence differs from an actual observation with zero visible cups. */
export async function readVisibleCupReadings(store: LocalLedgerBlobStore, scope: VisibleCupReadingsScope, timeZone: string) {
  const key = visibleCupReadingsKey(scope);
  let formatter: Intl.DateTimeFormat;
  try { formatter = dayFormatter(timeZone); }
  catch { throw new VisibleCupReadingsError("BAD_REQUEST", "Invalid visible cup readings timezone",
    { stage: "reference_validation", blockerCode: "visible_timezone_invalid" }); }
  requireCapabilities(store);
  const actual = await get(store, key);
  if (!actual) return null;
  const document = checkDocument(actual.text, scope, formatter);
  return {
    ...scope, source: "beelink_visible_cups_jsonl" as const, authority: AUTHORITY,
    records: document.records, latest: document.records.at(-1) ?? null,
    lastReadAt: new Date().toISOString(), physicalDeliveryCount: null,
  };
}
