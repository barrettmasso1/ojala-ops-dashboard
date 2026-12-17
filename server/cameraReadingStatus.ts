import { TRPCError } from "@trpc/server";
import { readBeelinkPickups } from "./beelinkPickupReadings";
import { readVisibleCupReadings, VisibleCupReadingsError } from "./visibleCupReadings";
import type { LocalLedgerBlobStore } from "./localCupLedgerStorage";
import { localLedgerFailureDiagnostic, type LocalLedgerFailureDiagnostic } from "./localLedgerRouteErrors";

type Scope = { storeId: number; deviceId: string; businessDate: string };
export type UnavailableCameraReading = Scope & {
  availability: "unavailable";
  diagnostic: LocalLedgerFailureDiagnostic;
};

/** Admin/store authorization is enforced by the router before these read-only helpers. */
function unavailable(scope: Scope, error: unknown): UnavailableCameraReading {
  if ((error instanceof TRPCError || error instanceof VisibleCupReadingsError) && error.code === "BAD_REQUEST") throw error;
  return { ...scope, availability: "unavailable", diagnostic: error instanceof VisibleCupReadingsError
    ? error.diagnostic ?? localLedgerFailureDiagnostic(error) : localLedgerFailureDiagnostic(error) };
}

export async function readBeelinkPickupStatus(store: LocalLedgerBlobStore,
  scope: { deviceId: string; businessDate: string }, tenant: { id: number; timezone: string }) {
  try { return await readBeelinkPickups(store, scope, tenant); }
  catch (error) { return unavailable({ ...scope, storeId: tenant.id }, error); }
}

export async function readVisibleCupStatus(store: LocalLedgerBlobStore, scope: Scope, timeZone: string) {
  try { return await readVisibleCupReadings(store, scope, timeZone); }
  catch (error) { return unavailable(scope, error); }
}
