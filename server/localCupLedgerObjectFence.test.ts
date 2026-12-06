import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  checkStored, inspectStoredLedger, hashText, parseLocalLedger, storedLedger, ledgerStorageKey,
  LOCAL_LEDGER_PROTOCOL, type LocalObservation,
} from "./localCupLedger";
import {
  LedgerConflict, saveLocalLedger, readLocalEvidenceObservation, requireLocalLedgerObjectFenceCapabilities,
  type BlobRead, type LocalLedgerBlobStore,
} from "./localCupLedgerStorage";
import {
  acquireNativeLedgerObjectFence, releaseNativeLedgerObjectFence, runWithNativeLedgerObjectFence,
} from "./localCupLedgerObjectFence";
import { nativeHistoricalRebindFixture } from "./nativeHistoricalZoneRebind.fixture";
import { planNativeHistoricalZoneRebind } from "./nativeHistoricalZoneRebind";
import { nativeRebindRowFingerprint } from "./nativeHistoricalZoneAudit";
import { frigateCameraZones, frigateHandoffVisualEvents } from "../drizzle/schema";
import { commitNativeHistoricalPhotoZoneRebind, previewNativeHistoricalPhotoZoneRebind } from "./nativeHistoricalZoneRebindDb";

const state=vi.hoisted(()=>({db:null as any,platformStore:null as any,dbCalls:0,network:vi.fn()}));
vi.mock("./_core/env",()=>({ENV:Object.freeze({})}));
vi.mock("./storage",()=>({storageGetSignedUrl:()=>{throw Error("real_storage_forbidden_fixture");}}));
vi.mock("./db",()=>({getDb:async()=>{state.dbCalls++;return state.db;}}));
vi.mock("./localCupLedgerStorage",async importOriginal=>{
  const real=await importOriginal<typeof import("./localCupLedgerStorage")>();
  return {...real,PlatformLocalLedgerStore:class {constructor(){return state.platformStore??new real.PlatformLocalLedgerStore();}}};
});
const actor={id:99,storeId:1,role:"admin"};
const capabilities={conditionalPutAtOrigin:true,stableObjectIdentity:true} as const;
class MemoryStore implements LocalLedgerBlobStore {
  readonly objectFenceCapabilities=capabilities;
  current:BlobRead|null=null;
  calls:{expected:string|null;text:string;accepted:boolean}[]=[];
  beforePut:null|((text:string,expected:string|null)=>Promise<void>)=null;
  afterPut:null|((text:string)=>Promise<void>)=null;
  readHook:null|(()=>Promise<BlobRead|null>)=null;
  async read(){return this.readHook?this.readHook():this.current?{...this.current}:null;}
  async compareAndPut(_key:string,text:string,expected:string|null){
    const call={expected,text,accepted:false};this.calls.push(call);
    const hook=this.beforePut;this.beforePut=null;await hook?.(text,expected);
    if((this.current?.etag??null)!==expected)throw new LedgerConflict("fixture_cas_conflict");
    // Content-addressed ETag intentionally exposes ABA if original bytes restored.
    this.current={text,etag:`"${hashText(text)}"`};call.accepted=true;
    const after=this.afterPut;this.afterPut=null;await after?.(text);
  }
}
function fixture(){
  const f=nativeHistoricalRebindFixture();
  f.observation={...f.observation,schema:"ojala_local_cup_observation_v1",enteredHandoffZone:true,size:"unknown",
    sizeBasis:"local_model_has_no_size_classes",physicalDeliveryConfirmed:false,salesCreated:false};return f;
}
function parsed(f:ReturnType<typeof fixture>,o=f.observation,sequence=1,revision=1){
  const payloadJson=JSON.stringify(o),documentJson=JSON.stringify({schemaVersion:1,protocol:LOCAL_LEDGER_PROTOCOL,
    deviceId:f.deviceId,cameraName:"handoff",businessDate:f.businessDate,
    records:[{revision,payloadJson,payloadSha256:hashText(payloadJson)}]});
  return parseLocalLedger({sequence,documentJson,documentSha256:hashText(documentJson)},"UTC",f.now);
}
function ownerExcluded(o:LocalObservation):LocalObservation {
  return {...o,size:"unknown",sizeBasis:"owner_confirmed_reference",ownerSizeReview:{
    protocol:"ojala_owner_size_review_v1",annotationSha256:"1".repeat(64),manifestSha256:"2".repeat(64),sampleId:"3".repeat(64),
    sourceEventId:o.sourceEventId,imageSha256:o.sameFrameEvidence!.imageSha256,label:"not_cup",labelSource:"owner_confirmed_capacity",
    confirmedAt:"2026-07-19T00:00:00Z",targetBox:o.sameFrameEvidence!.targetBox,
    binding:{deviceId:o.deviceId,cameraName:o.cameraName,zoneSha256:o.sameFrameEvidence!.sourceZoneSha256,detectorModelSha256:o.detectorModelSha256}}};
}
const mutations:[string,(o:LocalObservation)=>LocalObservation,string][]=[
  ["detector_rejected",o=>({...o,verification:"detector_rejected",sourceFalsePositive:true}),"local_observation_not_eligible"],
  ["owner_not_cup",ownerExcluded,"local_observation_not_eligible"],
  ["source_zone_changed",o=>({...o,sameFrameEvidence:{...o.sameFrameEvidence!,sourceZoneSha256:"d".repeat(64)}}),"normalization_mismatch"],
];
function scope(f:ReturnType<typeof fixture>){return {storeId:1,deviceId:f.deviceId,businessDate:f.businessDate,observationId:f.observationId,
  eventId:f.row.id,operationSha256:"e".repeat(64),timeZone:"UTC"};}
async function setup(){
  const f=fixture(),store=new MemoryStore();await saveLocalLedger(store,parsed(f),1,"UTC");
  const s:any={row:structuredClone(f.row),zone:structuredClone(f.zone),locks:[],sqlWrites:0,hook:null,afterCommit:null,postReadHook:null};
  let txActive=false;
  const db:any={
    select(){let table:any;const chain:any={from(t:any){table=t;return chain;},where(){return chain;},limit(){return chain;},
      for(mode:string){s.locks.push(table===frigateCameraZones?"zone:"+mode:"row:"+mode);return chain;},
      async then(resolve:any,reject:any){try{if(!txActive&&s.sqlWrites&&s.postReadHook)await s.postReadHook();
        return Promise.resolve([structuredClone(table===frigateCameraZones?s.zone:s.row)]).then(resolve,reject);
      }catch(e){return Promise.reject(e).then(resolve,reject);}}};return chain;},
    update(table:any){expect(table).toBe(frigateHandoffVisualEvents);return {set(change:any){return {async where(){
      expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");s.row={...s.row,...change};s.sqlWrites++;return [{affectedRows:1}];}};}};},
    async transaction(fn:any){const hook=s.hook;s.hook=null;await hook?.();txActive=true;const before=structuredClone(s.row),writes=s.sqlWrites;
      let result;try{result=await fn(db);}catch(e){s.row=before;s.sqlWrites=writes;throw e;}finally{txActive=false;}
      await s.afterCommit?.();return result;},
  };
  state.db=db;state.platformStore=store;return {f,store,s,input:planNativeHistoricalZoneRebind({...f,timeZone:"UTC"}).commitInput};
}
beforeEach(()=>{state.db=null;state.platformStore=null;state.dbCalls=0;state.network=vi.fn(()=>{throw Error("network_forbidden_fixture");});vi.stubGlobal("fetch",state.network);});
afterEach(()=>{expect(state.network).not.toHaveBeenCalled();vi.unstubAllGlobals();});

describe("same-object native ledger fence: strict protocol",()=>{
  it("fence metadata is envelope-only; held rejects ordinary readers, writers and legacy strict parser",async()=>{
    const {f,store}=await setup(),before=JSON.parse(store.current!.text),h=await acquireNativeLedgerObjectFence(store,scope(f));
    const held=JSON.parse(store.current!.text);
    for(const key of ["documentJson","documentSha256","sequence","receivedAt"])expect(held[key]).toBe(before[key]);
    expect(()=>checkStored(held,1,f.deviceId,f.businessDate,"UTC")).toThrow("ledger_fenced");
    // Exact old envelope key-set, .strict() was the legacy parser's perimeter.
    const legacy=z.object({schemaVersion:z.literal(1),storeId:z.number().int().positive(),sequence:z.number().int().positive(),
      documentJson:z.string(),documentSha256:z.string().regex(/^[a-f0-9]{64}$/),receivedAt:z.string()}).strict();
    expect(()=>legacy.parse(held)).toThrow();
    const count=store.calls.filter(c=>c.accepted).length;
    await expect(saveLocalLedger(store,parsed(f,ownerExcluded(f.observation),2,2),1,"UTC")).rejects.toThrow("ledger_fenced");
    await expect(readLocalEvidenceObservation(store,1,f.deviceId,f.businessDate,f.observationId,"UTC")).rejects.toThrow("ledger_fenced");
    expect(store.calls.filter(c=>c.accepted)).toHaveLength(count);
    expect(()=>inspectStoredLedger({...held,serverFence:{...held.serverFence,expiresAt:"2099-01-01T00:00:00Z"}},1,f.deviceId,f.businessDate,"UTC")).toThrow();
    expect(()=>inspectStoredLedger({...held,serverFence:{...held.serverFence,version:{...held.serverFence.version,payloadSha256:"f".repeat(64)}}},1,f.deviceId,f.businessDate,"UTC")).toThrow("version_mismatch");
    expect(h.observation).toEqual(f.observation);
  });
  it("pre-fence in-flight old ETag PUT fails while held AND after release (content-ETag ABA prevented)",async()=>{
    const {f,store}=await setup(),old={...store.current!},h=await acquireNativeLedgerObjectFence(store,scope(f));
    await expect(store.compareAndPut(h.key,old.text,old.etag)).rejects.toBeInstanceOf(LedgerConflict);
    await releaseNativeLedgerObjectFence(h,"a".repeat(64));
    expect(store.current!.etag).not.toBe(old.etag);
    await expect(store.compareAndPut(h.key,old.text,old.etag)).rejects.toBeInstanceOf(LedgerConflict);
    const released=JSON.parse(store.current!.text).serverFence;
    await saveLocalLedger(store,parsed(f,f.observation,2,2),1,"UTC");
    expect(JSON.parse(store.current!.text).serverFence).toEqual(released);
    const h2=await acquireNativeLedgerObjectFence(store,scope(f));expect(h2.fence.token).not.toBe(h.fence.token);
    await expect(releaseNativeLedgerObjectFence(h,"a".repeat(64))).rejects.toThrow("not_owner");
    expect(JSON.parse(store.current!.text).serverFence.token).toBe(h2.fence.token);
  });
  it("losing acquisition CAS never authorizes SQL, regardless of stale eligibility GET",async()=>{
    const {f,store}=await setup(),next=JSON.stringify(storedLedger(parsed(f,ownerExcluded(f.observation),2,2),1,f.now));
    store.beforePut=async()=>{await store.compareAndPut("fixture",next,store.current!.etag);};
    const sql=vi.fn();await expect(runWithNativeLedgerObjectFence(store,scope(f),sql)).rejects.toThrow("acquire_conflict");expect(sql).not.toHaveBeenCalled();
  });
  it("PUT applies but timeout/lost ACK conserves hold, never SQL or release; retry cannot steal",async()=>{
    const {f,store}=await setup();store.afterPut=async()=>{throw Error("timeout");};const sql=vi.fn();
    await expect(runWithNativeLedgerObjectFence(store,scope(f),sql)).rejects.toMatchObject({blockerCode:"native_rebind_fence_acquire_uncertain",fenceToken:expect.any(String)});
    expect(sql).not.toHaveBeenCalled();expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");
    await expect(acquireNativeLedgerObjectFence(store,scope(f))).rejects.toThrow("ledger_fenced");
  });
  it("PUT timed out before application can arrive late and installs indefinite hold without SQL",async()=>{
    const {f,store}=await setup();let late:any;store.beforePut=async(text,expected)=>{late={text,expected};throw Error("timeout");};const sql=vi.fn();
    await expect(runWithNativeLedgerObjectFence(store,scope(f),sql)).rejects.toThrow("acquire_uncertain");
    await store.compareAndPut("fixture",late.text,late.expected);
    expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");expect(sql).not.toHaveBeenCalled();
  });
  it("stale CDN readback lacks own UUID -> no SQL/no release even with successful PUT ACK",async()=>{
    const {f,store}=await setup(),old={...store.current!};store.afterPut=async()=>{store.readHook=async()=>old;};const sql=vi.fn();
    await expect(runWithNativeLedgerObjectFence(store,scope(f),sql)).rejects.toThrow("readback_mismatch");
    expect(sql).not.toHaveBeenCalled();expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");
  });
  it("own exact bytes with weak readback ETag still cannot authorize SQL",async()=>{
    const {f,store}=await setup();store.afterPut=async()=>{store.readHook=async()=>({...store.current!,etag:'W/"weak"'});};const sql=vi.fn();
    await expect(runWithNativeLedgerObjectFence(store,scope(f),sql)).rejects.toMatchObject({blockerCode:"native_rebind_fence_readback_mismatch",fenceToken:expect.any(String)});
    expect(sql).not.toHaveBeenCalled();expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");
  });
  it("cached own UUID/exact bytes AFTER CAS ACK is sufficient; stale pre-fence writer GET still loses origin CAS",async()=>{
    const {f,store}=await setup(),old={...store.current!};
    store.afterPut=async()=>{const newlyCached={...store.current!};store.readHook=async()=>newlyCached;};
    const h=await acquireNativeLedgerObjectFence(store,scope(f));
    expect(h.fence.token).toBe(JSON.parse(store.current!.text).serverFence.token);
    store.readHook=async()=>old;
    await expect(saveLocalLedger(store,parsed(f,ownerExcluded(f.observation),2,2),1,"UTC")).rejects.toBeInstanceOf(LedgerConflict);
    await expect(saveLocalLedger(store,parsed(f),1,"UTC")).rejects.toBeInstanceOf(LedgerConflict);
    expect(JSON.parse(store.current!.text).serverFence.token).toBe(h.fence.token);
    expect(store.calls.filter(c=>c.accepted)).toHaveLength(2); // creation + fence, not stale writer.
  });
  it("readback transport failure conserves hold; simulated process crash never expires",async()=>{
    const {f,store}=await setup();store.afterPut=async()=>{store.readHook=async()=>{throw Error("GET timeout");};};
    await expect(acquireNativeLedgerObjectFence(store,scope(f))).rejects.toThrow("readback_uncertain");
    store.readHook=null;vi.useFakeTimers();try{vi.setSystemTime(new Date("2099-01-01T00:00:00Z"));
      await expect(acquireNativeLedgerObjectFence(store,scope(f))).rejects.toThrow("ledger_fenced");
    }finally{vi.useRealTimers();}
  });
  it.each(["native_evidence_submit","native_evidence_finalize"] as const)("generic helper %s executes exactly one server callback and preserves original ledger",async purpose=>{
    const {f,store}=await setup(),original=JSON.parse(store.current!.text),execute=vi.fn(async handle=>{
      expect(handle.observation).toEqual(f.observation);
      expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");
      return {rowFingerprint:"a".repeat(64),receipt:{persisted:true}};
    });
    const r=await runWithNativeLedgerObjectFence(store,{...scope(f),purpose,eventId:purpose==="native_evidence_submit"?undefined:f.row.id},execute);
    expect(execute).toHaveBeenCalledTimes(1);expect(r.objectFence.state).toBe("released");
    expect(JSON.parse(store.current!.text).serverFence.purpose).toBe(purpose);
    expect(JSON.parse(store.current!.text).documentJson).toBe(original.documentJson);
  });
});

describe("real historical repair stays fenced through SQL commit and readback",()=>{
  it.each(mutations)("%s published before acquisition is rejected with no SQL and hold retained",async(_name,mutate,code)=>{
    const {f,store,s,input}=await setup();await saveLocalLedger(store,parsed(f,mutate(f.observation),2,2),1,"UTC");
    expect(()=>planNativeHistoricalZoneRebind({...f,observation:mutate(f.observation),timeZone:"UTC"})).toThrow(code);
    await expect(commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC")).rejects.toThrow("sql_outcome_unconfirmed_fenced");
    expect(s.sqlWrites).toBe(0);expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");
  });
  it.each(mutations)("%s writer during transaction fails closed; only pinned eligible version repairs",async(_name,mutate)=>{
    const {f,store,s,input}=await setup(),before=structuredClone(s.row);
    s.hook=async()=>{await expect(saveLocalLedger(store,parsed(f,mutate(f.observation),2,2),1,"UTC")).rejects.toThrow("ledger_fenced");};
    s.afterCommit=async()=>{expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");};
    s.postReadHook=async()=>{expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");};
    const r=await commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC");
    expect(r).toMatchObject({disposition:"rebound",sqlOutcome:"committed_readback_confirmed",objectFence:{state:"released"},
      receipt:{analysisStatus:"pending_review",automaticValidation:null}});
    expect(s.sqlWrites).toBe(1);expect(s.locks).toEqual(["zone:update","row:update"]);
    for(const [key,value] of Object.entries(before))if(!["zoneId","zoneGeometryVersion","zoneGeometryJson","analysisEvidenceJson"].includes(key))expect(s.row[key]).toEqual(value);
    expect(r.audit?.entries[0].ledgerVersionBinding).toMatchObject({sequence:1,recordRevision:1,observationId:f.observationId,
      documentSha256:parsed(f).input.documentSha256,payloadSha256:parsed(f).document.records[0].payloadSha256,
      observedEtag:expect.any(String),fencedEtag:expect.any(String),fenceToken:r.objectFence.fenceToken,operationSha256:expect.any(String)});
  });
  it("confirmed success replay is idempotent with one SQL write, same audit, preserved original bytes",async()=>{
    const {f,store,s,input}=await setup(),original=JSON.parse(store.current!.text);
    const first=await commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC"),again=await commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC");
    expect(again.disposition).toBe("already_repaired");expect(again.audit).toEqual(first.audit);expect(s.sqlWrites).toBe(1);
    for(const key of ["documentJson","documentSha256","sequence","receivedAt"])expect(JSON.parse(store.current!.text)[key]).toBe(original[key]);
  });
  it("lost SQL COMMIT ACK conserves hold and a retry cannot repeat SQL",async()=>{
    const {store,s,input}=await setup();s.afterCommit=async()=>{throw Error("SQL COMMIT response lost");};
    await expect(commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC")).rejects.toThrow("sql_outcome_unconfirmed_fenced");
    expect(s.sqlWrites).toBe(1);expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");
    await expect(commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC")).rejects.toThrow("ledger_fenced");expect(s.sqlWrites).toBe(1);
  });
  it("post-COMMIT readback failure is uncertain and never releases",async()=>{
    const {store,s,input}=await setup();s.postReadHook=async()=>{throw Error("SQL readback unavailable");};
    await expect(commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC")).rejects.toThrow("sql_outcome_unconfirmed_fenced");
    expect(s.sqlWrites).toBe(1);expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");
  });
  it("release dispatch fails after confirmed SQL: committed-but-fenced, no second SQL or release retry",async()=>{
    const {store,s,input}=await setup();s.postReadHook=async()=>{store.beforePut=async()=>{throw Error("release unavailable");};};
    const r=await commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC");
    expect(r).toMatchObject({disposition:"rebound",sqlOutcome:"committed_readback_confirmed",objectFence:{state:"committed_but_fenced",releaseOutcome:"unconfirmed"}});
    expect(s.sqlWrites).toBe(1);expect(JSON.parse(store.current!.text).serverFence.state).toBe("held");
    await expect(commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC")).rejects.toThrow("ledger_fenced");expect(s.sqlWrites).toBe(1);
  });
  it("late timed-out release cannot release another fence; explicit response still reports committed",async()=>{
    const {f,store,s,input}=await setup();let late:any;
    s.postReadHook=async()=>{store.beforePut=async(text,expected)=>{late={text,expected};throw Error("release timeout");};};
    const r=await commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC");expect(r.objectFence.state).toBe("committed_but_fenced");
    await store.compareAndPut("fixture",late.text,late.expected); // late release after confirmed SQL is safe.
    const h=await acquireNativeLedgerObjectFence(store,scope(f));
    await expect(store.compareAndPut("fixture",late.text,late.expected)).rejects.toBeInstanceOf(LedgerConflict);
    expect(JSON.parse(store.current!.text).serverFence.token).toBe(h.fence.token);
  });
  it("release applied but ACK lost reports committed-but-fenced conservatively, never repeats SQL",async()=>{
    const {store,s,input}=await setup();s.postReadHook=async()=>{store.afterPut=async()=>{throw Error("release ACK lost");};};
    const r=await commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC");expect(r.objectFence.state).toBe("committed_but_fenced");
    expect(JSON.parse(store.current!.text).serverFence.state).toBe("released");expect(s.sqlWrites).toBe(1);
  });
  it("capability unavailable closes public server commit and returns NO executable preview before any DB/network",async()=>{
    const f=fixture(),input=planNativeHistoricalZoneRebind({...f,timeZone:"UTC"}).commitInput;
    state.platformStore={read:vi.fn(),compareAndPut:vi.fn()};
    expect(()=>requireLocalLedgerObjectFenceCapabilities(state.platformStore)).toThrow("capability_unavailable");
    const p=await previewNativeHistoricalPhotoZoneRebind(actor,{deviceId:f.deviceId,eventIds:[123]},"UTC");
    expect(p.items).toEqual([{eventId:123,status:"blocked",blockerCode:"native_rebind_object_fence_capability_unavailable",commitInput:null}]);
    await expect(commitNativeHistoricalPhotoZoneRebind(actor,input,"UTC")).rejects.toThrow("capability_unavailable");expect(state.dbCalls).toBe(0);
  });
  it("ordinary native consumer proof already read before fence is NOT revoked by object fence",async()=>{
    const {f,store}=await setup(),preRead=await readLocalEvidenceObservation(store,1,f.deviceId,f.businessDate,f.observationId,"UTC");
    await acquireNativeLedgerObjectFence(store,scope(f));
    // This is intentionally a limit, not a finalizer fix: an old object in memory
    // survives while new native reads fail. Parent must guard/fence consumers too.
    expect(planNativeHistoricalZoneRebind({...f,observation:preRead,timeZone:"UTC"}).status).toBe("eligible");
    await expect(readLocalEvidenceObservation(store,1,f.deviceId,f.businessDate,f.observationId,"UTC")).rejects.toThrow("ledger_fenced");
  });
});
