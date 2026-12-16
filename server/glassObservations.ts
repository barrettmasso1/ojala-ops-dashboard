import { z } from "zod";
import { getBusinessDate } from "../shared/businessDate";
import { hashText } from "./localCupLedger";
import { LedgerConflict, type LocalLedgerBlobStore } from "./localCupLedgerStorage";
import { localLedgerFailureDiagnostic, type LocalLedgerFailureDiagnostic } from "./localLedgerRouteErrors";
import calibration from "./glassCalibration.json";

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const pixel = z.number().int().nonnegative();
const timestamp = z.string().datetime();
export const glassRecordSchema = z.object({
  eventId: sha, deviceId: z.string().uuid(), cameraName: z.literal("handoff"),
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), size: z.enum(["chico", "mediano"]),
  modelSha256: sha, firstAt: timestamp, observedAt: timestamp,
  firstImageSha256: sha, secondImageSha256: sha,
  targetBox: z.tuple([pixel, pixel, pixel.positive(), pixel.positive()]),
  minScoreMilli: z.number().int().min(680).max(1000),
}).strict();
type GlassRecord = z.infer<typeof glassRecordSchema>;
const fileSchema = z.object({
  version: z.literal(1), storeId: z.number().int().positive(), deviceId: z.string().uuid(),
  businessDate: z.string(), records: z.array(glassRecordSchema).max(4000),
}).strict();

function verify(record: GlassRecord, storeId: number, timezone: string) {
  const { targetBox: [x, y, w, h] } = record;
  const first = Date.parse(record.firstAt), last = Date.parse(record.observedAt);
  if (calibration.storeId !== storeId || record.deviceId !== calibration.deviceId ||
      record.modelSha256 !== calibration.modelSha256 || x + w > 2304 || y + h > 1296 ||
      record.firstImageSha256 === record.secondImageSha256 || last-first < 1000 || last-first > 15000 ||
      last > Date.now()+120000 || [first,last].some(at => getBusinessDate(new Date(at),timezone) !== record.businessDate) ||
      hashText(record.deviceId+"/glass/"+record.firstImageSha256+"/"+record.targetBox.join(",")) !== record.eventId)
    throw new Error("invalid_glass_observation");
  const test = calibration.trials.find(test => test.eventId === record.eventId);
  if (test && (test.size !== record.size || test.secondImageSha256 !== record.secondImageSha256))
    throw new Error("glass_trial_mismatch");
}

function glassKey(storeId: number, deviceId: string, day: string) {
  return `glass-observations/v1/store-${storeId}/${deviceId}/${day}.json`;
}

async function loadDay(store: LocalLedgerBlobStore, storeId: number, deviceId: string, day: string, tz: string) {
  const key = glassKey(storeId, deviceId, day);
  const raw = await store.read(key);
  const document = raw !== null ? fileSchema.parse(JSON.parse(raw.text)) :
    { version: 1 as const, storeId, deviceId, businessDate: day, records: [] as GlassRecord[] };
  if (document.storeId !== storeId || document.deviceId !== deviceId || document.businessDate !== day)
    throw new Error("glass_store_scope_mismatch");
  const seen = new Set<string>();
  for (const row of document.records) {
    if (row.deviceId !== deviceId || row.businessDate !== day || seen.has(row.eventId))
      throw new Error("glass_record_scope_mismatch");
    seen.add(row.eventId);
    verify(row, storeId, tz);
  }
  // Only the adapter's explicit null (object GET 404) establishes absence.
  return { key, etag: raw?.etag ?? null, document, exists: raw !== null };
}

export async function saveGlassObservation(store: LocalLedgerBlobStore, storeId: number, tz: string, input: GlassRecord) {
  const record = glassRecordSchema.parse(input);
  verify(record, storeId, tz);
  const initial = { version: 1, storeId, deviceId: record.deviceId, businessDate: record.businessDate, records: [record] };
  // An unreadable, not-yet-created storage key may return 403. Only a conditional PUT can establish its first row.
  try {
    await store.compareAndPut(glassKey(storeId, record.deviceId, record.businessDate), JSON.stringify(initial), null);
  } catch (error) {
    if (!(error instanceof LedgerConflict)) throw error;
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const { key, etag, document } = await loadDay(store, storeId, record.deviceId, record.businessDate, tz);
    const existing = document.records.find(row => row.eventId === record.eventId);
    if (existing) {
      if (JSON.stringify(existing) !== JSON.stringify(record)) throw new Error("glass_record_conflict");
      return { persisted: true, storeId, record: existing } as const;
    }
    if (document.records.length >= 4000) throw new Error("glass_day_capacity");
    try {
      await store.compareAndPut(key, JSON.stringify({ ...document, records: [...document.records, record] }), etag);
    } catch (error) {
      if (!(error instanceof LedgerConflict)) throw error;
    }
  }
  // Independently read back the write even if it completed on the last attempt.
  const { document } = await loadDay(store, storeId, record.deviceId, record.businessDate, tz);
  const saved = document.records.find(row => row.eventId === record.eventId);
  if (!saved || JSON.stringify(saved) !== JSON.stringify(record)) throw new Error("glass_readback_conflict");
  return { persisted: true, storeId, record: saved } as const;
}

function projectGlassDay(document: z.infer<typeof fileSchema>, day: string) {
  const rows = document.records.map(row => ({
    eventId: row.eventId, size: row.size, observedAt: row.observedAt,
    calibration: calibration.trials.some(test => test.eventId === row.eventId),
  })).sort((a, b) => b.observedAt.localeCompare(a.observedAt));
  return { businessDate: day, records: rows.slice(0, 50), total: rows.length };
}

/** Legacy receipt DTO and throwing semantics remain unchanged for machine callers. */
export async function glassDayView(store: LocalLedgerBlobStore, storeId: number, deviceId: string, day: string, tz: string) {
  const { document } = await loadDay(store, storeId, deviceId, day, tz);
  return projectGlassDay(document, day);
}

export type GlassDayStatus =
  | (ReturnType<typeof projectGlassDay> & { deviceId: string; availability: "available" })
  | { businessDate: string; deviceId: string; availability: "absent"; records: []; total: 0 }
  | { businessDate: string; deviceId: string; availability: "unavailable"; records: null; total: null;
      diagnostic: LocalLedgerFailureDiagnostic };

/** Optional, read-only dashboard source. The router must authorize the admin/store
 * before calling. Neither a 403 nor a signer/decoder failure proves absence.
 * Null records/total deliberately cannot be consumed as an observed zero. */
export async function readGlassDayStatus(store: LocalLedgerBlobStore, storeId: number, deviceId: string, day: string, tz: string): Promise<GlassDayStatus> {
  try {
    const { document, exists } = await loadDay(store, storeId, deviceId, day, tz);
    if (!exists) return { businessDate: day, deviceId, availability: "absent", records: [], total: 0 };
    return { ...projectGlassDay(document, day), deviceId, availability: "available" };
  } catch (error) {
    return { businessDate: day, deviceId, availability: "unavailable", records: null, total: null,
      diagnostic: localLedgerFailureDiagnostic(error) };
  }
}
