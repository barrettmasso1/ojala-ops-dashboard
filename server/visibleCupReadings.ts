import { createHash } from "node:crypto";
import { z } from "zod";
import { LedgerConflict, type BlobRead, type LocalLedgerBlobStore } from "./localCupLedgerStorage";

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
  constructor(public readonly code: "BAD_REQUEST" | "CONFLICT" | "INTERNAL_SERVER_ERROR", message: string) {
    super(message);
    this.name = "VisibleCupReadingsError";
  }
}
const fail = (message: string): never => { throw new VisibleCupReadingsError("INTERNAL_SERVER_ERROR", message); };
const conflict = (): never => { throw new VisibleCupReadingsError("CONFLICT", "Visible cup reading identity conflicts with existing fields"); };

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
  if (!result.success) throw new VisibleCupReadingsError("BAD_REQUEST", "Invalid visible cup readings scope");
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
    fail("Visible cup readings require direct-origin conditional writes and stable object identity");
  }
}
async function get(store: LocalLedgerBlobStore, key: string): Promise<BlobRead | null> {
  let value: BlobRead | null;
  try { value = await store.read(key); }
  catch { return fail("Visible cup readings GET unavailable"); }
  // The adapter may return null ONLY on a real 404, never a forbidden GET.
  if (value === null) return null;
  if (!value || typeof value.text !== "string" || typeof value.etag !== "string"
    || !/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(value.etag)) {
    return fail("Visible cup readings strong GET identity unavailable");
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
  catch { return fail("Stored visible cup readings document is invalid"); }
  if (document.storeId !== scope.storeId || document.deviceId !== scope.deviceId || document.businessDate !== scope.businessDate) {
    throw new VisibleCupReadingsError("CONFLICT", "Stored visible cup readings scope conflicts");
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
  } catch { return fail("Stored visible cup reading integrity is invalid"); }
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
    throw new VisibleCupReadingsError("BAD_REQUEST", "Invalid visible cup readings file or tenant scope");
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
    try { before = await get(store, key); }
    catch (readError) {
      if (!(readError instanceof VisibleCupReadingsError) || readError.message !== "Visible cup readings GET unavailable") throw readError;
      // An unreadable GET is NOT absence. Origin If-None-Match proves whether a
      // first creation is possible without changing any existing object.
      const firstText = JSON.stringify(merge(empty, grouped.get(businessDate)!));
      try { await store.compareAndPut(key, firstText, null); }
      catch (writeError) {
        if (writeError instanceof LedgerConflict) throw readError;
        return fail("Visible cup readings first conditional creation unconfirmed");
      }
      before = await get(store, key);
      if (!before || before.text !== firstText) return fail("Visible cup readings first exact GET readback mismatch");
    }
    const document = before ? checkDocument(before.text, scope, formatter) : empty;
    merge(document, grouped.get(businessDate)!);
    pending.push({ scope, key, before, document, empty, input: grouped.get(businessDate)! });
  }
  const days: Array<{ businessDate: string; readings: number; totalStoredReadings: number }> = [];
  for (const day of pending) {
    let { before, document } = day;
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const next = merge(document, day.input);
      const changed = !before || next.records.length !== document.records.length;
      const candidateText = changed ? JSON.stringify(next) : before!.text;
      if (changed) {
        try { await store.compareAndPut(day.key, candidateText, before?.etag ?? null); }
        catch (error) {
          if (!(error instanceof LedgerConflict)) return fail("Visible cup readings conditional write unconfirmed");
          if (attempt === MAX_CAS_ATTEMPTS - 1) {
            throw new VisibleCupReadingsError("CONFLICT", "Visible cup readings concurrent update limit reached");
          }
          before = await get(store, day.key);
          document = before ? checkDocument(before.text, day.scope, formatter) : day.empty;
          continue;
        }
      }
      const actual = await get(store, day.key);
      if (!actual || actual.text !== candidateText || (!changed && actual.etag !== before!.etag)) {
        return fail("Visible cup readings exact GET readback mismatch; no receipt confirmed");
      }
      const confirmed = checkDocument(actual.text, day.scope, formatter);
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
  catch { throw new VisibleCupReadingsError("BAD_REQUEST", "Invalid visible cup readings timezone"); }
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
