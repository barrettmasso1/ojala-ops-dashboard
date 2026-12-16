import counterCalibration from "./counterSizeCalibration.json";
import { ENV } from "./_core/env";
import { storageGetSignedUrl } from "./storage";
import { checkStored, compareRevision, ledgerStorageKey, localLedgerReceipt, parseLocalLedger, storedLedger, summarizeLocalLedger, MAX_LOCAL_LEDGER_BYTES, type LocalObservation, type ParsedLocalLedger } from "./localCupLedger";

export type BlobRead={text:string;etag:string};
export interface LocalLedgerBlobStore {
  /** Server adapter contract, never caller input. A cached GET is acceptable
   * ONLY after CAS ACK + readback of a never-before-used UUID/exact bytes. */
  readonly objectFenceCapabilities?: {conditionalPutAtOrigin:true;stableObjectIdentity:true};
  read(key:string):Promise<BlobRead|null>;
  compareAndPut(key:string,text:string,expectedEtag:string|null):Promise<void>;
}
export class LedgerConflict extends Error {}
export type LedgerStorageStage="object_get"|"presign_put"|"object_put";
export class LedgerStorageError extends Error {
  constructor(message:string,readonly stage:LedgerStorageStage,readonly status?:number){super(message);this.name="LedgerStorageError";}
}
export const LOCAL_LEDGER_READ_HOST="d36hbw14aib5lz.cloudfront.net";
const safeKey=(key:string)=>/^local-cup-ledger\/v1\/store-[1-9]\d*\/[a-f0-9-]{36}\/\d{4}-\d{2}-\d{2}\.json$/.test(key);
const safeObservationInboxKey=(key:string)=>/^native-evidence-inbox\/v1\/store-[1-9]\d*\/[a-f0-9-]{36}\/\d{4}-\d{2}-\d{2}\/revision-[1-9]\d*\.json$/.test(key);
const safeObservationInboxLatestKey=(key:string)=>/^private\/native-observation-inbox-latest\/v1\/store-[1-9]\d*\/[a-f0-9-]{36}\/\d{4}-\d{2}-\d{2}\.json$/.test(key);
const safeVisibleCupReadingsKey=(key:string)=>/^private\/visible-cup-readings\/v1\/store-[1-9]\d*\/[a-f0-9-]{36}\/\d{4}-\d{2}-\d{2}\.json$/.test(key);
const safeBeelinkPickupReadingsKey=(key:string)=>/^private\/beelink-pickup-readings\/v1\/store-[1-9]\d*\/[a-f0-9-]{36}\/\d{4}-\d{2}-\d{2}\.json$/.test(key);
const safeDirectionalKey=(key:string)=>/^directional-handoffs\/v1\/store-[1-9]\d*\/[a-f0-9-]{36}\/\d{4}-\d{2}-\d{2}\.json$/.test(key);
const safeCounterPickupKey=(key:string)=>/^counter-pickups\/v1\/store-[1-9]\d*\/[a-f0-9-]{36}\/\d{4}-\d{2}-\d{2}\.json$/.test(key);
const safeFenceCancellationKey=(key:string)=>/^private\/native-fence-cancellations\/v1\/store-1\/[a-f0-9-]{36}\/[a-f0-9]{64}\.json$/.test(key);
const safeComparisonSourcesKey=(key:string)=>/^comparison-sources\/v1\/store-[1-9]\d*\/\d{4}-\d{2}-\d{2}\.json$/.test(key);
const strongEtag=(value:string|null)=>Boolean(value&&/^"[\x21\x23-\x7e\x80-\xff]+"$/.test(value));
const validateUrl=(raw:string,allowLedgerReadHost:boolean)=>{
  const u=new URL(raw);
  const awsStorage=u.hostname.endsWith(".amazonaws.com");
  const projectReadStorage=allowLedgerReadHost&&u.hostname===LOCAL_LEDGER_READ_HOST;
  if(u.protocol!=="https:"||(!awsStorage&&!projectReadStorage)||u.username||u.password||(u.port&&u.port!=="443"))throw Error("untrusted_storage_url");
  return u;
};
const safeReadUrl=(raw:string)=>validateUrl(raw,true);
const safePutUrl=(raw:string)=>validateUrl(raw,false);
/** Native ledger CAS must reach S3 itself, not an arbitrary AWS proxy/service.
 * SigV4 endpoint/credential scope is checked locally before dispatch. This is
 * enforcement of the documented S3 contract, NOT an online deployment proof. */
export function nativeLedgerCasPutUrl(raw:string) {
  const u=safePutUrl(raw),host=u.hostname;
  const direct=/^(?:[a-z0-9][a-z0-9.-]*\.)?s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host);
  const credential=u.searchParams.get("X-Amz-Credential")??"",signedHeaders=(u.searchParams.get("X-Amz-SignedHeaders")??"").split(";");
  if(!direct||u.hash||u.searchParams.get("X-Amz-Algorithm")!=="AWS4-HMAC-SHA256"
    ||!/^.+\/\d{8}\/[a-z0-9-]+\/s3\/aws4_request$/.test(credential)
    ||!signedHeaders.includes("host")||!/^\d+$/.test(u.searchParams.get("X-Amz-Expires")??"")
    ||!/^\d{8}T\d{6}Z$/.test(u.searchParams.get("X-Amz-Date")??"")
    ||! /^[a-f0-9]{64}$/.test(u.searchParams.get("X-Amz-Signature")??""))
    throw Error("native_rebind_object_fence_cas_destination_unavailable");
  return u;
}
async function limitedText(response:Response,max:number) {
  if(Number(response.headers.get("content-length")||0)>max)throw Error("storage_object_too_large");
  if(!response.body)throw Error("storage_body_missing");
  const reader=response.body.getReader();const chunks:Uint8Array[]=[];let total=0;
  try{while(true){const part=await reader.read();if(part.done)break;total+=part.value.byteLength;
    if(total>max)throw Error("storage_object_too_large");chunks.push(part.value);
  }}finally{await reader.cancel().catch(()=>{});}
  return Buffer.concat(chunks).toString("utf8");
}
/** Private platform credentials stay on the application server. No browser or AI. */
export class PlatformLocalLedgerStore implements LocalLedgerBlobStore {
  readonly objectFenceCapabilities={conditionalPutAtOrigin:true,stableObjectIdentity:true} as const;
  protected acceptsKey(key:string) { return safeKey(key); }
  async read(key:string) {
    if(!this.acceptsKey(key))throw Error("invalid_ledger_storage_key");
    const signed=await storageGetSignedUrl(key);
    const r=await fetch(safeReadUrl(signed),{method:"GET",headers:{"Accept-Encoding":"identity","Cache-Control":"no-cache, no-store, max-age=0"},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
    if(r.status===404)return null;
    if(!r.ok)throw new LedgerStorageError(`ledger_storage_read_failed_${r.status}`,"object_get",r.status);
    const etag=r.headers.get("etag");if(!etag)throw new LedgerStorageError("ledger_storage_etag_missing","object_get",r.status);
    if(!strongEtag(etag))throw new LedgerStorageError("ledger_storage_etag_not_strong","object_get",r.status);
    if(r.headers.get("content-encoding"))throw new LedgerStorageError("ledger_storage_content_encoding_present","object_get",r.status);
    return {text:await limitedText(r,MAX_LOCAL_LEDGER_BYTES*3),etag};
  }
  async compareAndPut(key:string,text:string,expectedEtag:string|null) {
    if(!this.acceptsKey(key)||Buffer.byteLength(text)>MAX_LOCAL_LEDGER_BYTES*3)throw Error("invalid_ledger_storage_write");
    if(expectedEtag!==null&&!strongEtag(expectedEtag))throw Error("invalid_ledger_storage_etag");
    if(!ENV.forgeApiUrl||!ENV.forgeApiKey)throw Error("ledger_storage_not_configured");
    const presign=new URL("v1/storage/presign/put",ENV.forgeApiUrl.replace(/\/+$/,"")+"/");presign.searchParams.set("path",key);
    const p=await fetch(presign,{headers:{Authorization:`Bearer ${ENV.forgeApiKey}`},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
    if(!p.ok)throw new LedgerStorageError(`ledger_storage_presign_failed_${p.status}`,"presign_put",p.status);
    const data=await p.json() as {url?:string};if(!data.url)throw Error("ledger_storage_presign_missing");
    const conditional:Record<string,string>={"Content-Type":"application/json"};
    conditional[expectedEtag?"If-Match":"If-None-Match"]=expectedEtag??"*";
    const native=safeKey(key)||safeObservationInboxKey(key)||safeObservationInboxLatestKey(key)||safeVisibleCupReadingsKey(key)||safeBeelinkPickupReadingsKey(key)||safeFenceCancellationKey(key);
    const r=await fetch(native?nativeLedgerCasPutUrl(data.url):safePutUrl(data.url),{method:"PUT",headers:conditional,
      body:text,redirect:"error",signal:AbortSignal.timeout(20000)});
    if(r.status===412||r.status===409)throw new LedgerConflict("concurrent_ledger_update");
    if(!r.ok)throw new LedgerStorageError(`ledger_storage_write_failed_${r.status}`,"object_put",r.status);
    if(native&&(r.status!==200||!strongEtag(r.headers.get("etag"))))throw Error("native_rebind_object_fence_cas_ack_unconfirmed");
  }
}

/** Separate private reception store. Callers may only create immutable revisions. */
export class PlatformNativeEvidenceInboxStore extends PlatformLocalLedgerStore {
  constructor(private readonly tenantStoreId:number) {
    super();
    if(!Number.isSafeInteger(tenantStoreId)||tenantStoreId<1)throw Error("invalid_inbox_tenant");
  }
  protected acceptsKey(key:string) {
    return safeObservationInboxKey(key)&&key.startsWith(`native-evidence-inbox/v1/store-${this.tenantStoreId}/`);
  }
  async compareAndPut(key:string,text:string,expectedEtag:string|null) {
    if(expectedEtag!==null)throw Error("inbox_revisions_are_immutable");
    return super.compareAndPut(key,text,null);
  }
}

/** Metadata index only; never accepts legacy ledgers, photos or foreign tenants. */
export class PlatformNativeObservationInboxLatestStore extends PlatformLocalLedgerStore {
  constructor(private readonly tenantStoreId:number) {
    super();
    if(!Number.isSafeInteger(tenantStoreId)||tenantStoreId<1)throw Error("invalid_inbox_tenant");
  }
  protected acceptsKey(key:string) {
    return safeObservationInboxLatestKey(key)&&key.startsWith(`private/native-observation-inbox-latest/v1/store-${this.tenantStoreId}/`);
  }
}

/** Visible snapshots are a distinct private source, never a physical cup ledger. */
export class PlatformVisibleCupReadingsStore extends PlatformLocalLedgerStore {
  constructor(private readonly tenantStoreId:number) {
    super();
    if(!Number.isSafeInteger(tenantStoreId)||tenantStoreId<1)throw Error("invalid_visible_cups_tenant");
  }
  protected acceptsKey(key:string) {
    return safeVisibleCupReadingsKey(key)&&key.startsWith(`private/visible-cup-readings/v1/store-${this.tenantStoreId}/`);
  }
}

export class PlatformBeelinkPickupReadingsStore extends PlatformLocalLedgerStore {
  constructor(private readonly tenantStoreId: number) {
    super();
    if (!Number.isSafeInteger(tenantStoreId) || tenantStoreId < 1) throw Error("invalid_pickup_tenant");
  }
  protected acceptsKey(key: string) {
    return safeBeelinkPickupReadingsKey(key) && key.startsWith("private/beelink-pickup-readings/v1/store-" + this.tenantStoreId + "/");
  }
}

/** Server-only, tenant-1 private backups. Never overwrite, publish or return URLs.
 * The cancellation service additionally requires exact GET readback after ACK. */
export class PlatformNativeFenceCancellationBackupStore extends PlatformLocalLedgerStore {
  constructor(private readonly tenantStoreId:number) {
    super();
    if(tenantStoreId!==1)throw Error("native_cancellation_tenant_not_allowed");
  }
  protected acceptsKey(key:string) {
    return this.tenantStoreId===1&&safeFenceCancellationKey(key);
  }
  async compareAndPut(key:string,text:string,expectedEtag:string|null) {
    if(expectedEtag!==null)throw Error("native_cancellation_backup_immutable");
    return super.compareAndPut(key,text,null);
  }
}

/** Same private platform adapter and conditional-write policy, in a separate namespace. */
export class PlatformGlassStore extends PlatformLocalLedgerStore {
  protected acceptsKey(key:string) {
    return /^glass-observations\/v1\/store-[1-9]\d*\/[a-f0-9-]{36}\/\d{4}-\d{2}-\d{2}\.json$/.test(key);
  }
}

export class PlatformDirectionalHandoffStore implements LocalLedgerBlobStore {
  async read(key:string) {
    if(safeKey(key))return new PlatformLocalLedgerStore().read(key);
    if(!safeDirectionalKey(key))throw Error("invalid_directional_storage_key");
    const signed=await storageGetSignedUrl(key);
    const r=await fetch(safeReadUrl(signed),{method:"GET",headers:{"Accept-Encoding":"identity","Cache-Control":"no-cache, no-store, max-age=0"},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
    if(r.status===404)return null;
    if(!r.ok)throw new LedgerStorageError(`directional_storage_read_failed_${r.status}`,"object_get",r.status);
    const etag=r.headers.get("etag");if(!etag)throw new LedgerStorageError("directional_storage_etag_missing","object_get",r.status);
    if(!strongEtag(etag))throw new LedgerStorageError("directional_storage_etag_not_strong","object_get",r.status);
    if(r.headers.get("content-encoding"))throw new LedgerStorageError("directional_storage_content_encoding_present","object_get",r.status);
    return {text:await limitedText(r,4*1024*1024*3),etag};
  }
  async compareAndPut(key:string,text:string,expectedEtag:string|null) {
    if(!safeDirectionalKey(key)||Buffer.byteLength(text)>4*1024*1024*3)throw Error("invalid_directional_storage_write");
    if(!ENV.forgeApiUrl||!ENV.forgeApiKey)throw Error("directional_storage_not_configured");
    const presign=new URL("v1/storage/presign/put",ENV.forgeApiUrl.replace(/\/+$/,"")+"/");presign.searchParams.set("path",key);
    const p=await fetch(presign,{headers:{Authorization:`Bearer ${ENV.forgeApiKey}`},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
    if(!p.ok)throw new LedgerStorageError(`directional_storage_presign_failed_${p.status}`,"presign_put",p.status);
    const data=await p.json() as {url?:string};if(!data.url)throw Error("directional_storage_presign_missing");
    const conditional:Record<string,string>={"Content-Type":"application/json"};
    conditional[expectedEtag?"If-Match":"If-None-Match"]=expectedEtag??"*";
    const r=await fetch(safePutUrl(data.url),{method:"PUT",headers:conditional,body:text,redirect:"error",signal:AbortSignal.timeout(20000)});
    if(r.status===412||r.status===409)throw new LedgerConflict("concurrent_directional_update");
    if(!r.ok)throw new LedgerStorageError(`directional_storage_write_failed_${r.status}`,"object_put",r.status);
  }
}

/** Counter-to-customer optical estimates share hardened read/CAS semantics, but may only read the native ledger as corroborating proof. */
export class PlatformCounterPickupStore implements LocalLedgerBlobStore {
  async read(key:string) {
    if (safeKey(key)) return new PlatformLocalLedgerStore().read(key);
    if (!safeCounterPickupKey(key)) throw Error("invalid_counter_pickup_storage_key");
    const signed=await storageGetSignedUrl(key);
    const r=await fetch(safeReadUrl(signed),{method:"GET",headers:{"Accept-Encoding":"identity","Cache-Control":"no-cache, no-store, max-age=0"},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
    if(r.status===404)return null;
    if(!r.ok)throw new LedgerStorageError(`counter_pickup_storage_read_failed_${r.status}`,"object_get",r.status);
    const etag=r.headers.get("etag");if(!etag)throw new LedgerStorageError("counter_pickup_storage_etag_missing","object_get",r.status);
    if(!strongEtag(etag))throw new LedgerStorageError("counter_pickup_storage_etag_not_strong","object_get",r.status);
    if(r.headers.get("content-encoding"))throw new LedgerStorageError("counter_pickup_storage_content_encoding_present","object_get",r.status);
    return {text:await limitedText(r,4*1024*1024*3),etag};
  }
  async compareAndPut(key:string,text:string,expectedEtag:string|null) {
    if(!safeCounterPickupKey(key)||Buffer.byteLength(text)>4*1024*1024*3)throw Error("invalid_counter_pickup_storage_write");
    if(!ENV.forgeApiUrl||!ENV.forgeApiKey)throw Error("counter_pickup_storage_not_configured");
    const presign=new URL("v1/storage/presign/put",ENV.forgeApiUrl.replace(/\/+$/,"")+"/");presign.searchParams.set("path",key);
    const p=await fetch(presign,{headers:{Authorization:`Bearer ${ENV.forgeApiKey}`},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
    if(!p.ok)throw new LedgerStorageError(`counter_pickup_storage_presign_failed_${p.status}`,"presign_put",p.status);
    const data=await p.json() as {url?:string};if(!data.url)throw Error("counter_pickup_storage_presign_missing");
    const conditional:Record<string,string>={"Content-Type":"application/json"};
    conditional[expectedEtag?"If-Match":"If-None-Match"]=expectedEtag??"*";
    const r=await fetch(safePutUrl(data.url),{method:"PUT",headers:conditional,body:text,redirect:"error",signal:AbortSignal.timeout(20000)});
    if(r.status===412||r.status===409)throw new LedgerConflict("concurrent_counter_pickup_update");
    if(!r.ok)throw new LedgerStorageError(`counter_pickup_storage_write_failed_${r.status}`,"object_put",r.status);
  }
}

/** Persisted comparison sources are private aggregate documents, separate from ledgers and media. */
export class PlatformComparisonSourcesStore implements LocalLedgerBlobStore {
  constructor(private readonly tenantStoreId:number, private readonly namespace:"comparison-sources"|"shift-cup-counts"="comparison-sources") {
    if(!Number.isSafeInteger(tenantStoreId)||tenantStoreId<1)throw Error("invalid_comparison_sources_tenant");
  }
  private acceptsTenantKey(key:string) {
    const validKey=this.namespace==="comparison-sources" ? safeComparisonSourcesKey(key) : /^shift-cup-counts\/v1\/store-[1-9]\d*\/\d{4}-\d{2}-\d{2}\.json$/.test(key);
    return validKey&&key.startsWith(`${this.namespace}/v1/store-${this.tenantStoreId}/`);
  }
  async read(key:string) {
    if(!this.acceptsTenantKey(key))throw Error("invalid_comparison_sources_storage_key");
    const signed=await storageGetSignedUrl(key);
    const r=await fetch(safeReadUrl(signed),{method:"GET",headers:{"Accept-Encoding":"identity","Cache-Control":"no-cache, no-store, max-age=0"},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
    if(r.status===404)return null;
    if(!r.ok)throw new LedgerStorageError(`comparison_sources_storage_read_failed_${r.status}`,"object_get",r.status);
    const etag=r.headers.get("etag");if(!etag)throw new LedgerStorageError("comparison_sources_storage_etag_missing","object_get",r.status);
    if(!strongEtag(etag))throw new LedgerStorageError("comparison_sources_storage_etag_not_strong","object_get",r.status);
    if(r.headers.get("content-encoding"))throw new LedgerStorageError("comparison_sources_storage_content_encoding_present","object_get",r.status);
    return {text:await limitedText(r,128*1024),etag};
  }
  async compareAndPut(key:string,text:string,expectedEtag:string|null) {
    if(!this.acceptsTenantKey(key)||Buffer.byteLength(text)>128*1024)throw Error("invalid_comparison_sources_storage_write");
    if(expectedEtag!==null&&!strongEtag(expectedEtag))throw Error("invalid_comparison_sources_etag");
    if(!ENV.forgeApiUrl||!ENV.forgeApiKey)throw Error("comparison_sources_storage_not_configured");
    const presign=new URL("v1/storage/presign/put",ENV.forgeApiUrl.replace(/\/+$/,"")+"/");presign.searchParams.set("path",key);
    const p=await fetch(presign,{headers:{Authorization:`Bearer ${ENV.forgeApiKey}`},redirect:"error",cache:"no-store",signal:AbortSignal.timeout(15000)});
    if(!p.ok)throw new LedgerStorageError(`comparison_sources_storage_presign_failed_${p.status}`,"presign_put",p.status);
    const data=await p.json() as {url?:string};if(!data.url)throw Error("comparison_sources_storage_presign_missing");
    const conditional:Record<string,string>={"Content-Type":"application/json"};
    conditional[expectedEtag?"If-Match":"If-None-Match"]=expectedEtag??"*";
    const r=await fetch(safePutUrl(data.url),{method:"PUT",headers:conditional,body:text,redirect:"error",signal:AbortSignal.timeout(20000)});
    if(r.status===412||r.status===409)throw new LedgerConflict("concurrent_comparison_sources_update");
    if(!r.ok)throw new LedgerStorageError(`comparison_sources_storage_write_failed_${r.status}`,"object_put",r.status);
  }
}

export async function saveLocalLedger(store:LocalLedgerBlobStore,p:ParsedLocalLedger,storeId:number,timeZone:string) {
  const key=ledgerStorageKey(storeId,p.document.deviceId,p.document.businessDate);
  if (storeId!==counterCalibration.storeId && p.observations.some(o=>o.sizeAssessment?.classifierVersion==="ojala_counter_references_v1")) throw Error("counter_calibration_store");
  const next=storedLedger(p,storeId);
  await validateProvisionalReferences(store,p,storeId,timeZone);
  let action:"create"|"update"|"already_persisted";
  try{
    // Creation is attempted first; an existing object must reject this write conditionally.
    await store.compareAndPut(key,JSON.stringify(next),null);
    action="create";
  }catch(e){
    if(!(e instanceof LedgerConflict))throw e;
    const before=await store.read(key);
    if(!before)throw Error("create_conflict_without_existing_ledger");
    const previous=checkStored(JSON.parse(before.text),storeId,p.document.deviceId,p.document.businessDate,timeZone).stored;
    action=compareRevision(previous,p);
    if(action==="update"){
      // Keep the released nonce even when document/sequence advances. Dropping it
      // could restore pre-fence bytes/ETag and permit an old in-flight PUT (ABA).
      if(previous.serverFence)next.serverFence=previous.serverFence;
      await store.compareAndPut(key,JSON.stringify(next),before.etag);
    }else{
      // A cached identical ledger is not permission to acknowledge while held.
      // A no-op CAS proves this writer serialized before any subsequently held
      // fence; a stale ETag must fail closed, even for identical submissions.
      await store.compareAndPut(key,before.text,before.etag);
    }
  }
  // This fresh read is mandatory: accepted writes or queued operations are not receipts.
  const actual=await store.read(key);if(!actual)throw Error("persisted_ledger_missing");
  const verified=checkStored(JSON.parse(actual.text),storeId,p.document.deviceId,p.document.businessDate,timeZone);
  return {success:true,disposition:action,receipt:localLedgerReceipt(verified.stored,p)};
}
export async function readLocalLedger(store:LocalLedgerBlobStore,storeId:number,deviceId:string,day:string,timeZone:string) {
  const actual=await store.read(ledgerStorageKey(storeId,deviceId,day));if(!actual)return null;
  const checked=checkStored(JSON.parse(actual.text),storeId,deviceId,day,timeZone);
  return {sequence:checked.stored.sequence,documentSha256:checked.stored.documentSha256,
    ...summarizeLocalLedger(checked.parsed,checked.stored.receivedAt)};
}
export async function readLocalLedgerReceipt(store:LocalLedgerBlobStore,storeId:number,deviceId:string,day:string,timeZone:string) {
  const actual=await store.read(ledgerStorageKey(storeId,deviceId,day));if(!actual)return null;
  const checked=checkStored(JSON.parse(actual.text),storeId,deviceId,day,timeZone);
  return localLedgerReceipt(checked.stored,checked.parsed);
}

/** Store-scoped source for native photo proof. This does not expose storage URLs. */
export async function readLocalEvidenceObservation(store:LocalLedgerBlobStore,storeId:number,deviceId:string,day:string,observationId:string,timeZone:string){
 if(!/^[a-f0-9]{64}$/.test(observationId))throw Error("invalid_observation_id");
 const actual=await store.read(ledgerStorageKey(storeId,deviceId,day));if(!actual)return null;
 const checked=checkStored(JSON.parse(actual.text),storeId,deviceId,day,timeZone);
 if(checked.stored.serverFence?.state==="cancelled")throw Error("native_rebind_ledger_cancelled");
 return checked.parsed.observations.find(o=>o.observationId===observationId)??null;
}

/** No-cache/strong ETag alone is never a freshness proof; the fence helper must
 * obtain a CAS ACK and then read back its unique UUID and exact fenced bytes. */
export function requireLocalLedgerObjectFenceCapabilities(store:LocalLedgerBlobStore) {
 const c=store.objectFenceCapabilities;
 if(c?.conditionalPutAtOrigin!==true||c.stableObjectIdentity!==true)
   throw Error("native_rebind_object_fence_capability_unavailable");
}

async function validateProvisionalReference(store:LocalLedgerBlobStore,storeId:number,observation:LocalObservation,timeZone:string) {
  const assessment=observation.sizeAssessment;
  if(!assessment || assessment.classifierVersion!=="ojala_body_templates_v1")return;
  const reference=await readLocalEvidenceObservation(store,storeId,observation.deviceId,assessment.referenceBusinessDate,assessment.referenceObservationId,timeZone);
  const review=reference?.ownerSizeReview;
  const sourceEvidence=reference?.sameFrameEvidence;
  if(assessment.referenceObservationId===observation.observationId || assessment.referenceImageHashes[0]===observation.sameFrameEvidence?.imageSha256
    || !reference || reference.sourceFalsePositive || reference.verification!=="same_frame_local_cv" || !review || review.label!==assessment.referenceOwnerLabel
    || review.sourceEventId!==assessment.referenceSourceEventId || review.imageSha256!==assessment.referenceImageHashes[0]
    || review.annotationSha256!==assessment.referenceAnnotationSha256 || reference.detectorModelSha256!==observation.detectorModelSha256
    || review.binding.deviceId!==observation.deviceId || review.binding.cameraName!==observation.cameraName
    || review.binding.detectorModelSha256!==observation.detectorModelSha256
    || !observation.sameFrameEvidence || review.binding.zoneSha256!==observation.sameFrameEvidence.sourceZoneSha256
    || !sourceEvidence || sourceEvidence.imageSha256!==review.imageSha256 || sourceEvidence.sourceZoneSha256!==review.binding.zoneSha256) {
    throw Error("provisional_reference_not_owner_confirmed");
  }
}

async function validateProvisionalReferences(store:LocalLedgerBlobStore,p:ParsedLocalLedger,storeId:number,timeZone:string) {
  for(const observation of p.observations)await validateProvisionalReference(store,storeId,observation,timeZone);
}
