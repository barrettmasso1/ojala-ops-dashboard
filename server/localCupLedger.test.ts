import counterCalibration from "./counterSizeCalibration.json";
import { afterEach,beforeEach,describe,it,expect,vi } from "vitest";
import { hashText,parseLocalLedger,ledgerStorageKey,storedLedger,compareRevision,localLedgerReceipt,summarizeLocalLedger,possibleLocalRepeats,LOCAL_LEDGER_PROTOCOL } from "./localCupLedger";
import { saveLocalLedger,readLocalLedger,LedgerConflict,type LocalLedgerBlobStore } from "./localCupLedgerStorage";
vi.mock("./_core/env",()=>({ENV:Object.freeze({})}));
vi.mock("./storage",()=>({storageGetSignedUrl:()=>{throw Error("real_storage_forbidden_fixture");}}));
beforeEach(()=>vi.stubGlobal("fetch",vi.fn(()=>{throw Error("unmocked_fetch_forbidden_fixture");})));
afterEach(()=>{expect(fetch).not.toHaveBeenCalled();vi.unstubAllGlobals();});
const DEVICE="00000000-0000-4000-8000-000000000001";
const DAY="2026-01-20";
function observation(index=1){
 const sourceEventId=`1768940000.123456-cup${index}`;
 return {schema:"ojala_local_cup_observation_v1",observationId:hashText(DEVICE+"/handoff/"+sourceEventId),deviceId:DEVICE,cameraName:"handoff",sourceEventId,businessDate:DAY,startedAt:"2026-01-20T23:00:00+00:00",endedAt:null as string|null,detectorModelSha256:"a".repeat(64),detectorScore:.8,targetBox:[.4,.5,.08,.1],enteredHandoffZone:true,sourceFalsePositive:false,verification:"detector_track_only",size:"unknown",sizeBasis:"local_model_has_no_size_classes",physicalDeliveryConfirmed:false,salesCreated:false,sameFrameEvidence:null as any,sourceDetectorModelHash:null,sourceDetectorType:"openvino"};
}
function envelope(rows=[observation()],sequence=1,revision=1){
 const doc={schemaVersion:1,protocol:LOCAL_LEDGER_PROTOCOL,deviceId:DEVICE,cameraName:"handoff",businessDate:DAY,records:rows.map(o=>{const payloadJson=JSON.stringify(o);return {revision,payloadJson,payloadSha256:hashText(payloadJson)};})};
 const documentJson=JSON.stringify(doc);return {sequence,documentJson,documentSha256:hashText(documentJson)};
}
const parse=(e= envelope())=>parseLocalLedger(e,"America/Mazatlan");
function withProof(){const o=observation();o.verification="same_frame_local_cv";o.sameFrameEvidence={imageSha256:"b".repeat(64),capturedAt:"2026-01-20T23:00:01+00:00",sourceMetadataSha256:"c".repeat(64),sourceZoneSha256:"d".repeat(64),targetBox:[.4,.5,.08,.1],cupScore:.8,personDetections:1,gateVersion:"test-local",inferenceLocation:"local_beelink",generativeAiUsed:false};return o;}
class MemoryStore implements LocalLedgerBlobStore {
 rows=new Map<string,{text:string,etag:string}>();writes=0;loseWrite=false;race=false;
 calls:Array<{key:string;text:string;expectedEtag:string|null}>=[];
 async read(k:string){return this.rows.get(k)??null;}
 async compareAndPut(k:string,text:string,etag:string|null){
  this.calls.push({key:k,text,expectedEtag:etag});
  // A second cooperative writer wins before this create-only request applies.
  // The request then fails its real origin precondition and must use no-op CAS.
  if(this.race){this.race=false;this.writes++;this.rows.set(k,{text,etag:`"v${this.writes}"`});}
  if((this.rows.get(k)?.etag??null)!==etag)throw new LedgerConflict("conflict");
  if(this.loseWrite)return;
  this.writes++;this.rows.set(k,{text,etag:`"v${this.writes}"`});
 }
}

describe("counter reference estimates", () => {
  function counterObservation() {
    const row = withProof();
    const binding = counterCalibration.binding;
    const reference = counterCalibration.references[0];
    row.deviceId=binding.deviceId;
    row.observationId=hashText(row.deviceId+"/handoff/"+row.sourceEventId);
    row.detectorModelSha256=binding.detectorModelSha256;
    row.sameFrameEvidence.sourceZoneSha256=binding.zoneSha256;
    const assessment={size:reference.size,status:"classified",basis:"local_reference_estimate",reason:"matched_owner_labeled_local_references",
      classifierVersion:"ojala_counter_references_v1",modelSha256:counterCalibration.modelSha256,imageSha256:row.sameFrameEvidence.imageSha256,
      referenceImageSha256:reference.image,referenceCropSha256:reference.crop,detectorSha256:counterCalibration.detectorSha256,
      zoneSha256:binding.zoneSha256,matchedBox:row.sameFrameEvidence.targetBox,localizationScore:.7,targetIoU:1,distance:.09,margin:.08,
      provisional:true,generalizationValidated:false,externalAiUsed:false,notACertifiedVolume:true};
    return {...row,size:reference.size,sizeBasis:"local_reference_estimate",sizeAssessment:assessment};
  }
  function parseCounter(o: ReturnType<typeof counterObservation>) {
    const e = envelope([o]); const doc=JSON.parse(e.documentJson); doc.deviceId=o.deviceId;
    e.documentJson=JSON.stringify(doc); e.documentSha256=hashText(e.documentJson); return parse(e);
  }
  it("shows an accepted estimate in the size breakdown for the original event", () => {
    const row=counterObservation(); const view=summarizeLocalLedger(parseCounter(row),new Date().toISOString());
    expect(view.records[0]).toMatchObject({sourceEventId:row.sourceEventId,size:row.size,sizeProvisional:true});
    expect(view.provisionalSizeTargets).toBe(1);
  });
  it("rejects a different reference crop or a box on another object", () => {
    const wrongRef=counterObservation();wrongRef.sizeAssessment.referenceCropSha256="0".repeat(64);
    expect(()=>parseCounter(wrongRef)).toThrow("counter_calibration_scope");
    const wrongBox=counterObservation();wrongBox.sizeAssessment.matchedBox=[.1,.1,.02,.02];
    expect(()=>parseCounter(wrongBox)).toThrow("counter_calibration_scope");
  });
  it("rejects a calibration frame used as its own prediction", () => {
    const row=counterObservation();
    row.sameFrameEvidence.imageSha256=row.sizeAssessment.imageSha256=row.sizeAssessment.referenceImageSha256;
    expect(()=>parseCounter(row)).toThrow("counter_calibration_scope");
  });
});

describe("native local cup ledger validation",()=>{
 it("accepts a source detection without pretending it is a delivery",()=>{const p=parse();expect(p.observations).toHaveLength(1);expect(p.observations[0].physicalDeliveryConfirmed).toBe(false);});
 it("verifies the outer bytes rather than trusting counts",()=>{const e=envelope();e.documentSha256="f".repeat(64);expect(()=>parse(e)).toThrow("checksum");});
 it("rejects per-record checksum changes",()=>{const e=envelope();const d=JSON.parse(e.documentJson);d.records[0].payloadSha256="f".repeat(64);e.documentJson=JSON.stringify(d);e.documentSha256=hashText(e.documentJson);expect(()=>parse(e)).toThrow("observation_checksum");});
 it("deduplicates by source identity, not photo cardinality",()=>{expect(()=>parse(envelope([observation(),observation()]))).toThrow("duplicate_source_identity");});
 it("preserves three simultaneous distinct detector targets",()=>{expect(parse(envelope([observation(1),observation(2),observation(3)])).observations).toHaveLength(3);});
 it("rejects a forged derived observation id",()=>{const o=observation();o.observationId="f".repeat(64);expect(()=>parse(envelope([o]))).toThrow("observation_identity");});
 it("rejects cross-device observations",()=>{const o=observation();o.deviceId="00000000-0000-4000-8000-000000000002";expect(()=>parse(envelope([o]))).toThrow("observation_scope");});
 it("does not accept local-calendar/UTC confusion",()=>{const o=observation();o.startedAt="2026-01-20T02:00:00Z";expect(()=>parse(envelope([o]))).toThrow("observation_date");});
 it("requires timezone-bearing timestamps",()=>{const o=observation();o.startedAt="2026-01-20T23:00:00";expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects end before start",()=>{const o=observation();o.endedAt="2026-01-20T22:00:00Z";expect(()=>parse(envelope([o]))).toThrow("observation_end");});
 it("rejects unsupported size claims from single-class v4",()=>{const o=observation();o.size="pint";expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects converting a detection into an approved delivery",()=>{const o=observation();o.physicalDeliveryConfirmed=true;expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects unaudited local confirmation without evidence",()=>{const o=observation();o.verification="same_frame_local_cv";expect(()=>parse(envelope([o]))).toThrow("verification_without_evidence");});
 it("rejects inconsistent false-positive state",()=>{const o=observation();o.sourceFalsePositive=true;expect(()=>parse(envelope([o]))).toThrow("rejected_source_scope");});
 it("accepts a source-rejected object as rejected, not a cup count",()=>{const o=observation();o.sourceFalsePositive=true;o.verification="detector_rejected";expect(parse(envelope([o])).observations[0].verification).toBe("detector_rejected");});
 it("accepts local proof without calling a language model",()=>{expect(parse(envelope([withProof()])).observations[0].sameFrameEvidence?.generativeAiUsed).toBe(false);});
 it("rejects external-AI proof labelled as local",()=>{const o=withProof();o.sameFrameEvidence.generativeAiUsed=true;expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects local image evidence captured after the track ended",()=>{const o=withProof();o.endedAt="2026-01-20T23:00:02Z";o.sameFrameEvidence.capturedAt="2026-01-20T23:00:10Z";expect(()=>parse(envelope([o]))).toThrow("local_evidence_time");});
 it("scopes storage by store and device",()=>{expect(ledgerStorageKey(1,DEVICE,DAY)).not.toBe(ledgerStorageKey(2,DEVICE,DAY));});
 it("rejects storage traversal",()=>{expect(()=>ledgerStorageKey(1,"../../other",DAY)).toThrow();});
 it("rejects client-provided store selection inside document",()=>{const e=envelope();const d=JSON.parse(e.documentJson);d.storeId=2;e.documentJson=JSON.stringify(d);e.documentSha256=hashText(e.documentJson);expect(()=>parse(e)).toThrow();});
 it("preserves unknown size in summary without manual sales",()=>{const s=summarizeLocalLedger(parse(envelope([withProof()])),new Date().toISOString());expect(s.sizeBreakdown.unknown).toBe(1);expect(s.uniquePhysicalDeliveries).toBeNull();expect(s.manualOrSalesCountsUsed).toBe(false);});
});

describe("versioned local ledger storage and receipts",()=>{
 it("confirms only a fresh persisted readback",async()=>{const store=new MemoryStore();const p=parse();const result=await saveLocalLedger(store,p,1,"America/Mazatlan");expect(result.receipt.persisted).toBe(true);expect(result.receipt.externalAiInvoked).toBe(false);expect(store.writes).toBe(1);});
 it("repeated identical submission confirms same bytes through no-op CAS without duplicating history",async()=>{
  const store=new MemoryStore(),p=parse();await saveLocalLedger(store,p,1,"America/Mazatlan");
  const key=ledgerStorageKey(1,DEVICE,DAY),before={...store.rows.get(key)!};
  const r=await saveLocalLedger(store,p,1,"America/Mazatlan");
  expect(r.disposition).toBe("already_persisted");expect(r.receipt.persisted).toBe(true);expect(store.writes).toBe(2);
  expect(store.calls.map(c=>c.expectedEtag)).toEqual([null,null,before.etag]);
  expect(store.calls[2].text).toBe(before.text);expect(store.rows.get(key)!.text).toBe(before.text);
  expect((await readLocalLedger(store,1,DEVICE,DAY,"America/Mazatlan"))?.records).toHaveLength(1);
 });
 it("identical cached bytes cannot receive a receipt after losing no-op origin CAS",async()=>{
  const store=new MemoryStore(),p=parse();await saveLocalLedger(store,p,1,"America/Mazatlan");
  const key=ledgerStorageKey(1,DEVICE,DAY),cached={...store.rows.get(key)!};
  const newer=parse(envelope([observation(1),observation(2)],2,2));
  await saveLocalLedger(store,newer,1,"America/Mazatlan");const before={...store.rows.get(key)!},writes=store.writes;
  const staleRead=vi.spyOn(store,"read").mockResolvedValue(cached);
  await expect(saveLocalLedger(store,p,1,"America/Mazatlan")).rejects.toBeInstanceOf(LedgerConflict);
  expect(store.writes).toBe(writes);expect(store.rows.get(key)).toEqual(before);
  expect(store.calls.at(-1)).toMatchObject({text:cached.text,expectedEtag:cached.etag});
  staleRead.mockRestore();expect((await readLocalLedger(store,1,DEVICE,DAY,"America/Mazatlan"))?.records).toHaveLength(2);
 });
 it("a successful PUT without a stored document is not a receipt",async()=>{const store=new MemoryStore();store.loseWrite=true;await expect(saveLocalLedger(store,parse(),1,"America/Mazatlan")).rejects.toThrow("persisted_ledger_missing");});
 it("handles a concurrent identical write only after acknowledged no-op CAS and real readback",async()=>{const store=new MemoryStore();store.race=true;const r=await saveLocalLedger(store,parse(),1,"America/Mazatlan");expect(r.receipt.persisted).toBe(true);expect(r.disposition).toBe("already_persisted");expect(store.writes).toBe(2);expect(store.calls.map(c=>c.expectedEtag)).toEqual([null,'"v1"']);});
 it("a new sequence cannot delete old observations",()=>{const before=storedLedger(parse(envelope([observation(1),observation(2)])),1);expect(()=>compareRevision(before,parse(envelope([observation(2)],2)))).toThrow("previous_observation_omitted");});
 it("a stale ledger sequence cannot overwrite a newer one",()=>{expect(()=>compareRevision(storedLedger(parse(envelope([observation()],2)),1),parse())).toThrow("stale_ledger_revision");});
 it("same sequence with altered bytes is a conflict",()=>{expect(()=>compareRevision(storedLedger(parse(),1),parse(envelope([observation(2)])))).toThrow("ledger_revision_conflict");});
 it("source identity is immutable across updates",()=>{const old=observation();const changed={...old,startedAt:"2026-01-20T23:00:00.001Z"};expect(()=>compareRevision(storedLedger(parse(envelope([old])),1),parse(envelope([changed],2,2)))).toThrow("historical_identity_changed");});
 it("confirmed evidence may not disappear in the next snapshot",()=>{expect(()=>compareRevision(storedLedger(parse(envelope([withProof()])),1),parse(envelope([observation()],2,2)))).toThrow("historical_image_changed");});
 it("a closed source track cannot reopen",()=>{const old=observation();old.endedAt="2026-01-20T23:00:02Z";expect(()=>compareRevision(storedLedger(parse(envelope([old])),1),parse(envelope([observation()],2,2)))).toThrow("closed_track_reopened");});
 it("a changed record requires its own revision increment",()=>{const changed=observation();changed.endedAt="2026-01-20T23:00:02Z";expect(()=>compareRevision(storedLedger(parse(),1),parse(envelope([changed],2,1)))).toThrow("observation_revision_conflict");});
 it("persisted receipts cannot masquerade as daily deliveries",()=>{const p=parse();const r=localLedgerReceipt(storedLedger(p,1),p);expect(r.physicalDeliveryCountCreated).toBe(false);expect(r.countsAreSales).toBe(false);});
 it("a different stored snapshot cannot acknowledge this request",()=>{const p=parse();const stored=storedLedger(parse(envelope([observation(2)])),1);expect(()=>localLedgerReceipt(stored,p)).toThrow("readback_mismatch");});
 it("one store cannot read another store's ledger",async()=>{const s=new MemoryStore();await saveLocalLedger(s,parse(),1,"America/Mazatlan");expect(await readLocalLedger(s,2,DEVICE,DAY,"America/Mazatlan")).toBeNull();});
 it("missing ledger is null, not zero physical cups",async()=>{expect(await readLocalLedger(new MemoryStore(),1,DEVICE,DAY,"America/Mazatlan")).toBeNull();});
 it("the stored observation list survives a transport restart",async()=>{const s=new MemoryStore();await saveLocalLedger(s,parse(envelope([observation(1),observation(2)])),1,"America/Mazatlan");const r=await readLocalLedger(s,1,DEVICE,DAY,"America/Mazatlan");expect(r?.records).toHaveLength(2);expect(r?.withoutSameFrameEvidence).toBe(2);});
});

describe("cross-track repetition warnings",()=>{
 it("marks a short gap in the same place without reducing records",()=>{const a=observation(1);a.endedAt="2026-01-20T23:00:02Z";const b=observation(2);b.startedAt="2026-01-20T23:00:05Z";const p=parse(envelope([a,b]));const s=summarizeLocalLedger(p,new Date().toISOString());expect(s.potentialRepeatedTracks).toBe(1);expect(s.detectedTracks).toBe(2);expect(s.uniquePhysicalDeliveries).toBeNull();});
 it("does not merge simultaneously visible source tracks",()=>{const a=observation(1);a.endedAt="2026-01-20T23:00:20Z";const b=observation(2);b.startedAt="2026-01-20T23:00:05Z";expect(possibleLocalRepeats(parse(envelope([a,b])).observations)).toEqual({});});
 it("does not identify new servings after a long gap as duplicates",()=>{const a=observation(1);a.endedAt="2026-01-20T23:00:02Z";const b=observation(2);b.startedAt="2026-01-20T23:05:00Z";expect(possibleLocalRepeats(parse(envelope([a,b])).observations)).toEqual({});});
});

describe("locally calibrated capacity provenance",()=>{
 function sized(size="chico") {
  const o=withProof();return {...o,size,sizeBasis:"local_reference_estimate",sizeAssessment:{
   size,status:"classified",reason:"matched_owner_labeled_local_references",basis:"local_reference_estimate",
   modelSha256:"1".repeat(64),classifierVersion:"ojala_reference_sizes_v1",imageSha256:o.sameFrameEvidence.imageSha256,
   referenceImageHashes:["2".repeat(64),"3".repeat(64)],distance:.02,margin:.10,externalAiUsed:false,notACertifiedVolume:true,
  }};
 }
 it.each(["chico","mediano","pint","litro"])("accepts local calibrated %s without creating a delivery",size=>{
  const p=parse(envelope([sized(size)]));expect(p.observations[0].size).toBe(size);expect(p.observations[0].physicalDeliveryConfirmed).toBe(false);
 });
 it("computes size breakdown from stored classified records",()=>{const a=sized("pint"),b=withProof();b.sourceEventId+="two";b.observationId=hashText(DEVICE+"/handoff/"+b.sourceEventId);
  const summary=summarizeLocalLedger(parse(envelope([a,b])),new Date().toISOString());expect(summary.sizeBreakdown).toEqual({chico:0,mediano:0,pint:1,litro:0,unknown:1});expect(summary.manualOrSalesCountsUsed).toBe(false);
 });
 it("does not accept a size without the original image proof",()=>{const o=sized();o.sameFrameEvidence=null;expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects a model estimate about a different image",()=>{const o=sized();o.sizeAssessment.imageSha256="f".repeat(64);expect(()=>parse(envelope([o]))).toThrow("size_calibration_provenance_required");});
 it("rejects mismatched class and assessment",()=>{const o=sized();o.sizeAssessment.size="litro";expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects copied references masquerading as independent support",()=>{const o=sized();o.sizeAssessment.referenceImageHashes=["2".repeat(64),"2".repeat(64)];expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects external model output labelled local",()=>{const o=sized();o.sizeAssessment.externalAiUsed=true;expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects ambiguous or out-of-radius assignments",()=>{const o=sized();o.sizeAssessment.margin=.001;expect(()=>parse(envelope([o]))).toThrow();o.sizeAssessment.margin=.1;o.sizeAssessment.distance=.8;expect(()=>parse(envelope([o]))).toThrow();});
 it("supports an audited size revision without changing source identity",()=>{const old=withProof();expect(compareRevision(storedLedger(parse(envelope([old])),1),parse(envelope([sized()],2,2)))).toBe("update");});
 it("cannot classify a detector-rejected observation",()=>{const o=sized();o.verification="detector_rejected";o.sourceFalsePositive=true;expect(()=>parse(envelope([o]))).toThrow();});
 it("does not attach classified provenance to an unknown size",()=>{const o=sized();o.size="unknown";expect(()=>parse(envelope([o]))).toThrow("unknown_size_provenance_conflict");});
});


describe("owner-confirmed reference annotations are not predictions",()=>{
 function reviewed(label="chico") {
  const o=withProof();return {...o,size:label==="not_cup"?"unknown":label,sizeBasis:"owner_confirmed_reference",ownerSizeReview:{
   protocol:"ojala_owner_size_review_v1",annotationSha256:"1".repeat(64),manifestSha256:"2".repeat(64),sampleId:"3".repeat(64),
   sourceEventId:o.sourceEventId,imageSha256:o.sameFrameEvidence.imageSha256,label,labelSource:"owner_confirmed_capacity",confirmedAt:"2026-01-21T00:00:00Z",targetBox:o.sameFrameEvidence.targetBox,
   binding:{deviceId:DEVICE,cameraName:"handoff",zoneSha256:o.sameFrameEvidence.sourceZoneSha256,detectorModelSha256:o.detectorModelSha256},
  }};
 }
 it.each(["chico","mediano","pint","litro"])("stores the exact owner %s label separately from estimates",label=>{
  const p=parse(envelope([reviewed(label)]));const s=summarizeLocalLedger(p,new Date().toISOString());expect(s.ownerConfirmedSizeTargets).toBe(1);expect(s.automaticallyEstimatedSizeTargets).toBe(0);expect(s.records[0].ownerConfirmedSize).toBe(true);expect(s.uniquePhysicalDeliveries).toBeNull();
 });
 it("excludes owner-marked noncups without deleting detector history",()=>{
  const p=parse(envelope([reviewed("not_cup")]));const s=summarizeLocalLedger(p,new Date().toISOString());expect(s.detectedTracks).toBe(1);expect(s.rawLocallyVerifiedTargets).toBe(1);expect(s.locallyVerifiedTargets).toBe(0);expect(s.ownerExcludedTargets).toBe(1);expect(s.sizeBreakdown.unknown).toBe(0);expect(p.observations[0].sourceFalsePositive).toBe(false);
 });
 it("rejects a size different from what the owner confirmed",()=>{const o=reviewed();o.size="litro";expect(()=>parse(envelope([o]))).toThrow("owner_size_review_scope_mismatch");});
 it("rejects copied owner review on another image",()=>{const o=reviewed();o.ownerSizeReview.imageSha256="f".repeat(64);expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects another source event",()=>{const o=reviewed();o.ownerSizeReview.sourceEventId="another-event";expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects another device",()=>{const o=reviewed();o.ownerSizeReview.binding.deviceId="00000000-0000-4000-8000-000000000002";expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects changed detector or zone",()=>{const o=reviewed();o.ownerSizeReview.binding.zoneSha256="f".repeat(64);expect(()=>parse(envelope([o]))).toThrow();o.ownerSizeReview.binding.zoneSha256=o.sameFrameEvidence.sourceZoneSha256;o.ownerSizeReview.binding.detectorModelSha256="e".repeat(64);expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects different crop of same image",()=>{const o=reviewed();o.ownerSizeReview.targetBox=[.1,.2,.1,.1];expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects missing original image proof",()=>{const o=reviewed();o.sameFrameEvidence=null;expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects future confirmation timestamp",()=>{const o=reviewed();o.ownerSizeReview.confirmedAt="2099-01-01T00:00:00Z";expect(()=>parse(envelope([o]))).toThrow();});
 it("rejects AI estimates labelled owner confirmed",()=>{const o=reviewed();o.ownerSizeReview.labelSource="ai_estimate";expect(()=>parse(envelope([o]))).toThrow();});
 it("updates annotation without adding a detection or a sale",()=>{const before=parse(envelope([withProof()]));const after=parse(envelope([reviewed()],2,2));expect(compareRevision(storedLedger(before,1),after)).toBe("update");expect(after.observations).toHaveLength(1);expect(after.observations[0].salesCreated).toBe(false);});
 it("keeps known owner size with detector rejection but does not count it",()=>{const o=reviewed();o.sourceFalsePositive=true;o.verification="detector_rejected";const s=summarizeLocalLedger(parse(envelope([o])),new Date().toISOString());expect(s.sizeBreakdown.chico).toBe(0);expect(s.rejectedByDetector).toBe(1);});
});

describe("explicit provisional capacity template provenance",()=>{
 function provisional(size="chico") {const o=withProof();return {...o,size,sizeBasis:"local_reference_estimate",sizeAssessment:{size,status:"classified",reason:"matched_owner_labeled_local_references",basis:"local_reference_estimate",modelSha256:"1".repeat(64),classifierVersion:"ojala_body_templates_v1",imageSha256:o.sameFrameEvidence.imageSha256,referenceImageHashes:["2".repeat(64)],distance:.1,margin:.08,externalAiUsed:false,notACertifiedVolume:true,provisional:true,generalizationValidated:false,referenceImages:5,referenceScenes:5,validationLevel:"calibration_examples_only",annotationSha256:"3".repeat(64),extractor:"bottom_body_hog_070",referenceObservationId:"4".repeat(64),referenceSourceEventId:"1768940000.123456-reference",referenceBusinessDate:DAY,referenceOwnerLabel:size,referenceAnnotationSha256:"3".repeat(64)}};}
 it.each(["chico","mediano","pint","litro"])("accepts %s only as an explicit provisional local estimate",size=>{const p=parse(envelope([provisional(size)]));const summary=summarizeLocalLedger(p,new Date().toISOString());expect(summary.sizeBreakdown[size as keyof typeof summary.sizeBreakdown]).toBe(1);expect(summary.provisionalSizeTargets).toBe(1);expect(summary.uniquePhysicalDeliveries).toBeNull();expect(summary.records[0].sizeProvisional).toBe(true);});
 it("does not accept provisional estimates disguised as validated",()=>{const o=provisional();o.sizeAssessment.provisional=false;expect(()=>parse(envelope([o]))).toThrow();});
 it("does not accept measured-volume claim",()=>{const o=provisional();o.sizeAssessment.notACertifiedVolume=false;expect(()=>parse(envelope([o]))).toThrow();});
 it("does not accept generative output",()=>{const o=provisional();o.sizeAssessment.externalAiUsed=true;expect(()=>parse(envelope([o]))).toThrow();});
 it("requires one actual supporting reference, not duplicated references",()=>{const o=provisional();o.sizeAssessment.referenceImageHashes=[];expect(()=>parse(envelope([o]))).toThrow();});
 it("requires proof of the same exact image",()=>{const o=provisional();o.sizeAssessment.imageSha256="f".repeat(64);expect(()=>parse(envelope([o]))).toThrow();});
 it("requires same local evidence and class",()=>{const o=provisional();o.sizeAssessment.size="litro";expect(()=>parse(envelope([o]))).toThrow();});
 it("limits single-reference output to a close template",()=>{const o=provisional("pint");Object.assign(o.sizeAssessment,{referenceImages:1,referenceScenes:1,validationLevel:"single_reference_only",distance:.121});expect(()=>parse(envelope([o]))).toThrow();o.sizeAssessment.distance=.10;expect(()=>parse(envelope([o]))).not.toThrow();});
 it("rejects impossible scene counts",()=>{const o=provisional();o.sizeAssessment.referenceScenes=6;expect(()=>parse(envelope([o]))).toThrow();});
 it("does not lower global ambiguity margin",()=>{const o=provisional();o.sizeAssessment.margin=.039;expect(()=>parse(envelope([o]))).toThrow();});
 it("keeps original event identity during size enrichment",()=>{const old=withProof();expect(compareRevision(storedLedger(parse(envelope([old])),1),parse(envelope([provisional()],2,2)))).toBe("update");});
 it("preserves original photo and never creates sales",()=>{const o=provisional();const result=parse(envelope([o])).observations[0];expect(result.sameFrameEvidence!.imageSha256).toBe(o.sameFrameEvidence.imageSha256);expect(result.salesCreated).toBe(false);expect(result.physicalDeliveryConfirmed).toBe(false);});
});
