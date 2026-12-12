import { and, asc, eq, gt, isNotNull, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { frigateHandoffVisualEvents as events, frigateCameraZones, stores } from "../drizzle/schema";
import { NATIVE_INBOX_SOURCE_PREFIX, NATIVE_INBOX_TASK_PROTOCOL, nativeInboxTaskFromRow } from "../shared/nativeInboxProcessing";
import { getDb, getHandoffVisualEventById, getActiveHandoffCameraZone, getActiveStoreById } from "./db";
import { analyzeHandoffVisualImage } from "./handoffVisualAnalysis";
import { storageGetSignedUrl } from "./storage";
import { isNativeInboxAnalysisDue, nativeInboxEvidenceWithTask, processNativeInboxTask,
  type NativeInboxAnalysisDependencies, type NativeInboxAnalysisRow, MAX_NATIVE_INBOX_IMAGE_BYTES } from "./nativeInboxAnalysis";

type NativeInboxDb = NonNullable<Awaited<ReturnType<typeof getDb>>>;
type DbAccess = { getDb: () => Promise<NativeInboxDb | null>; readRow: NativeInboxAnalysisDependencies["readRow"] };
const defaultAccess: DbAccess = { getDb, readRow: getHandoffVisualEventById };
const positiveId = (id: number) => { if (!Number.isSafeInteger(id) || id < 1) throw Error("native_inbox_scope_invalid"); return id; };
function marker(): SQL {
  // CASE avoids evaluating JSON_EXTRACT on legacy malformed/non-JSON evidence.
  return sql`CASE WHEN JSON_VALID(${events.analysisEvidenceJson}) THEN
    JSON_UNQUOTE(JSON_EXTRACT(${events.analysisEvidenceJson}, '$.nativeInboxTask.protocol')) ELSE NULL END = ${NATIVE_INBOX_TASK_PROTOCOL}`;
}
function source(): SQL {
  return sql`BINARY LEFT(${events.sourceDetail}, ${NATIVE_INBOX_SOURCE_PREFIX.length}) = BINARY ${NATIVE_INBOX_SOURCE_PREFIX}`;
}
function exact(column: SQL | typeof events[keyof typeof events], value: unknown): SQL {
  // Compare identical text bytes in one encoding: a latin1 column and utf8mb4
  // parameter otherwise differ after a retry adds an accented Spanish reason.
  return value === null || value === undefined ? sql`${column} IS NULL`
    : sql`BINARY CONVERT(${column} USING utf8mb4) = BINARY CONVERT(${value} USING utf8mb4)`;
}

/** Complete immutable snapshot plus review/description CAS: do not overwrite any concurrent edit. */
function snapshot(row: NativeInboxAnalysisRow): SQL {
  return and(eq(events.id, positiveId(row.id)), eq(events.storeId, positiveId(row.storeId)),
    eq(events.analysisStatus, "pending_review"), source(), marker(), isNull(events.reviewedAt), isNull(events.reviewedByUserId),
    exact(events.imageKey, row.imageKey), exact(events.imageSha256, row.imageSha256), exact(events.imageMimeType, row.imageMimeType),
    exact(events.sourceDetail, row.sourceDetail), exact(events.captureMetadataJson, row.captureMetadataJson),
    exact(events.businessDate, row.businessDate), exact(events.cameraName, row.cameraName), exact(events.cupEventId, row.cupEventId),
    eq(events.capturedAt, row.capturedAt), exact(events.evidenceOrigin, row.evidenceOrigin),
    exact(events.analysisEvidenceJson, row.analysisEvidenceJson), exact(events.reviewNotes, row.reviewNotes),
    eq(events.analysisAttempts, row.analysisAttempts), exact(events.analysisLeaseToken, row.analysisLeaseToken),
    row.analysisLeaseUntil ? eq(events.analysisLeaseUntil, row.analysisLeaseUntil) : isNull(events.analysisLeaseUntil),
    row.nextRetryAt ? eq(events.nextRetryAt, row.nextRetryAt) : isNull(events.nextRetryAt))!;
}
function affected(result: unknown): boolean {
  const header = Array.isArray(result) ? result[0] : result;
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0) === 1;
}

export async function listDueNativeInboxAnalysis(limit = 2, now = new Date(), access = defaultAccess): Promise<NativeInboxAnalysisRow[]> {
  const db = await access.getDb();
  if (!db) throw Error("native_inbox_queue_unavailable");
  const max = Math.max(1, Math.min(2, Math.trunc(limit) || 2));
  return db.select().from(events).where(and(source(), marker(),
    sql`EXISTS (SELECT 1 FROM ${stores} WHERE ${stores.id} = ${events.storeId} AND ${stores.isActive} = 1)`,
    sql`CASE WHEN JSON_VALID(${events.analysisEvidenceJson}) THEN
      JSON_UNQUOTE(JSON_EXTRACT(${events.analysisEvidenceJson}, '$.nativeInboxTask.status')) ELSE NULL END IN ('received', 'in_validation')`,
    eq(events.analysisStatus, "pending_review"), isNull(events.reviewedAt), isNull(events.reviewedByUserId), isNotNull(events.imageKey),
    or(isNull(events.analysisLeaseUntil), lte(events.analysisLeaseUntil, now)),
    or(isNull(events.nextRetryAt), lte(events.nextRetryAt, now))))
    .orderBy(asc(events.receivedAt), asc(events.id)).limit(max);
}

export async function claimNativeInboxAnalysis(input: Parameters<NativeInboxAnalysisDependencies["claim"]>[0], access = defaultAccess) {
  const { expected, task, token, now, leaseUntil } = input;
  const previous = nativeInboxTaskFromRow(expected);
  if (!previous || !isNativeInboxAnalysisDue(expected, now) || task.taskId !== previous.taskId
      || task.attempts < previous.attempts || task.attempts > Math.min(5, previous.attempts + 1)
      || task.status !== "in_validation" || !/^[A-Za-z0-9_-]{1,64}$/.test(token)
      || leaseUntil.getTime() <= now.getTime()) return null;
  const db = await access.getDb();
  if (!db) throw Error("native_inbox_queue_unavailable");
  const evidence = nativeInboxEvidenceWithTask(expected, task);
  const result = await db.update(events).set({ analysisEvidenceJson: evidence, analysisAttempts: task.attempts,
    analysisLeaseToken: token, analysisLeaseUntil: leaseUntil, nextRetryAt: null, lastAnalysisError: null })
    .where(and(snapshot(expected), or(isNull(events.analysisLeaseUntil), lte(events.analysisLeaseUntil, now)),
      or(isNull(events.nextRetryAt), lte(events.nextRetryAt, now))));
  if (!affected(result)) return null;
  const saved = await access.readRow({ id: expected.id, storeId: expected.storeId });
  // Readback is not a second claim and is required even after uncertain transport ACKs.
  return saved && saved.analysisLeaseToken === token && saved.analysisEvidenceJson === evidence
    && saved.analysisAttempts === task.attempts ? saved : null;
}

export async function commitNativeInboxAnalysis(input: Parameters<NativeInboxAnalysisDependencies["commit"]>[0], access = defaultAccess): Promise<boolean> {
  const { expected, patch, now } = input;
  if (!expected.analysisLeaseToken || !expected.analysisLeaseUntil || expected.analysisLeaseUntil.getTime() <= now.getTime()
      || !nativeInboxTaskFromRow(expected)) return false;
  const db = await access.getDb();
  if (!db) throw Error("native_inbox_queue_unavailable");
  // Explicit whitelist: review notes/status, capture, source, original image and physical counts never written.
  const result = await db.update(events).set({ analysisEvidenceJson: patch.analysisEvidenceJson,
    analysisLeaseToken: null, analysisLeaseUntil: null, nextRetryAt: patch.nextRetryAt,
    lastAnalysisError: patch.lastAnalysisError,
    ...(patch.visibleCupCount !== undefined ? { visibleCupCount: patch.visibleCupCount } : {}),
    ...(patch.confidence !== undefined ? { confidence: patch.confidence } : {}),
    ...(patch.analysisModel !== undefined ? { analysisModel: patch.analysisModel } : {}),
    ...(patch.aiSuggestedStatus !== undefined ? { aiSuggestedStatus: patch.aiSuggestedStatus } : {}),
    ...(patch.personPresent !== undefined ? { personPresent: patch.personPresent } : {}),
    ...(patch.gelatoCupPresent !== undefined ? { gelatoCupPresent: patch.gelatoCupPresent } : {}),
    ...(patch.cupInHandoffZone !== undefined ? { cupInHandoffZone: patch.cupInHandoffZone } : {}),
    ...(patch.analysisReason !== undefined ? { analysisReason: patch.analysisReason } : {}),
  }).where(and(snapshot(expected), gt(events.analysisLeaseUntil, now)));
  return affected(result);
}

/** Read private server-signed object with strict origin, byte and deadline limits. Never return URL to DTOs. */
export async function readNativeInboxAnalysisImage(input: { key: string; maxBytes: number }): Promise<Buffer> {
  if (!/^native-evidence-inbox-images\/store-[1-9]\d*\/handoff\/[A-Za-z0-9_.-]+\.jpg$/.test(input.key)
      || !Number.isSafeInteger(input.maxBytes) || input.maxBytes < 3 || input.maxBytes > MAX_NATIVE_INBOX_IMAGE_BYTES) {
    throw Error("native_inbox_image_identity_invalid");
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([(async () => {
      const url = new URL(await storageGetSignedUrl(input.key));
      if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")
          || !(url.hostname.endsWith(".amazonaws.com") || url.hostname === "d36hbw14aib5lz.cloudfront.net")) {
        throw Error("native_inbox_image_origin_invalid");
      }
      const response = await fetch(url, { method: "GET", redirect: "error", cache: "no-store",
        headers: { "Accept-Encoding": "identity", "Cache-Control": "no-cache, no-store, max-age=0" },
        signal: AbortSignal.timeout(20_000) });
      const length = Number(response.headers.get("content-length") ?? 0);
      if (response.status !== 200 || !response.body || response.headers.get("content-encoding")
          || !Number.isFinite(length) || length < 0 || length > input.maxBytes) throw Error("native_inbox_image_read_unavailable");
      const reader = response.body.getReader(), parts: Buffer[] = [];
      let bytes = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          bytes += part.value.byteLength;
          if (bytes > input.maxBytes) throw Error("native_inbox_image_read_limit");
          parts.push(Buffer.from(part.value));
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (bytes < 3) throw Error("native_inbox_image_read_empty");
      return Buffer.concat(parts, bytes);
    })(), new Promise<Buffer>((_, reject) => { timer = setTimeout(() => reject(Error("native_inbox_image_read_timeout")), 20_000); })]);
  } catch { throw Error("native_inbox_image_read_unavailable"); }
  finally { if (timer) clearTimeout(timer); }
}

export type NativeInboxAnalysisDbDependencies = NativeInboxAnalysisDependencies & {
  listDue: (limit?: number, now?: Date) => Promise<NativeInboxAnalysisRow[]>;
};
export function createNativeInboxAnalysisDbDependencies(options: Partial<Pick<NativeInboxAnalysisDependencies,
  "readRow" | "readStore" | "readZone" | "readImage" | "analyze" | "now" | "newToken">> & { db?: NativeInboxDb } = {}): NativeInboxAnalysisDbDependencies {
  const scopedRow: NativeInboxAnalysisDependencies["readRow"] = options.db ? async scope => {
    const [row] = await options.db!.select().from(events).where(and(eq(events.id, positiveId(scope.id)),
      eq(events.storeId, positiveId(scope.storeId)))).limit(1);
    return row ?? null;
  } : getHandoffVisualEventById;
  const scopedStore: NativeInboxAnalysisDependencies["readStore"] = options.db ? async storeId => {
    const [store] = await options.db!.select().from(stores).where(and(eq(stores.id, positiveId(storeId)), eq(stores.isActive, 1))).limit(1);
    return store ?? null;
  } : getActiveStoreById;
  const scopedZone: NativeInboxAnalysisDependencies["readZone"] = options.db ? async scope => {
    const [zone] = await options.db!.select().from(frigateCameraZones).where(and(
      eq(frigateCameraZones.storeId, positiveId(scope.storeId)), eq(frigateCameraZones.cameraName, scope.cameraName),
      eq(frigateCameraZones.zoneName, "handoff_zone"), eq(frigateCameraZones.isActive, 1))).limit(1);
    return zone ?? null;
  } : getActiveHandoffCameraZone;
  const access: DbAccess = { getDb: options.db ? async () => options.db! : getDb,
    readRow: options.readRow ?? scopedRow };
  return { readRow: access.readRow, readStore: options.readStore ?? scopedStore,
    readZone: options.readZone ?? scopedZone,
    claim: input => claimNativeInboxAnalysis(input, access), commit: input => commitNativeInboxAnalysis(input, access),
    listDue: (limit, now) => listDueNativeInboxAnalysis(limit, now, access),
    readImage: options.readImage ?? readNativeInboxAnalysisImage, analyze: options.analyze ?? analyzeHandoffVisualImage,
    ...(options.now ? { now: options.now } : {}), ...(options.newToken ? { newToken: options.newToken } : {}) };
}
export const createNativeInboxDbDependencies = createNativeInboxAnalysisDbDependencies;
let running = false;
/** Called by the parent's scheduler. No timer/service, detached work, backlog enrollment or uploads. */
export async function runNativeInboxAnalysisCycle(options: {
  maxItems?: number; maxDurationMs?: number; dependencies?: NativeInboxAnalysisDependencies | NativeInboxAnalysisDbDependencies;
  listDue?: typeof listDueNativeInboxAnalysis; now?: () => Date;
} = {}) {
  if (running) return { status: "already_running" as const, selected: 0, processed: 0, held: 0, errors: 0 };
  running = true;
  const result = { status: "checked" as const, selected: 0, processed: 0, held: 0, errors: 0 };
  const clock = options.now ?? (() => new Date()), start = clock().getTime();
  const duration = Math.max(1, Math.min(90_000, options.maxDurationMs ?? 90_000));
  try {
    const dependencies = options.dependencies ?? createNativeInboxAnalysisDbDependencies();
    const dependencyList = (dependencies as Partial<NativeInboxAnalysisDbDependencies>).listDue;
    const listDue = options.listDue ?? (typeof dependencyList === "function" ? dependencyList : listDueNativeInboxAnalysis);
    const rows = await listDue(options.maxItems ?? 2, clock());
    const candidates = rows.slice(0, Math.max(1, Math.min(2, Math.trunc(options.maxItems ?? 2) || 2)));
    result.selected = candidates.length;
    // Two parallel tasks keep verification(20s)+analysis(45s) inside the scheduler budget.
    await Promise.all(candidates.map(async row => {
      try {
        if (clock().getTime() - start >= duration) { result.held++; return; }
        const outcome = await processNativeInboxTask({ id: row.id, storeId: row.storeId }, dependencies,
          { operationTimeoutMs: Math.max(1, Math.min(75_000, duration - (clock().getTime() - start))) });
        if (outcome.disposition === "processed") result.processed++; else result.held++;
      } catch { result.errors++; /* No raw SQL/provider errors or credentials. Lease enables restart. */ }
    }));
    return result;
  } finally { running = false; }
}
