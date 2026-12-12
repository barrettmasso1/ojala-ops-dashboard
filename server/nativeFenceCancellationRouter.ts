import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { frigateHandoffVisualEvents } from "../drizzle/schema";
import { adminProcedure, router } from "./_core/trpc";
import { getDb } from "./db";
import { PlatformLocalLedgerStore, PlatformNativeFenceCancellationBackupStore } from "./localCupLedgerStorage";
import { commitNativeFenceCancellation, previewNativeFenceCancellation, nativeFenceCancellationCommitInput,
  nativeFenceCancellationPreviewInput, requireNativeFenceCancellationAdministrator, requireNativeFenceCancellationScope,
  type NativeFenceCancellationActor, type NativeFenceCancellationDeps } from "./nativeFenceCancellation";
import { nativeFenceAdditionalPreviewInput, previewAdditionalNativeFenceCancellation } from "./nativeFenceCancellation";
import { nativeFenceStatusInput, nativeFenceStatusUnavailable, readNativeFenceStatus, type NativeFenceStatusDeps } from "./nativeFenceStatus";

async function dependencies(actor: NativeFenceCancellationActor, timeZone: string | undefined): Promise<NativeFenceCancellationDeps> {
  requireNativeFenceCancellationAdministrator(actor); // Before constructing adapters or opening DB.
  if (!timeZone) throw Error("native_cancellation_timezone_required");
  const db = await getDb();
  if (!db) throw Error("native_cancellation_database_unavailable");
  const where = (eventId: number, storeId: number) => and(eq(frigateHandoffVisualEvents.id, eventId), eq(frigateHandoffVisualEvents.storeId, storeId));
  return { ledger: new PlatformLocalLedgerStore(), backup: new PlatformNativeFenceCancellationBackupStore(actor.storeId), timeZone,
    rows: {
      async read(eventId, storeId) {
        const [row] = await db.select().from(frigateHandoffVisualEvents).where(where(eventId, storeId)).limit(1);
        return row ?? null;
      },
      async withLockedRow(eventId, storeId, fn) {
        return db.transaction(async tx => {
          const [row] = await tx.select().from(frigateHandoffVisualEvents).where(where(eventId, storeId)).limit(1).for("update");
          return fn(row ?? null);
        });
      },
    } };
}
/** Separate read-only adapter: never opens a transaction or SELECT FOR UPDATE. */
async function statusDependencies(actor: NativeFenceCancellationActor, timeZone: string | undefined): Promise<NativeFenceStatusDeps> {
  requireNativeFenceCancellationAdministrator(actor);
  const db = await getDb();
  if (!db) throw Error("native_cancellation_database_unavailable");
  return { ledger: new PlatformLocalLedgerStore(), backup: new PlatformNativeFenceCancellationBackupStore(actor.storeId), timeZone: timeZone ?? "",
    rows: { async read(eventId, storeId) {
      const [row] = await db.select().from(frigateHandoffVisualEvents).where(and(
        eq(frigateHandoffVisualEvents.id, eventId), eq(frigateHandoffVisualEvents.storeId, storeId))).limit(1);
      return row ?? null;
    } } };
}
async function safeCall<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (error) {
    const message = error instanceof Error && /^native_cancellation_[a-z_]+$/.test(error.message)
      ? error.message : "native_cancellation_operation_unavailable";
    throw new TRPCError({ code: "CONFLICT", message });
  }
}
/** Single-item only. No batch, retry, AI, media mutations or SQL writes. */
export const nativeFenceCancellationRouter = router({
  status: adminProcedure.input(nativeFenceStatusInput).query(async ({ ctx, input }) => safeCall(async () => {
    const actor = { id: ctx.user.id, storeId: ctx.user.storeId, role: ctx.user.role };
    requireNativeFenceCancellationAdministrator(actor);
    let deps: NativeFenceStatusDeps;
    try { deps = await statusDependencies(actor, ctx.storeTimezone); }
    catch { return nativeFenceStatusUnavailable("row_read"); }
    return readNativeFenceStatus(actor, input, deps);
  })),
  previewAdditionalEvent: adminProcedure.input(nativeFenceAdditionalPreviewInput).query(async ({ ctx, input }) => safeCall(async () => {
    const actor = { id: ctx.user.id, storeId: ctx.user.storeId, role: ctx.user.role };
    requireNativeFenceCancellationAdministrator(actor);
    return previewAdditionalNativeFenceCancellation(actor, input, await dependencies(actor, ctx.storeTimezone));
  })),
  preview: adminProcedure.input(nativeFenceCancellationPreviewInput).query(async ({ ctx, input }) => safeCall(async () => {
    const actor = { id: ctx.user.id, storeId: ctx.user.storeId, role: ctx.user.role };
    requireNativeFenceCancellationScope(actor, input);
    return previewNativeFenceCancellation(actor, input, await dependencies(actor, ctx.storeTimezone));
  })),
  commit: adminProcedure.input(nativeFenceCancellationCommitInput).mutation(async ({ ctx, input }) => safeCall(async () => {
    const actor = { id: ctx.user.id, storeId: ctx.user.storeId, role: ctx.user.role };
    requireNativeFenceCancellationScope(actor, input);
    return commitNativeFenceCancellation(actor, input, await dependencies(actor, ctx.storeTimezone));
  })),
});
