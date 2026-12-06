import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nativeLedgerCasPutUrl, PlatformLocalLedgerStore, LedgerConflict } from "./localCupLedgerStorage";
const fixture=vi.hoisted(()=>({forgeApiUrl:"https://forge.fixture.invalid",forgeApiKey:"fixture-only-not-a-secret"}));
vi.mock("./_core/env",()=>({ENV:fixture}));
vi.mock("./storage",()=>({storageGetSignedUrl:()=>{throw Error("real_storage_forbidden_fixture");}}));
const key="local-cup-ledger/v1/store-1/00000000-0000-4000-8000-000000000001/2026-07-18.json";
function signed(host="fixture-bucket.s3.us-west-2.amazonaws.com") {
  const u=new URL(`https://${host}/fixture/ledger.json`);
  u.searchParams.set("X-Amz-Algorithm","AWS4-HMAC-SHA256");
  u.searchParams.set("X-Amz-Credential","FIXTURE/20261206/us-west-2/s3/aws4_request");
  u.searchParams.set("X-Amz-SignedHeaders","host");u.searchParams.set("X-Amz-Date","20261206T010000Z");
  u.searchParams.set("X-Amz-Expires","300");u.searchParams.set("X-Amz-Signature","a".repeat(64));return u.toString();
}
beforeEach(()=>vi.stubGlobal("fetch",vi.fn(()=>{throw Error("unmocked_fetch_forbidden_fixture");})));
afterEach(()=>vi.unstubAllGlobals());
describe("native ledger CAS origin enforcement, entirely mocked HTTP",()=>{
  it.each(["fixture-bucket.s3.us-west-2.amazonaws.com","fixture-bucket.s3.amazonaws.com","s3.us-west-2.amazonaws.com","fixture-bucket.s3-us-west-2.amazonaws.com"])("accepts only documented direct S3 endpoint shape %s",host=>{
    expect(nativeLedgerCasPutUrl(signed(host)).toString()).toBe(signed(host));
  });
  it.each(["d36hbw14aib5lz.cloudfront.net","execute-api.us-west-2.amazonaws.com","fixture.lambda-url.us-west-2.on.aws","s3.amazonaws.com.evil.invalid"])("rejects proxy/non-S3 destination %s before object PUT",async host=>{
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({url:signed(host)}),{status:200}));
    await expect(new PlatformLocalLedgerStore().compareAndPut(key,"fixture",'"old"')).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1); // only synthetic presign fetch.
  });
  it.each(["X-Amz-Algorithm","X-Amz-Credential","X-Amz-SignedHeaders","X-Amz-Signature"])("rejects missing SigV4 field %s",field=>{
    const u=new URL(signed());u.searchParams.delete(field);expect(()=>nativeLedgerCasPutUrl(u.toString())).toThrow("destination_unavailable");
  });
  it("dispatches If-Match known ETag at S3; requires HTTP200 and strong PUT ETag ACK",async()=>{
    const u=signed();vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({url:u}),{status:200}))
      .mockResolvedValueOnce(new Response("",{status:200,headers:{etag:'"new"'}}));
    await new PlatformLocalLedgerStore().compareAndPut(key,"exact bytes",'"old"');
    expect(String(vi.mocked(fetch).mock.calls[1][0])).toBe(u);
    expect(vi.mocked(fetch).mock.calls[1][1]).toMatchObject({method:"PUT",body:"exact bytes",redirect:"error",headers:{"If-Match":'"old"'}});
  });
  it.each([{}, {etag:'W/"weak"'}])("missing/weak PUT ACK ETag never grants fence permission",async headers=>{
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({url:signed()}),{status:200}))
      .mockResolvedValueOnce(new Response("",{status:200,headers}));
    await expect(new PlatformLocalLedgerStore().compareAndPut(key,"fixture",'"old"')).rejects.toThrow("ack_unconfirmed");
  });
  it.each([409,412])("origin status %s is conflict, never SQL authorization",async status=>{
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({url:signed()}),{status:200}))
      .mockResolvedValueOnce(new Response("",{status}));
    await expect(new PlatformLocalLedgerStore().compareAndPut(key,"fixture",'"old"')).rejects.toBeInstanceOf(LedgerConflict);
  });
  it("PUT timeout remains uncertain; no auto retry",async()=>{
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({url:signed()}),{status:200})).mockRejectedValueOnce(Error("timeout"));
    await expect(new PlatformLocalLedgerStore().compareAndPut(key,"fixture",'"old"')).rejects.toThrow("timeout");expect(fetch).toHaveBeenCalledTimes(2);
  });
  it("weak input ETag rejects before any presign/PUT",async()=>{
    await expect(new PlatformLocalLedgerStore().compareAndPut(key,"fixture",'W/"old"')).rejects.toThrow("invalid_ledger_storage_etag");expect(fetch).not.toHaveBeenCalled();
  });
});
