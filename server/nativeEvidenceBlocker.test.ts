import {describe,it,expect} from "vitest";
import {createHash} from "node:crypto";
import type {PersistedHandoffRow} from "./handoffDurableReceipt";
import {nativeEvidenceZoneBlocker} from "./nativeEvidenceBlocker";
const points=[{x:.1,y:.2},{x:.8,y:.2},{x:.8,y:.9}];
function row():PersistedHandoffRow{
 const capture={schema_version:3,camera:"handoff",cup_zone:"handoff_zone",cup_event_id:"fixture-native-photo-01",
 captured_at_utc:"2026-12-03T23:00:00.000Z",image_sha256:"a".repeat(64),zone_geometry:points,
 zone_config_sha256:createHash("sha256").update(JSON.stringify(points)).digest("hex"),
 image_dimensions:{width:2304,height:1296}};
 return {id:1,storeId:1,businessDate:"2026-12-03",cameraName:"handoff",cupEventId:capture.cup_event_id,
 imageSha256:capture.image_sha256,imageKey:"private.jpg",capturedAt:new Date(capture.captured_at_utc),
 receivedAt:new Date("2026-12-03T23:01:00.000Z"),captureMetadataJson:JSON.stringify(capture),
 evidenceOrigin:"verified_snapshot",analysisStatus:"pending_review",analysisAttempts:0,
 sourceDetail:"native_local_cv_only_v1:"+"b".repeat(64),zoneId:1,zoneGeometryVersion:1,zoneGeometryJson:JSON.stringify(points)};
}
describe("native geometry blockers never constitute an approval",()=>{
 it("coherent geometry has no blocker",()=>expect(nativeEvidenceZoneBlocker(row())).toBeNull());
 it("missing configured snapshot is explicit",()=>expect(nativeEvidenceZoneBlocker({...row(),zoneId:null})).toMatchObject({reason:"awaiting_zone_configuration",retryable:false}));
 it("different server geometry is blocked without adopting the client polygon",()=>{
  const before={...row(),zoneGeometryJson:JSON.stringify([{x:.2,y:.2},{x:.8,y:.2},{x:.8,y:.9}])};
  const saved=structuredClone(before);
  expect(nativeEvidenceZoneBlocker(before)).toMatchObject({reason:"zone_metadata_mismatch",actionRequired:"authenticated_store_zone_review",retryable:false});
  expect(before).toEqual(saved);
 });
 it("an incoherent capture hash stays blocked",()=>{
  const r=row();const capture=JSON.parse(r.captureMetadataJson!);capture.zone_config_sha256="c".repeat(64);r.captureMetadataJson=JSON.stringify(capture);
  expect(nativeEvidenceZoneBlocker(r)?.reason).toBe("zone_metadata_mismatch");
 });
 it("malformed stored polygon returns only an allowlisted reason",()=>{
  const issue=nativeEvidenceZoneBlocker({...row(),zoneGeometryJson:"secret_fixture_do_not_echo"});
  expect(issue?.reason).toBe("stored_zone_metadata_invalid");
  expect(JSON.stringify(issue)).not.toContain("secret_fixture_do_not_echo");
 });
 it("malformed stored metadata never leaks exception detail",()=>expect(nativeEvidenceZoneBlocker({...row(),captureMetadataJson:"not-json"})?.reason).toBe("stored_zone_metadata_invalid"));
 it.each(["approved_by_ai","approved_by_manager","discarded_by_manager"])("terminal %s is not reclassified",analysisStatus=>expect(nativeEvidenceZoneBlocker({...row(),analysisStatus,zoneGeometryJson:"[]"})).toBeNull());
 it("a pending row with a human reviewer is never made eligible here",()=>expect(nativeEvidenceZoneBlocker({...row(),reviewedByUserId:99,zoneGeometryJson:"[]"})).toBeNull());
 it("a pending row with a human timestamp is never made eligible here",()=>expect(nativeEvidenceZoneBlocker({...row(),reviewedAt:new Date(),zoneGeometryJson:"[]"})).toBeNull());
});
