import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { getBusinessDate } from "../shared/businessDate";
import {
  LedgerConflict,
  LedgerStorageError,
  type BlobRead,
  type LocalLedgerBlobStore,
} from "./localCupLedgerStorage";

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

export async function readBeelinkPickups(store: LocalLedgerBlobStore, scope: Scope, tenant: Tenant) {
  const document = checked(await store.read(key(scope, tenant)), scope, tenant);
  return document ? receipt(document) : null;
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
      // Object storage may return 403 for an absent private object. Only
      // conditional creation is safe while the existing content is unreadable.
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
    let writeError: unknown;
    try {
      await store.compareAndPut(location, JSON.stringify(document), before?.etag ?? null);
    } catch (error) {
      writeError = error;
    }
    const confirmed = checked(await store.read(location), report, tenant);
    if (confirmed && Date.parse(confirmed.observedAt) >= observationTime &&
        matches(report.events, new Map(confirmed.events.map(item => [item.id, item])))) {
      return receipt(confirmed);
    }
    if (!(writeError instanceof LedgerConflict)) {
      throw writeError ?? new Error("beelink_pickup_readback_unconfirmed");
    }
  }
  throw new TRPCError({ code: "CONFLICT", message: "Concurrent pickup update" });
}
