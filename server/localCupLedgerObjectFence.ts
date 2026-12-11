import { randomUUID } from "node:crypto";
import {
  inspectStoredLedger, ledgerStorageKey, localLedgerFenceSchema,
  type LocalLedgerFence, type LocalLedgerVersionBinding, type LocalObservation,
} from "./localCupLedger";
import {
  LedgerConflict, requireLocalLedgerObjectFenceCapabilities, type LocalLedgerBlobStore,
} from "./localCupLedgerStorage";

export type NativeLedgerFenceScope = {
  storeId:number;deviceId:string;businessDate:string;observationId:string;eventId?:number;
  purpose?:"native_historical_zone_rebind"|"native_evidence_submit"|"native_evidence_finalize";
  operationSha256:string;timeZone:string;
};
export class NativeLedgerFenceHoldError extends Error {
  constructor(readonly blockerCode:string,readonly fenceToken:string) {
    super(blockerCode);this.name="NativeLedgerFenceHoldError";
  }
}
export type NativeLedgerFenceHandle = Awaited<ReturnType<typeof acquireNativeLedgerObjectFence>>;

/** No retry/lease/reentrancy. An uncertain dispatched PUT may arrive later: no
 * SQL is allowed without both successful PUT ACK and exact own-token readback.
 * An existing hold (including this operation after crash) is never stolen. */
export async function acquireNativeLedgerObjectFence(
  store:LocalLedgerBlobStore,scope:NativeLedgerFenceScope,
  validateBeforeAcquisition?:(observation:LocalObservation)=>void,
) {
  requireLocalLedgerObjectFenceCapabilities(store);
  const key=ledgerStorageKey(scope.storeId,scope.deviceId,scope.businessDate);
  const before=await store.read(key);
  if(!before)throw Error("native_rebind_ledger_required");
  const checked=inspectStoredLedger(JSON.parse(before.text),scope.storeId,scope.deviceId,scope.businessDate,scope.timeZone);
  if(checked.stored.serverFence?.state==="held")throw new NativeLedgerFenceHoldError("native_rebind_ledger_fenced",checked.stored.serverFence.token);
  if(checked.stored.serverFence?.state==="cancelled")throw new NativeLedgerFenceHoldError("native_rebind_ledger_cancelled",checked.stored.serverFence.token);
  const index=checked.parsed.observations.findIndex(o=>o.observationId===scope.observationId);
  const record=checked.parsed.document.records[index];
  if(!record)throw Error("native_rebind_observation_required");
  // Validate the observation from the same read whose ETag conditions the PUT.
  // A stale read cannot acquire a fence over a newer ledger version.
  validateBeforeAcquisition?.(checked.parsed.observations[index]);
  const version:LocalLedgerVersionBinding={observedEtag:before.etag,sequence:checked.stored.sequence,
    documentSha256:checked.stored.documentSha256,observationId:scope.observationId,
    recordRevision:record.revision,payloadSha256:record.payloadSha256};
  const fence=localLedgerFenceSchema.parse({protocol:"ojala_local_ledger_object_fence_v1",state:"held",
    token:randomUUID(),purpose:scope.purpose??"native_historical_zone_rebind",eventId:scope.eventId,
    operationSha256:scope.operationSha256,acquiredAt:new Date().toISOString(),version});
  const text=JSON.stringify({...checked.stored,serverFence:fence});
  try { await store.compareAndPut(key,text,before.etag); }
  catch(error) {
    if(error instanceof LedgerConflict)throw Error("native_rebind_fence_acquire_conflict");
    // No readback can turn a missing PUT ACK into permission to execute SQL.
    throw new NativeLedgerFenceHoldError("native_rebind_fence_acquire_uncertain",fence.token);
  }
  let actual;
  try { actual=await store.read(key); }
  catch { throw new NativeLedgerFenceHoldError("native_rebind_fence_readback_uncertain",fence.token); }
  if(!actual||actual.text!==text||actual.etag===before.etag||!/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(actual.etag))
    throw new NativeLedgerFenceHoldError("native_rebind_fence_readback_mismatch",fence.token);
  let held;
  try { held=inspectStoredLedger(JSON.parse(actual.text),scope.storeId,scope.deviceId,scope.businessDate,scope.timeZone); }
  catch { throw new NativeLedgerFenceHoldError("native_rebind_fence_readback_mismatch",fence.token); }
  if(held.stored.serverFence?.state!=="held"||held.stored.serverFence.token!==fence.token)
    throw new NativeLedgerFenceHoldError("native_rebind_fence_readback_mismatch",fence.token);
  return {store,scope,key,text,etag:actual.etag,fence,observation:held.parsed.observations[index],
    auditBinding:{...version,fenceToken:fence.token,fencedEtag:actual.etag,operationSha256:scope.operationSha256}};
}

/** Mandatory AFTER acquiring the SQL row locks, BEFORE any native SQL UPDATE.
 * Administrative cancellation locks the same row, so a pre-acquired handle
 * cannot authorize a delayed finalizer after cancellation wins that lock. */
export async function assertNativeLedgerFenceStillOwned(handle:NativeLedgerFenceHandle) {
  const actual=await handle.store.read(handle.key);
  if(!actual||actual.text!==handle.text||actual.etag!==handle.etag)
    throw Error("native_rebind_fence_not_owned");
  const checked=inspectStoredLedger(JSON.parse(actual.text),handle.scope.storeId,
    handle.scope.deviceId,handle.scope.businessDate,handle.scope.timeZone);
  if(checked.stored.serverFence?.state!=="held"||checked.stored.serverFence.token!==handle.fence.token)
    throw Error("native_rebind_fence_not_owned");
  // A CDN may return the old exact held bytes after administrative cancellation.
  // Only a no-op conditional PUT ACK at origin, while holding the SAME SQL row
  // lock as cancellation, proves that the handle still owns the origin object.
  // No new token, lease, bytes or retry. Unknown ACK never authorizes SQL.
  await handle.store.compareAndPut(handle.key,handle.text,handle.etag);
  const saved=await handle.store.read(handle.key);
  if(!saved||saved.text!==handle.text||saved.etag!==handle.etag)
    throw Error("native_rebind_fence_not_owned");
}

/** Internal only, after transaction promise COMMIT success AND SQL readback.
 * Retain a unique released marker forever (writers preserve it): restoring the
 * original envelope would create an ETag ABA and admit a late pre-fence PUT. */
export async function releaseNativeLedgerObjectFence(handle:NativeLedgerFenceHandle,committedRowFingerprint:string) {
  const {store,scope,key,fence}=handle;
  const actual=await store.read(key);
  if(!actual||actual.etag!==handle.etag||actual.text!==handle.text)throw Error("native_rebind_fence_release_not_owner");
  const checked=inspectStoredLedger(JSON.parse(actual.text),scope.storeId,scope.deviceId,scope.businessDate,scope.timeZone);
  if(checked.stored.serverFence?.state!=="held"||checked.stored.serverFence.token!==fence.token)
    throw Error("native_rebind_fence_release_not_owner");
  const released:LocalLedgerFence=localLedgerFenceSchema.parse({...fence,state:"released",releasedAt:new Date().toISOString(),
    sqlOutcome:"committed_readback_confirmed",committedRowFingerprint});
  const text=JSON.stringify({...checked.stored,serverFence:released});
  // Only one dispatch. If this times out its late conditional PUT cannot clear
  // a newer fence; no retry may read/use a different owner's ETag.
  await store.compareAndPut(key,text,handle.etag);
  const saved=await store.read(key);
  if(!saved||saved.text!==text||saved.etag===handle.etag||!/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(saved.etag))throw Error("native_rebind_fence_release_readback_uncertain");
  return {state:"released" as const,fenceToken:fence.token,etag:saved.etag};
}

/** Any SQL rejection is conservatively unknown (driver may lose COMMIT ACK).
 * Never release in finally/catch. SQL is never repeated within this operation. */
export async function runWithNativeLedgerObjectFence<T extends {rowFingerprint:string}>(
  store:LocalLedgerBlobStore,scope:NativeLedgerFenceScope,executeAndConfirmSql:(handle:NativeLedgerFenceHandle)=>Promise<T>,
  validateBeforeAcquisition?:(observation:LocalObservation)=>void,
) {
  const handle=await acquireNativeLedgerObjectFence(store,scope,validateBeforeAcquisition);
  let result:T;
  try { result=await executeAndConfirmSql(handle); }
  catch { throw new NativeLedgerFenceHoldError("native_rebind_sql_outcome_unconfirmed_fenced",handle.fence.token); }
  try {
    const objectFence=await releaseNativeLedgerObjectFence(handle,result.rowFingerprint);
    return {...result,sqlOutcome:"committed_readback_confirmed" as const,objectFence};
  } catch {
    // COMMIT was confirmed. Report it even if release ACK/readback was lost;
    // operator reconciliation is needed, not another SQL or automatic release.
    return {...result,sqlOutcome:"committed_readback_confirmed" as const,
      objectFence:{state:"committed_but_fenced" as const,fenceToken:handle.fence.token,
        blockerCode:"native_rebind_fence_release_deferred",releaseOutcome:"unconfirmed" as const}};
  }
}
