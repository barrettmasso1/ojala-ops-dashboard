import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { getBusinessDate } from "../shared/businessDate";
import {
  LedgerConflict,
  LedgerStorageError,
  type BlobRead,
  type LocalLedgerBlobStore,
} from "./localCupLedgerStorage";
import { localLedgerFailureDiagnostic } from "./localLedgerRouteErrors";

export const BEELINK_PICKUP_PROTOCOL = "ojala_beelink_pickup_readings_v1";
const timestamp = z.iso.datetime({ offset: true }).max(64);
const eventSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  at: timestamp,
  size: z.enum(["chico", "mediano", "pint", "litro", "unknown"]),
}).strict();
export const beelinkPickupScopeInput = z.object({
  deviceId: z.string().uuid().regex(/^[a-f0-9-]{36}$/),
  businessDate: z.iso.date(),
}).strict();
const reportSchema = beelinkPickupScopeInput.extend({
  observedAt: timestamp,
  events: z.array(eventSchema).max(5000),
}).strict();
export const beelinkPickupWriteInput = reportSchema.extend({
  apiKey: z.string().min(1).max(2048),
}).strict();

const storedSchema = reportSchema.extend({
  protocol: z.literal(BEELINK_PICKUP_PROTOCOL),
  storeId: z.number().int().positive(),
}).strict();
type Scope = z.infer<typeof beelinkPickupScopeInput>;
type Report = z.infer<typeof reportSchema>;
type Stored = z.infer<typeof storedSchema>;
type Tenant = { id: number; timezone: string };
type Pickup = z.infer<typeof eventSchema>;

function key(scope: Scope, tenant: Tenant) {
  return "private/beelink-pickup-readings/v1/store-" + tenant.id + "/" +
    scope.deviceId + "/" + scope.businessDate + ".json";
}

function validReport(report: Report, tenant: Tenant, now = Date.now()) {
  const limit = Date.parse(report.observedAt);
  return limit <= now + 120_000 &&
    getBusinessDate(new Date(limit), tenant.timezone) === report.businessDate &&
    new Set(report.events.map(item => item.id)).size === report.events.length &&
    report.events.every(item => {
      const at = Date.parse(item.at);
      return at <= limit && getBusinessDate(new Date(at), tenant.timezone) === report.businessDate;
    });
}

function checked(value: BlobRead | null, scope: Scope, tenant: Tenant) {
  if (!value) return null;
  const stored = storedSchema.parse(JSON.parse(value.text));
  if (!/^"[^"]+"$/.test(value.etag) || stored.storeId !== tenant.id ||
      stored.deviceId !== scope.deviceId || stored.businessDate !== scope.businessDate ||
      !validReport(stored, tenant)) {
    throw new Error("beelink_pickup_storage_unconfirmed");
  }
  return stored;
}

function matches(events: Pickup[], known: Map<string, Pickup>) {
  return events.every(item => {
    const existing = known.get(item.id);
    if (!existing) return false;
    if (existing.at !== item.at || existing.size !== item.size) {
      throw new TRPCError({ code: "CONFLICT", message: "Pickup identity has different evidence" });
    }
    return true;
  });
}

function receipt(document: Stored) {
  return { ...document, total: document.events.length, authority: "provisional_local_pickups" as const };
}

/** API errors contain only fixed text and allowlisted metadata, never storage bodies. */
export function beelinkPickupRouteError(error: unknown, operation: "submit" | "receipt") {
  if (error instanceof TRPCError && (error.code === "BAD_REQUEST" || error.code === "CONFLICT")) {
    return new TRPCError({ code: error.code, message: error.code === "BAD_REQUEST"
      ? "Invalid pickup observation" : "Pickup identity or version conflict; reconcile the exact receipt" });
  }
  const diagnostic = localLedgerFailureDiagnostic(error);
  const message = operation === "submit"
    ? "Pickup storage unavailable; no receipt confirmed"
    : "Pickup receipt unavailable; no receipt confirmed";
  return new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: message +
    " [stage=" + diagnostic.stage + "; blocker=" + diagnostic.blockerCode +
    (diagnostic.upstreamStatus === undefined ? "" : "; upstream_status=" + diagnostic.upstreamStatus) + "]" });
}

export async function readBeelinkPickups(store: LocalLedgerBlobStore, scope: Scope, tenant: Tenant) {
  const document = checked(await store.read(key(scope, tenant)), scope, tenant);
  return document ? receipt(document) : null;
}

function retryableRead(error: unknown) {
  if (error instanceof LedgerStorageError) {
    return error.stage === "object_get" && (error.status === undefined ||
      error.status === 408 || error.status === 429 || error.status >= 500);
  }
  const diagnostic = localLedgerFailureDiagnostic(error);
  return diagnostic.stage === "unknown";
}

/** A PUT, even with a lost reply, is followed only by bounded independent GETs.
 * Validation/missing evidence/403 never permits another PUT or a fabricated ACK. */
async function confirmPickupWrite(store: LocalLedgerBlobStore, location: string, candidate: Stored, tenant: Tenant) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let actual: BlobRead | null;
    try {
      actual = await store.read(location);
    } catch (error) {
      if (attempt === 2 || !retryableRead(error)) throw error;
      continue;
    }
    const confirmed = checked(actual, candidate, tenant);
    if (!confirmed || Date.parse(confirmed.observedAt) < Date.parse(candidate.observedAt) ||
        !matches(candidate.events, new Map(confirmed.events.map(item => [item.id, item])))) {
      throw new Error("beelink_pickup_readback_unconfirmed");
    }
    return receipt(confirmed);
  }
  throw new Error("beelink_pickup_readback_unconfirmed");
}

export async function saveBeelinkPickups(store: LocalLedgerBlobStore, report: Report, tenant: Tenant) {
  if (!validReport(report, tenant)) {
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid pickup observation" });
  }
  const location = key(report, tenant);
  for (let attempt = 0; attempt < 3; attempt++) {
    let before: BlobRead | null;
    try {
      before = await store.read(location);
    } catch (error) {
      // Unreadable is NOT absent. If-None-Match at origin is the only safe first creation.
      if (attempt !== 0 || !(error instanceof LedgerStorageError) ||
          error.stage !== "object_get" || error.status !== 403) throw error;
      before = null;
    }
    const current = checked(before, report, tenant);
    const known = new Map(current?.events.map(item => [item.id, item]));
    const observationTime = Date.parse(report.observedAt);
    if (current && Date.parse(current.observedAt) >= observationTime && matches(report.events, known)) {
      return receipt(current);
    }
    for (const item of report.events) {
      matches([item], known);
      known.set(item.id, item);
    }
    const document: Stored = {
      ...report,
      protocol: BEELINK_PICKUP_PROTOCOL,
      storeId: tenant.id,
      observedAt: current && Date.parse(current.observedAt) > observationTime ? current.observedAt : report.observedAt,
      events: Array.from(known.values()).sort((left, right) => Date.parse(left.at) - Date.parse(right.at) || left.id.localeCompare(right.id)),
    };
    storedSchema.parse(document);
    try {
      await store.compareAndPut(location, JSON.stringify(document), before?.etag ?? null);
    } catch (error) {
      // Only a definite CAS rejection permits a new candidate/write attempt.
      if (error instanceof LedgerConflict) {
        if (attempt === 2) throw new TRPCError({ code: "CONFLICT", message: "Concurrent pickup update" });
        continue;
      }
      // An uncertain PUT must be reconciled without a second PUT.
      return confirmPickupWrite(store, location, document, tenant);
    }
    return confirmPickupWrite(store, location, document, tenant);
  }
  throw new TRPCError({ code: "CONFLICT", message: "Concurrent pickup update" });
}
