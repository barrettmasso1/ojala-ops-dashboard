import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
const state=vi.hoisted(()=>({query:{} as any}));
vi.mock("@/lib/trpc",()=>({trpc:{dashboard:{visibleCupReadings:{useQuery:()=>state.query}}}}));
import { VisibleCupReadingsPanel } from "../components/VisibleCupReadingsPanel";
const day="2026-01-20";
const record=(id:string,n:number,labels:string[])=>({id,observedAt:"2026-01-20T23:00:00Z",receivedAt:"2026-01-21T02:00:00Z",visibleCups:n,labels});
const render=()=>renderToStaticMarkup(React.createElement(VisibleCupReadingsPanel,{businessDate:day,timeZone:"America/Mazatlan"}));
beforeEach(()=>{const latest=record("b",2,["pint","sin etiqueta"]);state.query={data:{businessDate:day,records:[record("a",0,[]),latest],latest,lastReadAt:"2026-01-21T02:01:00Z"},error:null,isLoading:false};});
describe("visible cup snapshots remain separate",()=>{
 it("shows two readings without adding snapshots to physical counts",()=>{const html=render();expect(html).toContain("2 lecturas recibidas");expect(html).toContain("no se suman lecturas");expect(html).toContain("No sustituye las detecciones del inbox");expect(html).toContain("Sin clasificar");expect(html).toContain("pint");expect(html).toContain("0</td>");});
 it("repeated rendering has the same two rows",()=>{const a=render();expect(render()).toBe(a);expect(a.match(/class="border-t/g)).toHaveLength(2);});
 it("no data is not zero",()=>{state.query.data=null;expect(render()).toContain("No significa cero copas");expect(render()).not.toContain("0</td>");});
 it("rejects the previous date rather than mixing scenes",()=>{state.query.data.businessDate="2026-01-19";expect(render()).not.toContain("2 lecturas recibidas");});
 it("loading and failed reads stay explicit",()=>{state.query.data=null;state.query.isLoading=true;expect(render()).toContain("Consultando lecturas visibles");state.query.isLoading=false;state.query.error=Error("offline");expect(render()).toContain("No se pudo verificar");});
 it("keeps last same-day data on error without claiming current confirmation",()=>{state.query.error=Error("offline");const html=render();expect(html).toContain("Consulta actual sin confirmar");expect(html).toContain("2 lecturas recibidas");});
 it("uses local scene, receipt and read hours separately",()=>{const html=render();expect(html).toContain("Última lectura del servidor");expect(html).toContain("Última escena");expect(html).toContain("America/Mazatlan");expect(html).toContain("Hora de escena");expect(html).toContain("Recepción");});
});
