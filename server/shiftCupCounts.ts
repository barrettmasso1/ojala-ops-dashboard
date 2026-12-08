import { createHash } from "node:crypto";
import { getBusinessDate } from "../shared/businessDate";
import { parseShiftCupCounts, type ShiftCupCounts } from "../shared/shiftCupCounts";
import { LedgerConflict, type LocalLedgerBlobStore } from "./localCupLedgerStorage";

type ShiftCupRecord = {
  storeId: number;
  businessDate: string;
  counts: ShiftCupCounts;
  savedAt: string;
  savedBy: number;
};

export class ShiftCupCountConflict extends Error {}

export function validateShiftCupDate(date: string, timeZone: string) {
  const parsed = new Date(date + "T00:00:00Z");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== date || date > getBusinessDate(new Date(), timeZone)) {
    throw new Error("invalid_shift_cup_date");
  }
}

function keyFor(storeId: number, businessDate: string) {
  return `shift-cup-counts/v1/store-${storeId}/${businessDate}.json`;
}

async function readStored(store: LocalLedgerBlobStore, storeId: number, businessDate: string) {
  const saved = await store.read(keyFor(storeId, businessDate));
  if (!saved) return null;
  const record = JSON.parse(saved.text) as ShiftCupRecord;
  if (record.storeId !== storeId || record.businessDate !== businessDate ||
    typeof record.savedAt !== "string" || !Number.isFinite(Date.parse(record.savedAt)) ||
    !Number.isSafeInteger(record.savedBy) || record.savedBy < 1) {
    throw new Error("invalid_shift_cup_record");
  }
  const revision = createHash("sha256").update(saved.text).digest("hex");
  return { record: { ...record, counts: parseShiftCupCounts(record.counts) }, etag: saved.etag, revision };
}

export async function readShiftCupCounts(store: LocalLedgerBlobStore, storeId: number, businessDate: string) {
  const saved = await readStored(store, storeId, businessDate);
  return saved ? { record: saved.record, revision: saved.revision } : null;
}

export async function saveShiftCupCounts(
  store: LocalLedgerBlobStore, storeId: number, savedBy: number,
  input: { businessDate: string; expectedRevision: string | null; counts: ShiftCupCounts },
) {
  const counts = parseShiftCupCounts(input.counts);
  // An absent object can return 403 on GET. A first save uses If-None-Match: *.
  const current = input.expectedRevision === null ? null : await readStored(store, storeId, input.businessDate);
  if (current && JSON.stringify(current.record.counts) === JSON.stringify(counts)) {
    return { record: current.record, revision: current.revision };
  }
  if ((current?.revision ?? null) !== input.expectedRevision) throw new ShiftCupCountConflict();
  const record = { storeId, businessDate: input.businessDate, counts, savedAt: new Date().toISOString(), savedBy };
  const body = JSON.stringify(record);
  try {
    await store.compareAndPut(keyFor(storeId, input.businessDate), body, current?.etag ?? null);
  } catch (error) {
    if (!(error instanceof LedgerConflict)) throw error;
    const existing = await readShiftCupCounts(store, storeId, input.businessDate);
    if (existing && JSON.stringify(existing.record.counts) === JSON.stringify(counts)) return existing;
    throw new ShiftCupCountConflict();
  }
  const readback = await readShiftCupCounts(store, storeId, input.businessDate);
  const expected = createHash("sha256").update(body).digest("hex");
  if (!readback || readback.revision !== expected) throw new ShiftCupCountConflict();
  return readback;
}
