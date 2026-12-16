import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {describe,it,expect,vi,beforeEach} from "vitest";
import {readFileSync} from "node:fs";
import {cameraReceptionStatus,cameraReceptionDiagnosticLabel,receptionView} from "../lib/cameraReceptionPresentation";
const state=vi.hoisted(()=>({query:{} as any,glass:{} as any,visible:{} as any}));
vi.mock("@/lib/trpc",()=>({trpc:{dashboard:{localCupLedger:{useQuery:()=>state.query},glassObservations:{useQuery:()=>state.glass},visibleCupReadings:{useQuery:()=>state.visible}}}}));
import {LocalCupLedgerPanel} from "../components/LocalCupLedgerPanel";
const day="2026-10-23";
function fixture(){return {businessDate:day,detectedTracks:28,locallyVerifiedTargets:9,withoutSameFrameEvidence:11,
 ownerExcludedTargets:8,ownerConfirmedSizeTargets:6,automaticallyEstimatedSizeTargets:0,
 sizeBreakdown:{chico:2,mediano:4,pint:0,litro:0,unknown:3},provisionalSizeTargets:0,receivedAt:"2026-10-24T03:11:58Z",sequence:19,potentialRepeatedTracks:2,records:[]};}
function render(timeZone?:string){return renderToStaticMarkup(React.createElement(LocalCupLedgerPanel,{businessDate:day,timeZone}));}
 beforeEach(()=>{state.glass={};state.query={data:fixture(),dataUpdatedAt:Date.parse("2026-10-24T03:12:00Z"),isLoading:false,error:null};});
describe("one authoritative camera size view",()=>{
 it("renders stored values without a manual closing or cloud photo",()=>{const html=render();expect(html).toContain("Registro recibido");expect(html).toContain("6 observaciones con tama");expect(html).toContain("2</td>");expect(html).toContain("4</td>");});
 it("renders confirmed glass trials independently of a missing Frigate row",()=>{
  state.query.data=null;
  state.glass.data={businessDate:day,deviceId:"38395f07-90c9-4ab4-a47e-a8881a3498fb",availability:"available",total:2,records:[
   {eventId:"glass-a",size:"chico",observedAt:"2026-10-23T20:00:00Z",calibration:true},
   {eventId:"glass-b",size:"mediano",observedAt:"2026-10-23T20:01:00Z",calibration:true}]};
  const html=render();
  expect(html).toContain("Copas de vidrio junto a la vitrina");
  expect(html).toContain("Chico</td>");
  expect(html).toContain("Mediano</td>");
  expect(html.match(/Prueba confirmada/g)).toHaveLength(2);
 });
 it("shows server read time separately from receipt, without relabeling client cache time",()=>{const html=render();expect(html).toContain("Última lectura: No informada por el servidor");expect(html).toContain("Última recepción:");expect(html).not.toContain("Última consulta exitosa");expect(html).toContain("Consulta automática cada segundo");expect(html).toContain("La detección y el envío dependen de Beelink");});
 it("does not claim missing categories are waiting for transport",()=>{const html=render();expect(html).toContain("Sin asignaci");expect(html).not.toContain("Pint</td><td class=\"p-2\">Pendiente");});
 it("separates exclusions and missing same-scene evidence",()=>{const html=render();expect(html).toContain("Excluidos por tu revisi");expect(html).toContain("Sin evidencia de la misma escena");});
 it("never turns missing data into a zero",()=>{state.query.data=null;const html=render();expect(html).toContain("Sin registro de detecciones recibido");expect(html).not.toContain("Registro recibido</span>");});
 it("never reuses yesterday's rows for today",()=>{state.query.data.businessDate="2026-10-22";expect(render()).toContain("otra fecha");expect(render()).not.toContain("2</td>");});
 it("retains same-day last data on transient query error with an explicit warning",()=>{state.query.error=new Error("network");const html=render();expect(html).toContain("consulta actual sin confirmar");expect(html).toContain("2</td>");expect(html).toContain('role="alert"');});
 it("error without any data is not an empty received ledger",()=>{state.query.data=null;state.query.error=new Error("network");expect(render()).toContain("No se pudo verificar");});
 it("date mismatch is not revived by an error",()=>{state.query.data.businessDate="2026-10-22";state.query.error=new Error("network");expect(render()).not.toContain("2</td>");});
 it("does not discard same-day data merely during refetch",()=>{state.query.isLoading=true;expect(render()).toContain("2</td>");});
 it("loading without data is explicit",()=>{state.query.data=undefined;state.query.isLoading=true;expect(render()).toContain("Consultando");});
 it("real stored zeros remain numeric",()=>{Object.assign(state.query.data,{detectedTracks:0,locallyVerifiedTargets:0,withoutSameFrameEvidence:0,ownerExcludedTargets:0,ownerConfirmedSizeTargets:0,sizeBreakdown:{chico:0,mediano:0,pint:0,litro:0,unknown:0}});expect(render()).toContain("0</td>");expect(receptionView(state.query.data,day).state).toBe("received");});
 it.each([NaN,-1,1.5,Infinity])("rejects corrupt counts %s",n=>{state.query.data.detectedTracks=n;expect(receptionView(state.query.data,day).state).toBe("invalid");});
 it("rejects mismatching assigned totals",()=>{state.query.data.sizeBreakdown.chico=20;expect(receptionView(state.query.data,day).state).toBe("invalid");});
 it("rejects inconsistent owner versus automatic assignments",()=>{state.query.data.ownerConfirmedSizeTargets=5;expect(receptionView(state.query.data,day).state).toBe("invalid");});
 it("never creates certified unique deliveries",()=>{expect(receptionView(fixture(),day)).toMatchObject({uniqueDeliveryCount:null,manualValuesUsed:false});});
 it("all five categories remain visible",()=>{const html=render();for(const x of ["Chico (4 oz)","Mediano (8 oz)","Pint","Litro","Sin clasificar"])expect(html).toContain(x);});
 it("renders a provisional count and a provisional observation row without relabeling it as a generic local estimate",()=>{
  Object.assign(state.query.data,{provisionalSizeTargets:1,records:[{id:"r1",sourceEventId:"fixture-provisional",startedAt:"2026-10-23T23:00:00Z",verification:"same_frame_local_cv",ownerExcluded:false,possibleRepeatOf:[],size:"pint",ownerConfirmedSize:false,sizeProvisional:true}]});
  const html=render(),start=html.indexOf("fixture-provisional"),row=html.slice(start,html.indexOf("</tr>",start));expect(html).toContain("De ellas, provisionales: 1");expect(row).toContain("estimación provisional");expect(row).not.toContain("estimación local");
 });
 it("old photo sizes are labelled as archive and stay separate",()=>{const s=readFileSync(new URL("../components/CameraSizeBreakdown.tsx",import.meta.url),"utf8");expect(s).toContain("Archivo de etiquetas");expect(s).not.toContain("Cámara: desglose automático por tamaño");});
 it("legacy photo table cannot replace the native table on overview",()=>{const s=readFileSync(new URL("../pages/ManagerDashboard.tsx",import.meta.url),"utf8");const start=s.indexOf('aria-label="Archivo independiente');const legacy=s.indexOf('<CameraSizeBreakdown');expect(start).toBeGreaterThan(0);expect(legacy).toBeGreaterThan(start);expect(s.slice(start,legacy)).toContain('<summary');expect(s.match(/<LocalCupLedgerPanel /g)).toHaveLength(1);});
});

describe("latest inbox source and server read presentation",()=>{
 const lastReadAt="2026-10-24T04:42:10.123Z";
 const digest="a".repeat(64);
 function nativeFixture(){return {...fixture(),source:"native_evidence_inbox",sourceAuthority:"ingestion_only",
  inboxAvailability:"received",lastReadAt,documentSha256:digest};}
 function timestamp(value:string,timeZone:string){return new Date(value).toLocaleString("es-MX",{timeZone,hourCycle:"h23"});}
 it("labels confirmed native inbox with ingestion-only authority, preserving stored observations",()=>{
  state.query.data=nativeFixture();
  const html=render();
  expect(html).toContain("Registro recibido · último inbox confirmado");
  expect(html).toContain("Origen: inbox nativo (native_evidence_inbox)");
  expect(html).toContain("solo recepción (ingestion_only); no validación ni aprobación");
  expect(html).toContain("Registro versión 19");expect(html).toContain(`Documento SHA-256: ${digest}`);
  expect(html).toContain("6 observaciones con tamaño asignado");expect(html).toContain("3 observaciones utilizables sin tamaño identificado");
  expect(html).toContain("Las observaciones no son copas físicas únicas ni ventas");
  expect(html).not.toContain("sin confirmación del último inbox");
 });
 it("keeps old DTO fixtures readable without inventing inbox confirmation or server read time",()=>{
  const html=render();
  expect(html).toContain("Origen: registro legacy");expect(html).toContain("sin confirmación del último inbox");
  expect(html).toContain("Última lectura: No informada por el servidor");expect(html).toContain("2</td>");
  expect(html).not.toContain("Registro recibido · último inbox confirmado");
 });
 it("labels legacy fallback with unavailable inbox as not a latest inbox confirmation",()=>{
  state.query.data={...fixture(),source:"legacy",sourceAuthority:"native_ledger",inboxAvailability:"unavailable",lastReadAt};
  const html=render();
  expect(html).toContain("Origen: registro legacy");expect(html).toContain("ledger nativo (native_ledger)");
  expect(html).toContain("Inbox no disponible: no se pudo confirmar el último inbox");
  expect(html).toContain("Estos datos no son una lectura confirmada del último inbox");
  expect(html).toContain("sin confirmación del último inbox");expect(html).toContain("2</td>");
  expect(html).not.toContain("Registro recibido · último inbox confirmado");expect(html).not.toContain("Consultando el registro local");
 });
 it("distinguishes verified absence from unreadable inbox without replacing fallback counts with zero",()=>{
  state.query.data={...fixture(),source:"legacy",sourceAuthority:"native_ledger",inboxAvailability:"absent",lastReadAt};
  const html=render();
  expect(html).toContain("Sin índice de inbox confirmado para esta fecha");
  expect(html).toContain("no prueba ausencia de revisiones ni significa cero observaciones");expect(html).toContain("4</td>");
  expect(html).not.toContain("Inbox no disponible");expect(html).not.toContain("Registro recibido · último inbox confirmado");
 });
 it.each([undefined,"native_ledger"])("does not promote incomplete inbox authority %s to a confirmed latest receipt",sourceAuthority=>{
  state.query.data={...nativeFixture(),sourceAuthority};
  expect(render()).toContain("sin confirmación del último inbox");
  expect(render()).not.toContain("Registro recibido · último inbox confirmado");
 });
 it.each([undefined,"absent","unavailable"])("does not promote inbox availability %s to a confirmed latest receipt",inboxAvailability=>{
  state.query.data={...nativeFixture(),inboxAvailability};
  expect(render()).toContain("sin confirmación del último inbox");
  expect(render()).not.toContain("Registro recibido · último inbox confirmado");
 });
 it.each(["America/Mazatlan","America/Los_Angeles"])("uses server UTC read and receivedAt in the supplied store zone %s, never capture or cache time",timeZone=>{
  state.query.data=nativeFixture();
  const captureAt="2026-10-24T01:05:07Z";
  state.query.data.records=[{id:"r-unknown",sourceEventId:"event-unknown",startedAt:captureAt,
   verification:"same_frame_local_cv",ownerExcluded:false,possibleRepeatOf:[],size:"unknown",ownerConfirmedSize:false,sizeProvisional:false}];
  const html=render(timeZone);
  expect(html).toContain(`Última lectura: ${timestamp(lastReadAt,timeZone)}`);
  expect(html).toContain(`Última recepción: ${timestamp(state.query.data.receivedAt,timeZone)}`);
  expect(html).not.toContain(`Última lectura: ${timestamp(new Date(state.query.dataUpdatedAt).toISOString(),timeZone)}`);
  expect(html).not.toContain(`Última recepción: ${timestamp(captureAt,timeZone)}`);
  expect(html).toContain(`· ${timeZone}. Registro versión 19`);
  expect(html).toContain("Captura / inicio del seguimiento");expect(html).toContain("La recepción no es la hora de captura");
  expect(html).toContain(new Date(captureAt).toLocaleTimeString("es-MX",{timeZone,hourCycle:"h23"}));
 });
 it.each([undefined,null])("missing server read %s never falls back to dataUpdatedAt",lastReadAt=>{
  state.query.data={...nativeFixture(),lastReadAt};
  expect(render()).toContain("Última lectura: No informada por el servidor");
 });
 it.each(["not-a-time","2026-10-24T04:42:10",42])("invalid server UTC read %s stays unverified without discarding received observations",lastReadAt=>{
  state.query.data={...nativeFixture(),lastReadAt};
  const html=render();expect(html).toContain("Última lectura: No verificable");expect(html).toContain("2</td>");
  expect(html).not.toContain("Invalid Date");
 });
 it("keeps last server read and native data on a query error without claiming current latest confirmation",()=>{
  state.query.data=nativeFixture();state.query.error=new Error("network");
  const html=render();
  expect(html).toContain(`Última lectura: ${timestamp(lastReadAt,"America/Mazatlan")} (dato conservado; consulta actual sin confirmar)`);
  expect(html).toContain("Datos conservados; consulta actual sin confirmar");
  expect(html).toContain("no una lectura actualizada");expect(html).toContain("2</td>");
  expect(html).not.toContain("Registro recibido · último inbox confirmado");
 });
 it("keeps unknown evidence and repeat observations as reported, not deduplicated physical deliveries",()=>{
  state.query.data=nativeFixture();
  state.query.data.records=[{id:"r-unknown",sourceEventId:"source-unknown",startedAt:lastReadAt,
   verification:"same_frame_local_cv",ownerExcluded:false,possibleRepeatOf:["prior-track"],size:"unknown",ownerConfirmedSize:false,sizeProvisional:false}];
  const html=render();
  expect(html).toContain("Sin clasificar");expect(html).toContain("3 observaciones utilizables sin tamaño identificado");
  expect(html).toContain("Sin resultado del clasificador de tamaños recibido");expect(html).toContain("Posible repetición");
  expect(html).toContain("sin restarlos ni fusionarlos automáticamente");expect(html).toContain("Sin asignación confirmada");
  expect(receptionView(state.query.data,day)).toMatchObject({classified:6,unclassified:3,uniqueDeliveryCount:null});
 });
 it("shows two unknown detector-only rows independently from zero usable size observations",()=>{
  const record=(id:string)=>({id,sourceEventId:`source-${id}`,startedAt:lastReadAt,verification:"detector_track_only",ownerExcluded:false,possibleRepeatOf:[],size:"unknown",ownerConfirmedSize:false,sizeProvisional:false});
  state.query.data={...nativeFixture(),detectedTracks:2,locallyVerifiedTargets:0,withoutSameFrameEvidence:2,ownerExcludedTargets:0,
   ownerConfirmedSizeTargets:0,automaticallyEstimatedSizeTargets:0,potentialRepeatedTracks:0,
   sizeBreakdown:{chico:0,mediano:0,pint:0,litro:0,unknown:0},records:[record("a"),record("b")]};
  const first=render(),second=render();
  expect(first).toContain("2 detecciones sin tamaño asignado");expect(first).toContain("0 observaciones utilizables sin tamaño identificado");
  expect(first).toContain("Ver cada detección (2)");expect(first).toContain("Sin evidencia de la misma escena para clasificar tamaño");
  expect(first.match(/source-a/g)).toHaveLength(1);expect(first.match(/source-b/g)).toHaveLength(1);expect(second).toBe(first);
  expect(receptionView(state.query.data,day)).toMatchObject({uniqueDeliveryCount:null});
 });
});

describe("camera explicit read availability",()=>{
 const lastReadAt="2026-10-24T04:42:10.123Z";
 const denied={stage:"object_get",blockerCode:"ledger_storage_read_failed",upstreamStatus:403};
 const missing=(availability:"absent"|"unavailable")=>({availability,businessDate:day,deviceId:"device-fixture",lastReadAt});
 it("renders actual absence without passing a status DTO as a countable snapshot",()=>{
  state.query.data=missing("absent");
  const split=cameraReceptionStatus(state.query.data,day);
  expect(split.data).toBeNull();expect(receptionView(split.data,day).state).toBe("missing");
  const html=render();
  expect(html).toContain("Sin registro de detecciones recibido");expect(html).toContain("Ausencia confirmada en inbox y legacy");
  expect(html).toContain("Esto no significa cero copas");expect(html).toContain("Última lectura:");
  expect(html).not.toContain("Detecciones registradas");expect(html).not.toContain("Ver cada detección");
  expect(html).not.toContain('class="p-2">0</td>');expect(html).not.toContain("Registro recibido ·");
 });
 it("renders inbox403 plus legacy403 as unavailable, with safe causes and no ledger zeros",()=>{
  state.query.data={...missing("unavailable"),diagnostic:{inbox:denied,legacy:denied}};
  const split=cameraReceptionStatus(state.query.data,day);expect(split.data).toBeNull();
  const html=render();
  expect(html).toContain("Registro de cámara no disponible");expect(html).toContain("No es ausencia de detecciones ni significa cero copas");
  expect(html).toContain("Inbox: lectura del objeto; lectura rechazada o fallida; HTTP 403 (acceso denegado)");
  expect(html).toContain("Legacy: lectura del objeto; lectura rechazada o fallida; HTTP 403 (acceso denegado)");
  expect(html).toContain("Los holds y datos locales se conservan");expect(html).toContain("Intento de lectura; recepción no confirmada");
  expect(html).not.toContain("Sin registro de detecciones recibido");expect(html).not.toContain("Detecciones registradas");
  expect(html).not.toContain('class="p-2">0</td>');expect(html).not.toContain("Registro recibido ·");
 });
 it("shows legacy authorization versus inbox read failure and preserves hold diagnosis",()=>{
  state.query.data={...missing("unavailable"),diagnostic:{
   inbox:{stage:"object_fence",blockerCode:"native_rebind_ledger_fenced"},
   legacy:{stage:"presign_get",blockerCode:"storage_signed_url_request_failed",upstreamStatus:403}}};
  const html=render();expect(html).toContain("hold conservado; requiere conciliación");
  expect(html).toContain("Legacy: autorización de lectura; autorización de lectura fallida; HTTP 403");
 });
 it("renders available native DTO and unknown values exactly as received",()=>{
  state.query.data={...fixture(),availability:"available",source:"native_evidence_inbox",sourceAuthority:"ingestion_only",inboxAvailability:"received",lastReadAt};
  const html=render();expect(html).toContain("Registro recibido · último inbox confirmado");
  expect(html).toContain("3 observaciones utilizables sin tamaño identificado");expect(html).toContain("6 observaciones con tamaño asignado");
  expect(html).toContain("4</td>");expect(html).toContain("Sin clasificar");
 });
 it("shows available legacy fallback with original counts and original inbox denial, never latest",()=>{
  state.query.data={...fixture(),availability:"available",source:"legacy",sourceAuthority:"native_ledger",inboxAvailability:"unavailable",lastReadAt,diagnostic:{inbox:denied}};
  const html=render();expect(html).toContain("Inbox no disponible");expect(html).toContain("Causa observada: Inbox: lectura del objeto");
  expect(html).toContain("HTTP 403 (acceso denegado)");expect(html).toContain("4</td>");
  expect(html).not.toContain("Registro recibido · último inbox confirmado");
 });
 it("keeps available same-day DTO on transient query failure and never claims a current latest read",()=>{
  state.query.data={...fixture(),availability:"available",source:"native_evidence_inbox",sourceAuthority:"ingestion_only",inboxAvailability:"received",lastReadAt};
  state.query.error=Error("network");const html=render();
  expect(html).toContain("Datos conservados; consulta actual sin confirmar");expect(html).toContain("4</td>");
  expect(html).not.toContain("Registro recibido · último inbox confirmado");
 });
 it.each(["absent","unavailable"] as const)("does not mix another date's %s status",availability=>{
  state.query.data={...missing(availability),businessDate:"2026-10-22",diagnostic:{inbox:denied}};
  const html=render();expect(html).toContain("otra fecha");expect(html).not.toContain("Ausencia confirmada");
  expect(html).not.toContain("Causa observada");expect(html).not.toContain("HTTP 403");
 });
 it("never echoes arbitrary diagnostic strings, keys, signed URLs or unbounded statuses",()=>{
  state.query.data={...missing("unavailable"),diagnostic:{inbox:{stage:"https://private.invalid/?key=SECRET",blockerCode:"token=SECRET",upstreamStatus:999}}};
  const html=render();expect(html).toContain("etapa no identificada; causa no identificada");
  expect(html).not.toMatch(/SECRET|private\.invalid|token=|HTTP 999/);
  expect(cameraReceptionDiagnosticLabel({legacy:{stage:"constructor",blockerCode:"__proto__",upstreamStatus:403.5}})).toBe("Legacy: etapa no identificada; causa no identificada");
 });
});
