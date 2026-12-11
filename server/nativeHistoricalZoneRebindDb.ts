import { and, eq } from "drizzle-orm";
import { frigateCameraZones, frigateHandoffVisualEvents } from "../drizzle/schema";
import { getDb } from "./db";
import { PlatformLocalLedgerStore, readLocalEvidenceObservation, requireLocalLedgerObjectFenceCapabilities } from "./localCupLedgerStorage";
import { hashText } from "./localCupLedger";
import { assertNativeLedgerFenceStillOwned, runWithNativeLedgerObjectFence } from "./localCupLedgerObjectFence";
import { nativeEvidenceReceipt } from "./nativeLocalEvidence";
import { NATIVE_HISTORICAL_REBIND_PROTOCOL, nativeRebindPreservedStateFingerprint, nativeRebindRowFingerprint, readNativeHistoricalZoneAudit } from "./nativeHistoricalZoneAudit";
import {
  appendNativeHistoricalZoneAudit, isExactNativeRebindReplay, nativeRebindObservationId, planNativeHistoricalZoneRebind,
  requireNativeRebindAdministrator, type NativeHistoricalRebindCommitInput,
} from "./nativeHistoricalZoneRebind";

type Actor = { id: number; storeId: number; role: string };
function activeZoneWhere(storeId: number) {
  return and(eq(frigateCameraZones.storeId, storeId), eq(frigateCameraZones.cameraName, "handoff"),
    eq(frigateCameraZones.zoneName, "handoff_zone"), eq(frigateCameraZones.isActive, 1));
}
function eventWhere(eventId: number, storeId: number) {
  return and(eq(frigateHandoffVisualEvents.id, eventId), eq(frigateHandoffVisualEvents.storeId, storeId));
}
function blockerCode(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  // Only stable server-owned blocker codes are returned; never raw ledger JSON,
  // URLs, database errors or metadata from another tenant.
  if (/^native_(rebind|evidence)_[a-z_]+$/.test(message)) return message;
  if (message.startsWith("Invalid zone normalization proof:")) return "native_rebind_original_normalization_invalid";
  return "native_rebind_proof_unavailable";
}
export async function previewNativeHistoricalPhotoZoneRebind(actor: Actor, input: { deviceId: string; eventIds: number[] }, timeZone: string) {
  requireNativeRebindAdministrator(actor);
  const ledgerStore=new PlatformLocalLedgerStore();
  try { requireLocalLedgerObjectFenceCapabilities(ledgerStore); }
  catch { return {protocol:NATIVE_HISTORICAL_REBIND_PROTOCOL,storeId:actor.storeId,
    items:input.eventIds.map(eventId=>({eventId,status:"blocked" as const,
      blockerCode:"native_rebind_object_fence_capability_unavailable",commitInput:null,target:undefined}))}; }
  const db = await getDb(); if (!db) throw Error("native_rebind_database_unavailable");
  const [zone] = await db.select().from(frigateCameraZones).where(activeZoneWhere(actor.storeId)).limit(1);
  const items = [];
  for (const eventId of input.eventIds) {
    try {
      const [row] = await db.select().from(frigateHandoffVisualEvents).where(eventWhere(eventId, actor.storeId)).limit(1);
      if (!row) throw Error("native_rebind_row_unavailable");
      if (!zone) throw Error("native_rebind_active_zone_required");
      const observationId = nativeRebindObservationId(row);
      const observation = await readLocalEvidenceObservation(ledgerStore, actor.storeId, input.deviceId,
        row.businessDate, observationId, timeZone);
      const plan = planNativeHistoricalZoneRebind({ row, zone, observation, deviceId: input.deviceId, timeZone, now: new Date() });
      items.push({ eventId, status: plan.status, originalSnapshot: {
        zoneId: plan.originalSnapshot.zoneId, geometryVersion: plan.originalSnapshot.geometryVersion,
        normalizedSha256: plan.originalSnapshot.normalizedSha256,
      }, target: plan.target, commitInput: plan.status === "eligible" ? plan.commitInput : null,
      receipt: plan.receipt, audit: plan.audit });
    } catch (error) { items.push({ eventId, status: "blocked" as const, blockerCode: blockerCode(error) }); }
  }
  return { protocol: NATIVE_HISTORICAL_REBIND_PROTOCOL, storeId: actor.storeId, items };
}

export async function commitNativeHistoricalPhotoZoneRebind(actor: Actor, input: NativeHistoricalRebindCommitInput, timeZone: string) {
  requireNativeRebindAdministrator(actor);
  const store=new PlatformLocalLedgerStore();
  requireLocalLedgerObjectFenceCapabilities(store); // Fail closed BEFORE DB/object access.
  const db = await getDb(); if (!db) throw Error("native_rebind_database_unavailable");
  // A fresh UUID CAS changes the SAME ledger object before eligibility is read.
  // All native ledger saves reject held metadata; old in-flight If-Match PUTs
  // cannot apply over fenced bytes. No lease, stealing or automatic crash release.
  return runWithNativeLedgerObjectFence(store,{storeId:actor.storeId,deviceId:input.deviceId,
    businessDate:input.businessDate,observationId:input.observationId,eventId:input.eventId,timeZone,
    operationSha256:hashText(JSON.stringify([actor.storeId,actor.id,input.eventId,input.deviceId,input.businessDate,
      input.observationId,input.expectedRowFingerprint,input.expectedActiveZoneFingerprint,input.expectedActiveZoneVersion]))},async handle=>{
  const observation=handle.observation;
  const result=await db.transaction(async tx => {
    // Lock configured target FIRST, then original row. Existing zone-save and
    // native finalize UPDATEs serialize on these same InnoDB records. Exact
    // full-row fingerprint compare occurs while holding FOR UPDATE locks.
    const [zone] = await tx.select().from(frigateCameraZones).where(activeZoneWhere(actor.storeId)).limit(1).for("update");
    if (!zone) throw Error("native_rebind_active_zone_required");
    const [row] = await tx.select().from(frigateHandoffVisualEvents).where(eventWhere(input.eventId, actor.storeId)).limit(1).for("update");
    if (!row) throw Error("native_rebind_row_unavailable");
    await assertNativeLedgerFenceStillOwned(handle);
    if (row.businessDate !== input.businessDate || nativeRebindObservationId(row) !== input.observationId) throw Error("native_rebind_identity_mismatch");
    const now = new Date();
    const plan = planNativeHistoricalZoneRebind({ row, zone, observation, deviceId: input.deviceId, timeZone, now });
    if (plan.target.fingerprint !== input.expectedActiveZoneFingerprint || plan.target.geometryVersion !== input.expectedActiveZoneVersion) throw Error("native_rebind_stale_active_zone");
    if (plan.rowFingerprint !== input.expectedRowFingerprint && !isExactNativeRebindReplay(plan, row, input)) throw Error("native_rebind_stale_row");
    if (plan.status === "already_repaired") return {
      protocol: NATIVE_HISTORICAL_REBIND_PROTOCOL, disposition: "already_repaired" as const, eventId: row.id,
      rowFingerprint: plan.rowFingerprint, target: plan.target, receipt: plan.receipt, audit: plan.audit,
    };
    const audit = appendNativeHistoricalZoneAudit(plan, row, actor.id, now,handle.auditBinding);
    const analysisEvidenceJson = JSON.stringify({ historicalZoneRebindAudit: audit });
    if (Buffer.byteLength(analysisEvidenceJson, "utf8") > 60000) throw Error("native_rebind_audit_capacity");
    const [changed] = await tx.update(frigateHandoffVisualEvents).set({
      zoneId: zone.id, zoneGeometryVersion: zone.geometryVersion, zoneGeometryJson: zone.polygonJson,
      analysisEvidenceJson,
      // Explicitly preserve this bookkeeping timestamp too: only snapshot and
      // dedicated analysis audit envelope change, not original row timestamps.
      updatedAt: row.updatedAt,
    }).where(eventWhere(row.id, actor.storeId));
    if (changed.affectedRows !== 1) throw Error("native_rebind_write_conflict");
    const [saved] = await tx.select().from(frigateHandoffVisualEvents).where(eventWhere(row.id, actor.storeId)).limit(1);
    if (!saved || nativeRebindPreservedStateFingerprint(saved) !== nativeRebindPreservedStateFingerprint(row)
        || saved.updatedAt.getTime() !== row.updatedAt.getTime() || saved.zoneId !== zone.id
        || saved.zoneGeometryVersion !== zone.geometryVersion || saved.zoneGeometryJson !== zone.polygonJson
        || saved.analysisEvidenceJson !== analysisEvidenceJson) throw Error("native_rebind_readback_mismatch");
    const savedAudit = readNativeHistoricalZoneAudit(saved);
    const receipt = nativeEvidenceReceipt(saved, plan.observation, actor.storeId);
    if (!receipt) throw Error("native_rebind_readback_receipt_required");
    return { protocol: NATIVE_HISTORICAL_REBIND_PROTOCOL, disposition: "rebound" as const,
      eventId: saved.id, rowFingerprint: nativeRebindRowFingerprint(saved), target: plan.target, receipt, audit: savedAudit };
  });
  // The callback read is not a COMMIT ACK. Hold the object through the resolved
  // transaction promise AND this post-commit readback. Any uncertainty keeps hold.
  const [committed]=await db.select().from(frigateHandoffVisualEvents).where(eventWhere(input.eventId,actor.storeId)).limit(1);
  if(!committed||nativeRebindRowFingerprint(committed)!==result.rowFingerprint)
    throw Error("native_rebind_post_commit_readback_mismatch");
  const receipt=nativeEvidenceReceipt(committed,observation,actor.storeId);
  if(!receipt||JSON.stringify(receipt)!==JSON.stringify(result.receipt))throw Error("native_rebind_post_commit_receipt_mismatch");
  return result;
  });
}
