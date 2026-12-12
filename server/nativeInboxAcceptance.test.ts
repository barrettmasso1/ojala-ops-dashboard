import express from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import mysql from "mysql2/promise";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { appRouter } from "./routers";
import { fixtureNativeInboxInput, fixtureNativeZone } from "./testing/nativeInboxFixture";
import { createNativeInboxAnalysisDbDependencies, runNativeInboxAnalysisCycle } from "./nativeInboxAnalysisDb";
import { registerNativeInboxScheduled, resolveNativeInboxScheduleIdentity } from "./nativeInboxScheduled";
import { NATIVE_INBOX_SCHEDULE_PROTOCOL } from "./nativeInboxScheduleBinding";
import { hashFrigateApiKey } from "./storeCredentials";
import { classifyHandoffVisualResult } from "./handoffVisualAnalysis";
import { nativeInboxTaskFromRow } from "../shared/nativeInboxProcessing";
import * as dbFunctions from "./db";

vi.mock("./storage", async original => ({ ...(await original<typeof import("./storage")>()),
  storageGetSignedUrl: vi.fn(async (key: string) => `https://fixture.s3.us-east-1.amazonaws.com/${key}`) }));
const enabled = process.env.NATIVE_INBOX_ISOLATED_TEST === "1";
const realFetch = globalThis.fetch;
let server: Server, url: string, connection: mysql.Connection;
const objects = new Map<string, Buffer>(), uploads = new Map<string, number>(), requests: object[] = [];
let clock = new Date(), aAttempts = 0, legacyCalls = 0;
let inputA: ReturnType<typeof fixtureNativeInboxInput>, inputB: typeof inputA;
const fixtureEnv = { secret: "isolated-fixture-key-not-production", projectId: "isolated-fixture-project", oauthApiUrl: "https://fixture.invalid/" };
let ticket: string;
const digest = (v: Buffer) => createHash("sha256").update(v).digest("hex");
const signedPut = (key: string) => {
  const u = new URL(`https://fixture.s3.us-east-1.amazonaws.com/${key}`);
  Object.entries({ "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": "fixture/20260718/us-east-1/s3/aws4_request",
    "X-Amz-SignedHeaders": "host", "X-Amz-Expires": "300", "X-Amz-Date": "20260718T220300Z", "X-Amz-Signature": "f".repeat(64) }).forEach(([k,v]) => u.searchParams.set(k,v));
  return u.toString();
};
async function post(path: string, body: unknown, cookie?: string, dropAck = false) {
  try {
    const r = await realFetch(url + path, { method: "POST", headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}),
      ...(dropAck ? { "X-Fixture-Drop-Ack": "1" } : {}) }, body: JSON.stringify(body) });
    const data = await r.json(); requests.push({ path, http: r.status }); return { http: r.status, data };
  } catch (error) { requests.push({ path, http: null, ackLost: dropAck }); throw error; }
}
async function rows() { const [r] = await connection.query<mysql.RowDataPacket[]>("SELECT * FROM frigateHandoffVisualEvents ORDER BY id"); return r; }
const group = enabled ? describe : describe.skip;
group("isolated SQL/HTTP native inbox acceptance: no production bindings", () => {
  beforeAll(async () => {
    const dbUrl = new URL(process.env.DATABASE_URL ?? "");
    if (dbUrl.hostname !== "127.0.0.1" || dbUrl.port !== "3309" || !/^\/native_inbox_isolated(?:_\d+)?$/.test(dbUrl.pathname)) throw Error("refuse_nonisolated_database");
    connection = await mysql.createConnection({ host: "127.0.0.1", port: 3309, user: "root", database: dbUrl.pathname.slice(1) });
    for (const name of Object.keys(dbFunctions).filter(n => n.startsWith("finalize"))) {
      vi.spyOn(dbFunctions, name as keyof typeof dbFunctions).mockImplementation((() => {
        legacyCalls++; throw Error("legacy_finalization_forbidden_in_acceptance");
      }) as never);
    }
    const [before] = await connection.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM frigateHandoffVisualEvents");
    if (Number(before[0].n) !== 0) throw Error("refuse_nonempty_isolated_database");
    await connection.query("INSERT INTO stores(id,nombre,timezone) VALUES (1,'Isolated fixture','UTC') ON DUPLICATE KEY UPDATE id=id");
    await connection.query("INSERT INTO storeCredentials(storeId,storeCredentialType,storeCredentialVerifierFormat,credentialVerifier) VALUES(1,'frigate','sha256_v1',?)", [hashFrigateApiKey("fixture-machine-key-not-production")]);
    await connection.query("INSERT INTO frigateCameraZones(storeId,cameraName,zoneName,polygonJson,geometryVersion,isActive) VALUES(1,'handoff','handoff_zone',?,1,1)", [JSON.stringify(fixtureNativeZone)]);
    function jpeg(color: string) { return execFileSync("python3", ["-c", "from PIL import Image; import sys; Image.new('RGB',(1920,1080),sys.argv[1]).save(sys.stdout.buffer,format='JPEG')", color]); }
    inputA = fixtureNativeInboxInput("isolated-new-photo-A", jpeg("blue"));
    inputB = fixtureNativeInboxInput("isolated-new-photo-B", jpeg("green"));
    vi.stubGlobal("fetch", async (raw: string | URL | Request, init?: RequestInit) => {
      const u = new URL(raw instanceof Request ? raw.url : raw.toString()), method = init?.method ?? "GET";
      if (u.hostname === "127.0.0.1") return realFetch(raw, init);
      if (u.hostname === "fixture.invalid" && u.pathname.endsWith("GetUserInfoWithJwt")) return new Response(JSON.stringify({ openId: "cron_isolated", projectId: fixtureEnv.projectId, taskUid: "isolated-schedule" }));
      if (u.hostname === "fixture.invalid" && u.pathname === "/v1/storage/presign/put") return new Response(JSON.stringify({ url: signedPut(u.searchParams.get("path")!) }));
      if (u.hostname === "fixture.s3.us-east-1.amazonaws.com") {
        const key = decodeURIComponent(u.pathname.slice(1));
        if (method === "PUT") {
          expect(new Headers(init?.headers).get("If-None-Match")).toBe("*");
          if (objects.has(key)) return new Response("", { status: 412 });
          const value = Buffer.from(init?.body as Uint8Array); objects.set(key, value); uploads.set(key, (uploads.get(key) ?? 0) + 1);
          return new Response("", { status: 200, headers: { ETag: `"${digest(value)}"` } });
        }
        const value = objects.get(key); return value ? new Response(new Uint8Array(value), { headers: { ETag: `"${digest(value)}"`, "Content-Length": String(value.length) } }) : new Response("", { status: 404 });
      }
      throw Error("external_network_forbidden_in_isolated_test");
    });
    const deps = createNativeInboxAnalysisDbDependencies(); deps.now = () => clock;
    deps.analyze = vi.fn(async request => {
      const bytes = Buffer.from(request.imageUrl.split(",")[1], "base64");
      if (digest(bytes) === inputA.capture.image_sha256 && ++aAttempts === 1) throw Error("fixture_transient_model_error");
      const a = digest(bytes) === inputA.capture.image_sha256;
      return classifyHandoffVisualResult({ person_present: true, gelato_cup_present: true, cup_in_handoff_zone: true,
        visible_cup_count: 1, confidence: a ? "high" : "low", ambiguous: !a, discard_reason: "", review_reason: a ? "" : "fixture ambiguity",
        cup_descriptions: [{ size: a ? "chico" : "unknown", confidence: a ? "high" : "low", basis: a ? "printed_capacity" : "unknown", reason: a ? "fixture explicit printed capacity" : "" }] });
    });
    const app = express(); app.use(express.json({ limit: "10mb" }));
    // TEST SERVER ONLY: break transport when the genuine handler ends its response,
    // after SQL/image/task persistence. No dashboard or production middleware is used.
    app.use((req, res, next) => {
      if (req.headers["x-fixture-drop-ack"] === "1") res.end = (() => { res.socket?.destroy(); return res; }) as typeof res.end;
      next();
    });
    registerNativeInboxScheduled(app, { authenticate: t => resolveNativeInboxScheduleIdentity(t, fixtureEnv),
      readBinding: async taskUid => ({ protocol: NATIVE_INBOX_SCHEDULE_PROTOCOL, taskUid, projectId: fixtureEnv.projectId,
        scope: "explicit_new_inbox_tasks_active_stores_only", callbackPath: "/api/scheduled/native-inbox-analysis", createdAt: clock.toISOString() }),
      run: () => runNativeInboxAnalysisCycle({ dependencies: deps, now: () => clock }) });
    app.use("/api/trpc", createExpressMiddleware({ router: appRouter, createContext: ({ req, res }) => ({ req, res, user: null }) }));
    server = app.listen(0, "127.0.0.1"); await new Promise<void>(r => server.once("listening", r));
    const a = server.address(); if (!a || typeof a === "string") throw Error("fixture_server"); url = `http://127.0.0.1:${a.port}`;
    ticket = await new SignJWT({ openId: "cron_isolated", appId: fixtureEnv.projectId }).setProtectedHeader({ alg: "HS256" })
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600).sign(new TextEncoder().encode(fixtureEnv.secret));
  }, 30000);
  afterAll(async () => { vi.unstubAllGlobals(); if (server) await new Promise<void>(r => server.close(() => r())); if (connection) await connection.end(); });
  it("persists two photos once and processes without dashboard, including ACK loss and transient retry", async () => {
    await expect(post("/api/trpc/frigate.ingestLocalCupEvidence", { json: inputA }, undefined, true)).rejects.toThrow();
    expect(await rows()).toHaveLength(1); // Independent SQL read confirms persistence despite broken response.
    const b = await post("/api/trpc/frigate.ingestLocalCupEvidence", { json: inputB }); expect(b.http, JSON.stringify(b.data)).toBe(200);
    let saved = await rows(); expect(saved).toHaveLength(2); expect(objects.size).toBe(2);
    const identities = saved.map(r => ({ id: r.id, imageSha256: r.imageSha256, captureMetadataJson: r.captureMetadataJson,
      sourceDetail: r.sourceDetail, reviewedAt: r.reviewedAt, reviewNotes: r.reviewNotes, receivedAt: r.receivedAt }));
    clock = new Date();
    expect(saved.map(r => nativeInboxTaskFromRow(r as never)?.status)).toEqual(["received", "received"]);
    const cycle = await post("/api/scheduled/native-inbox-analysis", { storeId: 999, eventId: 1230061 }, `app_session_id=${ticket}`);
    expect(cycle.http, JSON.stringify(cycle.data)).toBe(200); expect(cycle.data.result.processed).toBe(2);
    saved = await rows(); expect(nativeInboxTaskFromRow(saved[0] as never)?.status).toBe("received");
    expect(nativeInboxTaskFromRow(saved[1] as never)?.status).toBe("requires_review");
    expect(JSON.parse(saved[1].analysisEvidenceJson).cupDescriptions[0].size).toBe("unknown");
    clock = new Date(clock.getTime() + 121000);
    const retry = await post("/api/scheduled/native-inbox-analysis", {}, `app_session_id=${ticket}`); expect(retry.http).toBe(200);
    expect(retry.data.result.processed, JSON.stringify(retry.data)).toBe(1);
    saved = await rows(); expect(nativeInboxTaskFromRow(saved[0] as never)?.status).toBe("validated");
    expect(JSON.parse(saved[0].analysisEvidenceJson).cupDescriptions[0].size).toBe("chico");
    expect(saved.map(r => ({ id: r.id, imageSha256: r.imageSha256, captureMetadataJson: r.captureMetadataJson,
      sourceDetail: r.sourceDetail, reviewedAt: r.reviewedAt, reviewNotes: r.reviewNotes, receivedAt: r.receivedAt }))).toEqual(identities);
    expect(legacyCalls).toBe(0);
    const before = saved.map(r => r.analysisEvidenceJson);
    for (let n = 0; n < 3; n++) { expect((await post("/api/trpc/frigate.ingestLocalCupEvidence", { json: inputA })).http).toBe(200); expect((await post("/api/trpc/frigate.ingestLocalCupEvidence", { json: inputB })).http).toBe(200); }
    expect((await rows()).map(r => r.analysisEvidenceJson)).toEqual(before); expect(objects.size).toBe(2);
    expect([...uploads.values()]).toEqual([1,1]); expect(await rows()).toHaveLength(2);
    const last = await post("/api/scheduled/native-inbox-analysis", {}, `app_session_id=${ticket}`); expect(last.data.result.selected).toBe(0);
    const [counts] = await connection.query<mysql.RowDataPacket[]>("SELECT COUNT(*) AS n FROM frigateCupCounts"); expect(Number(counts[0].n)).toBe(0);
    const evidence = { protocol: "ojala_native_inbox_isolated_acceptance_v1", origin: "isolated_loopback_HTTP_MariaDB",
      dashboardOpened: false, transportAckLostAfterPersistence: true, productionConnectionAvailable: false, realVisionAccuracyMeasured: false,
      photos: saved.map(r => ({ id: r.id, cupEventId: r.cupEventId, imageSha256: r.imageSha256, task: nativeInboxTaskFromRow(r as never)?.taskId,
        processingStatus: nativeInboxTaskFromRow(r as never)?.status, attempts: r.analysisAttempts, size: JSON.parse(r.analysisEvidenceJson).cupDescriptions?.[0]?.size,
        analysisStatus: r.analysisStatus, reviewedAt: r.reviewedAt, capturePreserved: r.captureMetadataJson === identities.find(i => i.id === r.id)?.captureMetadataJson })),
      photoRows: 2, objects: 2, uploadsPerPhoto: [...uploads.values()], requests, legacyFinalizationInvoked: legacyCalls,
      physicalCountRowsCreated: Number(counts[0].n), manualCount: null, posCount: null, physicalComparisonAvailable: false,
      dependencies: { actual: ["Express HTTP", "tRPC ingest handler", "machine credential hashing/SQL lookup", "Drizzle SQL reserve/attach/claim/commit/readback", "worker/task domain", "JPEG SHA", "scheduler JWT validation and introspection request shape"],
        simulated: ["private Forge/S3 transport with immutable object map", "model outputs/transient failure", "platform introspection", "durable schedule registration lookup"] } };
    if (process.env.NATIVE_INBOX_ACCEPTANCE_OUTPUT) writeFileSync(process.env.NATIVE_INBOX_ACCEPTANCE_OUTPUT, JSON.stringify(evidence, null, 2) + "\n");
  }, 30000);
});
