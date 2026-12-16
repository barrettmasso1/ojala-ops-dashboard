import { BEELINK_PICKUP_PROTOCOL, beelinkPickupScopeInput, beelinkPickupWriteInput, readBeelinkPickups, saveBeelinkPickups } from "./beelinkPickupReadings";
import { PlatformBeelinkPickupReadingsStore } from "./localCupLedgerStorage";
import { storeNativeInboxImage } from "./nativeInboxImageStorage";
import { readShiftCupCounts, saveShiftCupCounts, ShiftCupCountConflict, validateShiftCupDate } from "./shiftCupCounts";
import { glassDayView, readGlassDayStatus, glassRecordSchema, saveGlassObservation } from "./glassObservations";
import counterSizeCalibration from "./counterSizeCalibration.json";
import { ingestNativeEvidenceInbox, isNativeEvidenceInboxSource, NativeEvidenceInboxError, nativeEvidenceInboxInput, nativeEvidenceInboxReceiptInput, readNativeEvidenceInboxReceipt } from "./nativeEvidenceInbox";
import { ingestNativeObservationInbox, NativeObservationInboxError, nativeObservationInboxInput, nativeObservationInboxReceiptInput, readNativeObservationInboxReceipt } from "./nativeObservationInbox";
import { registerConfirmedObservationInboxLatest } from "./nativeObservationInboxLatest";
import { readCameraDetectionStatus } from "./cameraDetectionLedger";
import { ingestVisibleCupReadings, readVisibleCupReadings, VisibleCupReadingsError, visibleCupReadingsInput } from "./visibleCupReadings";
import {NATIVE_EVIDENCE_PROTOCOL,NATIVE_AUTOMATIC_VALIDATION_PROTOCOL,NATIVE_LOCAL_PROOF_MODEL,nativeEvidenceIdentity,nativeEvidenceUpload,requireEvidenceObservation,validateNativeEvidence,localEvidenceSource,nativeEvidenceReceipt,isNativeLocalEvidenceSource,buildNativeAutomaticValidationProof} from "./nativeLocalEvidence";
import { LOCAL_LEDGER_PROTOCOL, localLedgerInputSchema, parseLocalLedger } from "./localCupLedger";
import { localLedgerFailureDiagnostic, localLedgerRouteFailure } from "./localLedgerRouteErrors";
import { PlatformVisibleCupReadingsStore, PlatformNativeObservationInboxLatestStore, PlatformNativeEvidenceInboxStore, PlatformGlassStore, PlatformComparisonSourcesStore, PlatformCounterPickupStore, PlatformDirectionalHandoffStore, PlatformLocalLedgerStore, saveLocalLedger, readLocalLedger, readLocalLedgerReceipt, readLocalEvidenceObservation } from "./localCupLedgerStorage";
import { DIRECTIONAL_HANDOFF_PROTOCOL, DIRECTIONAL_HANDOFF_RECEIPT_PROTOCOL, directionalHandoffInputSchema, readDirectionalHandoffReceipt, readDirectionalHandoffs, saveDirectionalHandoffs } from "./directionalHandoff";
import { NativeLedgerFenceHoldError } from "./localCupLedgerObjectFence";
import { COUNTER_PICKUP_PROTOCOL, COUNTER_PICKUP_RECEIPT_PROTOCOL, counterPickupInputSchema, readCounterPickupReceipt, readCounterPickups, saveCounterPickups, type CounterPickupPhotoReader } from "./counterPickups";
import { ComparisonSourcesConflict, comparisonBusinessDateSchema, independentManualComparisonInputSchema, readComparisonSources, saveIndependentManualComparison, saveShopifyComparison, shopifyComparisonInputSchema } from "./comparisonSources";
import { classifyHandoffCupSizes } from "./autoCupSizes";
import { CUP_SIZE_KEYS } from "../shared/cupDescriptions";
import { HANDOFF_RECEIPT_PROTOCOL, deferredHandoffSource, persistedHandoffReceipt } from "./handoffDurableReceipt";
import { analyzePersistedHandoffVisual } from "./handoffPersistedAnalysis";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { ENV } from "./_core/env";
import { notifyOwner } from "./_core/notification";
import { sdk } from "./_core/sdk";
import { systemRouter } from "./_core/systemRouter";
import { adminProcedure, protectedProcedure, publicProcedure, router } from "./_core/trpc";
import {
  createClosingChecklist,
  createEndOfDayReport,
  clockInStaff,
  clockOutStaff,
  bindHandoffVisualEventZone,
  createOpeningChecklist,
  attachHandoffVisualImage,
  claimHandoffVisualAnalysis,
  createSubmissionHistoryEntry,
  deferHandoffVisualAnalysis,
  finalizeHandoffVisualAnalysis,
  finalizeLocalCupEvidence,
  getAttendanceTimeBook,
  getDailyOperationsSnapshot,
  getActiveHandoffCameraZone,
  getHandoffVisualEvidenceOverview,
  getHandoffCameraSizeBreakdown,
  getHandoffVisualEventById,
  getHandoffVisualEventByCapture,
  getLatestHandoffCameraEvidenceDate,
  listHandoffVisualEvents,
  getSubmissionStatusForBusinessDate,
  getInventoryAlerts,
  getRecentNotes,
  getSalesTrend,
  getTodayAttendance,
  getWeeklyAttendanceSummary,
  getWeekOverWeekSales,
  listSubmissionHistoryEntries,
  listChecklistQuestions,
  listInventoryItems,
  getGelatoVolumeReadings,
  listReadyMadeGelatoWeights,
  listRecipesWithCosts,
  removeChecklistQuestion,
  reserveHandoffVisualEvent,
  normalizePendingVerifiedCaptureMetadata,
  reviewHandoffVisualEvent,
  saveHandoffCupDescriptions,
  saveChecklistQuestion,
  saveAttendanceEntry,
  saveInventoryItem,
  saveGelatoVolumeReading,
  saveReadyMadeGelatoWeights,
  STAFF_ATTENDANCE_NAMES,
  getActiveStoreById,
  resolveActiveStoreCredential,
  queueHandoffVisualForZoneConfiguration,
  queueHandoffVisualForZoneMismatch,
  updateInventoryCount,
  updateSubmissionHistoryForm,
 updateSubmissionHistoryGelato,
  upsertFrigateCupCount,
  importReviewedFrigateCupCount,
  upsertUser,
} from "./db";
import { gelatoLitersSchema } from "../shared/gelatoVolume";
import { extractGelatoPhotos } from "./gelatoPhotoPilot";
import { formatPacificDateTime, getBusinessDateTimeTimestamp, getPacificBusinessDate, getPacificSundayWeekStart, getPacificWeekStart, isFuturePacificBusinessDate } from "./storeBusinessDate";
import { legacyCredentialsMatch } from "./storeCredentials";
import { clearCredentialFailures, getCredentialRetryAfterMs, recordCredentialFailure } from "./credentialRateLimit";
import { normalizeFrigateEventAt } from "./frigateEventOrder";
import { storeAdminRouter } from "./storeAdminRouter";
import { analyzeHandoffVisualImage, getHandoffVisualRetryDelayMs } from "./handoffVisualAnalysis";
import { applyEvidenceOriginPolicy, type HandoffEvidenceOrigin } from "./handoffEvidenceOrigin";
import { getHandoffHumanReviewContext } from "./handoffHumanReviewContext";
import { decodeHandoffImageDataUrl, handoffCaptureMetadataJson, handoffImageExtension, parseHandoffCaptureMetadata } from "./handoffVisualPayload";
import { storageGetSignedUrl, storagePut } from "./storage";
import { getBusinessDate } from "../shared/businessDate";
import { isHandoffCaptureZoneCoherent, parseStoredHandoffZoneGeometry } from "./handoffZoneGeometry";
import { prepareReviewedCountImport } from "./reviewedCountImport";
import { REVIEWED_COUNT_IMPORT_LIMIT } from "../shared/reviewedCountImport";
import { metadataWithNormalizationAudit, validateVerifiedZoneNormalization } from "./handoffZoneNormalization";
import { getRetroactiveClosingStatus, saveRetroactiveClosing } from "./retroactiveClosing";
import { nativeFenceCancellationRouter } from "./nativeFenceCancellationRouter";

const PHASE1_OJALA_STORE_ID = 1;

const optionalBusinessDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(date => !isFuturePacificBusinessDate(date), "Future business dates are not allowed.")
  .optional();

const requiredBusinessDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(date => !isFuturePacificBusinessDate(date), "Future business dates are not allowed.");

const checklistAnswerSchema = z.object({
  questionId: z.number().int().positive(),
  sectionTitle: z.string().min(1),
  prompt: z.string().min(1),
  answer: z.enum(["Yes", "No"]),
  detail: z.string().optional().default(""),
});

const openingStockCountsSchema = z.object({
  cups4oz: z.number().int().min(0),
  cups8oz: z.number().int().min(0),
  cupsPint: z.number().int().min(0),
  cupsLiter: z.number().int().min(0),
  lids4oz: z.number().int().min(0),
  lids8oz: z.number().int().min(0),
  lidsPint: z.number().int().min(0),
  lidsLiter: z.number().int().min(0),
  spoons: z.number().int().min(0),
});

const openingChecklistSchema = z.object({
  businessDate: optionalBusinessDateSchema,
  staffName: z.string().min(1),
  startingCash: z.number().min(0),
  cashCountedAndCorrect: z.enum(["Yes", "No"]),
  storeReadyToOpen: z.enum(["Yes", "No"]),
  stockCounts: openingStockCountsSchema,
  checklistAnswers: z.array(checklistAnswerSchema).min(1),
  notes: z.string().optional().default(""),
  notifyOwner: z.boolean().optional().default(true),
  origin: z.string().url().optional(),
});

const closingChecklistSchema = z.object({
  businessDate: optionalBusinessDateSchema,
  staffName: z.string().min(1),
  cashCounted: z.number().min(0),
  cashMatchesSystem: z.enum(["Yes", "No"]),
  checklistAnswers: z.array(checklistAnswerSchema).min(1),
  notes: z.string().optional().default(""),
  notifyOwner: z.boolean().optional().default(true),
  origin: z.string().url().optional(),
});

const endOfDayReportSchema = z.object({
  businessDate: requiredBusinessDateSchema,
  staffName: z.string().min(1),
  cups4ozHere: z.number().int().min(0),
  cups4ozToGo: z.number().int().min(0),
  cups8ozHere: z.number().int().min(0),
  cups8ozToGo: z.number().int().min(0),
  cupsPintHere: z.number().int().min(0),
  cupsPintToGo: z.number().int().min(0),
  cupsLiterHere: z.number().int().min(0),
  cupsLiterToGo: z.number().int().min(0),
  cashTotal: z.number().min(0),
  cardTotal: z.number().min(0),
  zelleTotal: z.number().min(0),
  venmoTotal: z.number().min(0),
  sampleOunces: z.number().min(0).optional().default(0),
  wasteOunces: z.number().min(0).optional().default(0),
  wasteNotes: z.string().optional().default(""),
  lowItemNotes: z.string().optional().default(""),
  generalNotes: z.string().optional().default(""),
  notifyOwner: z.boolean().optional().default(true),
  origin: z.string().url().optional(),
});

const inventoryItemSchema = z.object({
  id: z.number().int().positive().optional(),
  department: z.string().min(1),
  category: z.string().min(1),
  itemName: z.string().min(1),
  unitType: z.string().min(1),
  packSize: z.string().optional().default(""),
  costPerUnit: z.number().min(0),
  currentQuantity: z.number().min(0),
  parLevel: z.number().min(0),
  reorderQuantity: z.number().min(0),
  supplier: z.string().optional().default(""),
  supplierContact: z.string().optional().default(""),
  lastCountDate: z.string().optional().default(""),
  notes: z.string().optional().default(""),
});

const inventoryUpdateSchema = z.object({
  id: z.number().int().positive(),
  currentQuantity: z.number().min(0),
  notes: z.string().optional().default(""),
  notifyOwner: z.boolean().optional().default(true),
  origin: z.string().url().optional(),
});

const inventorySubmissionSummarySchema = z.object({
  businessDate: requiredBusinessDateSchema,
  staffName: z.string().min(1),
  gelatoEntryCount: z.number().int().min(0).optional().default(0),
  itemSummaries: z.array(
    z.object({
      itemName: z.string().min(1),
      currentQuantity: z.number().min(0),
      unitType: z.string().min(1),
      department: z.string().optional().default(""),
    })
  ).min(1),
  notifyOwner: z.boolean().optional().default(true),
  origin: z.string().url().optional(),
});

const readyMadeGelatoShiftTypeSchema = z.enum(["opening", "closing"]);

const readyMadeGelatoEntrySchema = z.object({
  flavor: z.string().min(1),
  smallPanCount: z.number().int().min(0),
  smallGrossWeightKg: z.number().min(0).optional(),
  largePanCount: z.number().int().min(0),
  largeGrossWeightKg: z.number().min(0).optional(),
  combinedGrossWeightKg: z.number().min(0).optional(),
});

const readyMadeGelatoSchema = z.object({
  businessDate: optionalBusinessDateSchema,
  shiftType: readyMadeGelatoShiftTypeSchema,
  entries: z.array(readyMadeGelatoEntrySchema).min(1),
  notifyOwner: z.boolean().optional().default(true),
  origin: z.string().url().optional(),
});

const gelatoPhotoUploadSchema = z.object({
  fileName: z.string().min(1),
  mimeType: z.string().min(1),
  dataUrl: z.string().min(1),
});

const extractGelatoPhotosSchema = z.object({
  shiftType: readyMadeGelatoShiftTypeSchema,
  photos: z.array(gelatoPhotoUploadSchema).min(1).max(20),
});

const submissionHistoryPhotoSchema = z.object({
  fileName: z.string().min(1),
  imageUrl: z.string().min(1),
  imageKey: z.string().min(1).optional(),
  flavor: z.string().min(1),
  smallPanCount: z.number().int().min(0),
  largePanCount: z.number().int().min(0),
  combinedGrossWeightKg: z.number().min(0),
  confidence: z.enum(["high", "medium", "low"]),
  warning: z.string().optional().default(""),
});

const submissionHistorySchema = z.object({
  businessDate: optionalBusinessDateSchema,
  submissionType: z.enum(["opening", "closing", "inventory"]),
  staffName: z.string().min(1),
  notifyOwner: z.boolean().optional().default(false),
  origin: z.string().optional(),
  notificationSummary: z.object({
    title: z.string().min(1),
    summary: z.string().min(1),
  }).optional(),
  payload: z.object({
    form: z.record(z.string(), z.unknown()).optional(),
    checklistAnswers: z.array(checklistAnswerSchema).optional(),
    gelatoEntries: z.array(readyMadeGelatoEntrySchema).optional(),
    gelatoEntryMode: z.enum(["manual", "photo"]).optional(),
    analyzedPhotos: z.array(submissionHistoryPhotoSchema).optional(),
    inventoryItems: z.array(
      z.object({
        itemName: z.string().min(1),
        currentQuantity: z.number(),
        unitType: z.string().min(1),
        department: z.string().optional().default(""),
      })
    ).optional(),
    notes: z.record(z.string(), z.string()).optional(),
  }).passthrough(),
});

const staffAttendanceNameSchema = z.enum(STAFF_ATTENDANCE_NAMES);

const weeklyAttendanceRangeSchema = z.object({
  startDate: requiredBusinessDateSchema.optional(),
  endDate: requiredBusinessDateSchema.optional(),
}).optional();

const checklistTypeSchema = z.enum(["opening", "closing"]);

const checklistQuestionSchema = z.object({
  id: z.number().int().positive().optional(),
  checklistType: checklistTypeSchema,
  sectionTitle: z.string().min(1),
  prompt: z.string().min(1),
  detailPrompt: z.string().optional().default(""),
  detailTrigger: z.enum(["Yes", "No", "Never"]),
  displayOrder: z.number().int().min(0),
});

const staffAttendanceTimeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

function normalizeFrontendOrigin(origin?: string) {
  if (!origin) return "";

  try {
    return new URL(origin).origin;
  } catch {
    return "";
  }
}

function requireCurrentStaffBusinessDate(date: string | undefined, timeZone?: string) {
  // Production protected contexts resolve the active store timezone before the
  // handler runs. Tests that intentionally use a minimal context may omit it;
  // those fixtures must not be mistaken for a production date boundary.
  if (!timeZone) return date ?? getBusinessDate(new Date());
  const current = getBusinessDate(new Date(), timeZone);
  const requested = date ?? current;
  if (requested !== current) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Staff submissions are limited to the current business date. Use the admin retroactive closing workflow for a past date.",
    });
  }
  return requested;
}

function buildDashboardUrl(
  req: { protocol?: string; headers: Record<string, string | string[] | undefined>; get?: (name: string) => string | undefined },
  frontendOrigin?: string
) {
  const normalizedOrigin = normalizeFrontendOrigin(frontendOrigin);
  if (normalizedOrigin) {
    return `${normalizedOrigin}/dashboard`;
  }

  const forwardedProto = req.headers["x-forwarded-proto"];
  const forwardedHost = req.headers["x-forwarded-host"];
  const protocol =
    req.protocol === "https" || (Array.isArray(forwardedProto) ? forwardedProto.join(",") : forwardedProto ?? "").includes("https")
      ? "https"
      : req.protocol || "http";
  const host =
    (typeof req.get === "function" ? req.get("host") : undefined) ||
    (Array.isArray(forwardedHost) ? forwardedHost[0] : forwardedHost) ||
    req.headers.host ||
    "";

  return host ? `${protocol}://${host}/dashboard` : "/dashboard";
}

async function resolveStaffPortalStore(password: string) {
  const managedCredential = await resolveActiveStoreCredential({
    credentialType: "staff_portal",
    secret: password,
  });
  if (managedCredential) return managedCredential.store;

  // Explicit, limited compatibility for Ojala's existing staff password. It
  // cannot be used to select another store and is rejected if Store 1 is off.
  if (legacyCredentialsMatch(password, ENV.staffPortalPassword)) {
    return getActiveStoreById(PHASE1_OJALA_STORE_ID);
  }

  return null;
}

async function resolveFrigateStore(apiKey: string) {
  const managedCredential = await resolveActiveStoreCredential({
    credentialType: "frigate",
    secret: apiKey,
  });
  if (managedCredential) return managedCredential.store;

  // Explicit, limited compatibility for the existing Ojala Frigate sender.
  // A client never supplies a store ID, so this path is irrevocably Store 1.
  if (legacyCredentialsMatch(apiKey, ENV.FRIGATE_API_KEY)) {
    return getActiveStoreById(PHASE1_OJALA_STORE_ID);
  }

  return null;
}

/** Optical pickup estimation may only inspect an already persisted native photo. It never uploads, analyzes, or relabels it. */
const counterPickupPhotoReader: CounterPickupPhotoReader = async input => {
  const row = await getHandoffVisualEventByCapture({
    storeId: input.storeId,
    businessDate: input.businessDate,
    cameraName: input.cameraName,
    cupEventId: input.sourceEventId,
  });
  if (!row) return null;
  return {
    storeId: row.storeId,
    businessDate: row.businessDate,
    cameraName: row.cameraName,
    cupEventId: row.cupEventId,
    imageSha256: row.imageSha256 ?? "",
    imageKey: row.imageKey,
    captureMetadataJson: row.captureMetadataJson ?? null,
    sourceDetail: row.sourceDetail ?? null,
    evidenceOrigin: row.evidenceOrigin,
    analysisStatus: row.analysisStatus,
    reviewedAt: row.reviewedAt ?? null,
    reviewedByUserId: row.reviewedByUserId ?? null,
  };
};

function credentialClientKey(req: { headers: Record<string, string | string[] | undefined> }) {
  const forwardedFor = req.headers["x-forwarded-for"];
  const value = Array.isArray(forwardedFor) ? forwardedFor[0] : forwardedFor;
  return value?.split(",")[0]?.trim() || "unknown";
}

function enforceCredentialRateLimit(channel: "staff_portal" | "frigate", clientKey: string) {
  const retryAfterMs = getCredentialRetryAfterMs(channel, clientKey);
  if (retryAfterMs > 0) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many credential failures. Try again later.",
    });
  }
}

function storedCaptureTimestamp(event: { captureMetadataJson?: string | null; capturedAt: Date }) {
  try {
    const value = JSON.parse(event.captureMetadataJson ?? "") as { captured_at_utc?: unknown };
    if (typeof value.captured_at_utc === "string") return value.captured_at_utc;
  } catch {
    // Rows created before metadata preservation use the Date fallback below.
  }
  return event.capturedAt.toISOString();
}

async function processHandoffVisualEvent(input: {
  storeId: number;
  storeTimeZone: string;
  metadata: ReturnType<typeof parseHandoffCaptureMetadata>;
  sourceDetail: string;
  evidenceOrigin: HandoffEvidenceOrigin;
  imageDataUrl: string;
  deferAnalysis?: boolean;
  requiredSourceDetail?: string;
}) {
  const nativeOnly = isNativeLocalEvidenceSource(input.sourceDetail);
  const inboxOnly = isNativeEvidenceInboxSource(input.sourceDetail);
  if ((nativeOnly || inboxOnly) && (input.requiredSourceDetail !== input.sourceDetail || input.deferAnalysis !== true)) {
    throw new TRPCError({ code: "CONFLICT", message: nativeOnly
      ? "Native local evidence cannot enter visual analysis"
      : "Inbox evidence cannot enter visual analysis" });
  }
  const decoded = decodeHandoffImageDataUrl(input.imageDataUrl);
  if (decoded.checksum !== input.metadata.imageSha256) {
    throw new Error("Capture metadata image_sha256 does not match the submitted image");
  }
  const businessDate = getBusinessDate(input.metadata.capturedAt, input.storeTimeZone);
  const activeZone = inboxOnly ? null : await getActiveHandoffCameraZone({ storeId: input.storeId, cameraName: input.metadata.camera });
  const reserved = await reserveHandoffVisualEvent({
    storeId: input.storeId,
    businessDate,
    cameraName: input.metadata.camera,
    cupEventId: input.metadata.cupEventId,
    capturedAt: input.metadata.capturedAt,
    imageSha256: input.metadata.imageSha256,
    captureMetadataJson: handoffCaptureMetadataJson(input.metadata),
    zoneId: activeZone?.id,
    zoneGeometryVersion: activeZone?.geometryVersion,
    zoneGeometryJson: activeZone?.polygonJson,
    evidenceOrigin: input.evidenceOrigin,
    sourceDetail: input.sourceDetail,
    requiredSourceDetail: input.requiredSourceDetail,
  });
  let event = reserved.event;
  if(input.requiredSourceDetail!==undefined && event.sourceDetail!==input.requiredSourceDetail)throw new TRPCError({code:"CONFLICT",message:"Native photo source conflicts with existing evidence"});
  if (isNativeEvidenceInboxSource(event.sourceDetail) && (!inboxOnly || input.requiredSourceDetail !== event.sourceDetail)) {
    throw new TRPCError({ code: "CONFLICT", message: "Inbox evidence requires its ingestion-only route" });
  }

  // The store/camera/event tuple identifies a capture. A retry must preserve
  // its original identity and provenance; reusing an ID across capture origins
  // could make a recovered frame look like an automatic Frigate success.
  if (
    event.imageSha256 !== input.metadata.imageSha256 ||
    storedCaptureTimestamp(event) !== input.metadata.capturedAtUtc ||
    event.evidenceOrigin !== input.evidenceOrigin
  ) {
    throw new Error("cup_event_id is already reserved for a different visual evidence record");
  }

  // Terminal reviews are immutable to sender retries. A photo cannot alter a
  // manager decision and never updates sales, deliveries, or cup counts.
  if (event.analysisStatus !== "pending_review") {
    return { eventId: event.id, status: event.analysisStatus, disposition: "already_processed" as const, retryable: false };
  }

  if (!nativeOnly && !inboxOnly && !reserved.created && input.metadata.normalizationAudit && event.captureMetadataJson) {
    const corrected = metadataWithNormalizationAudit(event.captureMetadataJson,
      handoffCaptureMetadataJson(input.metadata), input.metadata.normalizationAudit);
    if (corrected) {
      const updated = await normalizePendingVerifiedCaptureMetadata({ id: event.id, storeId: input.storeId,
        expectedMetadataJson: event.captureMetadataJson, correctedMetadataJson: corrected });
      if (!updated) throw new TRPCError({ code: "CONFLICT", message: "Capture changed during normalization; reread before retrying" });
      event = updated;
    }
  }
  // A retry may not silently swap the saved geometry/hash while the evidence
  // still advertises its old metadata. Explicit admin proof is required above.
  if (!reserved.created && input.metadata.schemaVersion === 3 && event.captureMetadataJson) {
    const saved = JSON.parse(event.captureMetadataJson);
    const incoming = JSON.parse(handoffCaptureMetadataJson(input.metadata));
    if (JSON.stringify(saved.zone_geometry) !== JSON.stringify(incoming.zone_geometry)
        || saved.zone_config_sha256 !== incoming.zone_config_sha256) {
      throw new TRPCError({ code: "CONFLICT", message: "A replay cannot replace stored zone metadata without verified normalization proof" });
    }
  }

  if (!event.imageKey) {
    const storagePrefix = inboxOnly ? "native-evidence-inbox-images"
      : event.evidenceOrigin === "recording_extracted_frame" ? "frigate-handoff-recovery" : "frigate-handoff-verified";
    const uploaded = inboxOnly ? await storeNativeInboxImage({ storeId: input.storeId,
      cupEventId: input.metadata.cupEventId, imageSha256: decoded.checksum, bytes: decoded.buffer }) : await storagePut(
      `${storagePrefix}/store-${input.storeId}/${input.metadata.camera}/${input.metadata.cupEventId}-${decoded.checksum.slice(0, 16)}.${handoffImageExtension(decoded.mimeType)}`,
      decoded.buffer,
      decoded.mimeType,
    );
    event = await attachHandoffVisualImage({
      id: event.id,
      storeId: input.storeId,
      imageKey: uploaded.key,
      imageMimeType: decoded.mimeType,
      expectedIdentity: {
        imageSha256: event.imageSha256!,
        captureMetadataJson: event.captureMetadataJson!,
        sourceDetail: event.sourceDetail ?? "",
        businessDate: event.businessDate,
        cameraName: event.cameraName,
        cupEventId: event.cupEventId,
      },
    });
  }

  // The image attachment enrolls the NEW inbox task atomically. This request
  // still performs no analysis/finalization: zone, CV and AI are not receipt prerequisites.
  if (inboxOnly) {
    return { eventId: event.id, status: event.analysisStatus, disposition: "evidence_persisted" as const, retryable: false };
  }

  if (!event.zoneId || !event.zoneGeometryVersion || !event.zoneGeometryJson) {
    if (activeZone) {
      event = await bindHandoffVisualEventZone({
        id: event.id,
        storeId: input.storeId,
        zoneId: activeZone.id,
        zoneGeometryVersion: activeZone.geometryVersion,
        zoneGeometryJson: activeZone.polygonJson,
      }) ?? event;
    } else {
      const queued = await queueHandoffVisualForZoneConfiguration({ id: event.id, storeId: input.storeId });
      return { eventId: queued?.id ?? event.id, status: queued?.analysisStatus ?? event.analysisStatus, disposition: "awaiting_zone_configuration" as const, retryable: true };
    }
  }

  // Schema v3 records capture-side geometry solely as evidence. It must match
  // the independently configured store/camera geometry before automation can
  // use the server snapshot. A client polygon never grants authorization.
  if (input.metadata.schemaVersion === 3) {
    const configuredGeometry = parseStoredHandoffZoneGeometry(event.zoneGeometryJson!);
    const coherent = isHandoffCaptureZoneCoherent({
      capturedGeometry: input.metadata.capturedZoneGeometry!,
      capturedConfigSha256: input.metadata.capturedZoneConfigSha256!,
      serverGeometry: configuredGeometry,
    });
    if (!coherent) {
      const queued = await queueHandoffVisualForZoneMismatch({ id: event.id, storeId: input.storeId });
      return { eventId: queued?.id ?? event.id, status: queued?.analysisStatus ?? event.analysisStatus, disposition: "zone_metadata_mismatch" as const, retryable: false };
    }
  }

  if (input.deferAnalysis) {
    return { eventId: event.id, status: event.analysisStatus, disposition: "evidence_persisted" as const, retryable: false };
  }
  return analyzePersistedHandoffVisual(event, { storeId: input.storeId, cameraName: input.metadata.camera });
}

const glassMachine = publicProcedure.input(z.object({ apiKey: z.string().min(1).max(2048) }))
  .use(async ({ ctx, input, next }) => {
    const client = credentialClientKey(ctx.req);
    enforceCredentialRateLimit("frigate", client);
    const store = await resolveFrigateStore(input.apiKey);
    if (!store) {
      recordCredentialFailure("frigate", client);
      throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
    }
    clearCredentialFailures("frigate", client);
    return next({ ctx: { glassStore: store } });
  });
const glassDayInput = z.object({ businessDate: requiredBusinessDateSchema, deviceId: z.string().uuid() });

export const appRouter = router({
  system: systemRouter,
  storeAdmin: storeAdminRouter,
  nativeFenceCancellation: nativeFenceCancellationRouter,
  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    store: protectedProcedure.query(async ({ ctx }) => {
      const store = await getActiveStoreById(ctx.user.storeId);
      if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "Store is inactive" });
      let cupSizes: string[] = [];
      try { cupSizes = JSON.parse(store.cupSizesJson ?? "[]"); } catch { /* legacy metadata */ }
      return { id: store.id, nombre: store.nombre, timezone: store.timezone, cupSizes };
    }),
    staffPortalLogin: publicProcedure.input(z.object({ password: z.string().min(1) })).mutation(async ({ ctx, input }) => {
      const clientKey = credentialClientKey(ctx.req);
      enforceCredentialRateLimit("staff_portal", clientKey);
      const store = await resolveStaffPortalStore(input.password);
      if (!store) {
        recordCredentialFailure("staff_portal", clientKey);
        throw new Error("Invalid staff portal password");
      }
      clearCredentialFailures("staff_portal", clientKey);

      const sharedStaffOpenId = `store-${store.id}-shared-staff-portal`;
      await upsertUser({
        openId: sharedStaffOpenId,
        storeId: store.id,
        name: `${store.nombre} Staff`,
        loginMethod: "shared-password",
        role: "user",
        lastSignedIn: new Date(),
      });

      const sessionToken = await sdk.createSessionToken(sharedStaffOpenId, {
        name: `${store.nombre} Staff`,
        expiresInMs: ONE_YEAR_MS,
      });
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ONE_YEAR_MS });

      return {
        success: true,
        role: "user",
      } as const;
    }),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return {
        success: true,
      } as const;
    }),
  }),
  forms: router({
    checklistQuestions: protectedProcedure.input(z.object({ checklistType: checklistTypeSchema })).query(async ({ ctx, input }) => listChecklistQuestions(input.checklistType, ctx.user.storeId)),
    inventoryItems: protectedProcedure.query(async ({ ctx }) => listInventoryItems(ctx.user.storeId)),
    gelatoVolume: protectedProcedure.input(z.object({ businessDate: requiredBusinessDateSchema })).query(({ ctx, input }) =>
      getGelatoVolumeReadings(ctx.user.storeId, input.businessDate)),
    submitGelatoVolume: protectedProcedure.input(z.object({
      businessDate: requiredBusinessDateSchema,
      shiftType: z.enum(["opening", "closing"]),
      liters: gelatoLitersSchema,
    })).mutation(async ({ ctx, input }) => {
      const businessDate = requireCurrentStaffBusinessDate(input.businessDate, ctx.storeTimezone);
      await saveGelatoVolumeReading({
        storeId: ctx.user.storeId,
        businessDate,
        shiftType: input.shiftType,
        liters: input.liters,
        submittedByUserId: ctx.user.id,
      });
      return { liters: input.liters };
    }),
    readyMadeGelatoWeights: protectedProcedure.input(z.object({ businessDate: z.string().optional() }).optional()).query(async ({ ctx, input }) => listReadyMadeGelatoWeights(input?.businessDate, ctx.user.storeId)),
    submissionStatus: protectedProcedure
      .input(
        z.object({
          businessDate: requiredBusinessDateSchema,
        })
      )
      .query(async ({ ctx, input }) => getSubmissionStatusForBusinessDate(input.businessDate, ctx.user.storeId)),
    submitInventoryUpdate: protectedProcedure.input(inventoryUpdateSchema).mutation(async ({ ctx, input }) => {
      const item = await updateInventoryCount({
        storeId: ctx.user.storeId,
        id: input.id,
        currentQuantity: input.currentQuantity.toFixed(2),
        notes: input.notes ?? "",
      });

      if (input.notifyOwner) {
        await notifyOwner({
          title: `Inventory updated: ${item.itemName}`,
          content: `${ctx.user.name || "A team member"} updated ${item.itemName} to ${item.currentQuantity} ${item.unitType}. Review: ${buildDashboardUrl(ctx.req, input.origin)}`,
        });
      }

      return { success: true, item } as const;
    }),
    submitInventorySubmissionSummary: protectedProcedure.input(inventorySubmissionSummarySchema).mutation(async ({ ctx, input }) => {
      const businessDate = requireCurrentStaffBusinessDate(input.businessDate, ctx.storeTimezone);
      if (input.notifyOwner) {
        const previewItems = input.itemSummaries
          .slice(0, 10)
          .map(item => `${item.itemName}: ${item.currentQuantity} ${item.unitType}${item.department ? ` (${item.department})` : ""}`)
          .join("; ");
        const remainingCount = Math.max(input.itemSummaries.length - 10, 0);
        const remainingLabel = remainingCount > 0 ? `; plus ${remainingCount} more item${remainingCount === 1 ? "" : "s"}` : "";
        const gelatoLabel = input.gelatoEntryCount > 0 ? ` Ready-made gelato entries saved: ${input.gelatoEntryCount}.` : "";

        await notifyOwner({
          title: `Inventory updated for ${businessDate}`,
          content: `${input.staffName || ctx.user.name || "A team member"} submitted ${input.itemSummaries.length} inventory updates for ${businessDate}.${gelatoLabel} Updated items: ${previewItems}${remainingLabel}. Review: ${buildDashboardUrl(ctx.req, input.origin)}`,
        });
      }

      return { success: true } as const;
    }),
    submitSubmissionHistory: protectedProcedure.input(submissionHistorySchema).mutation(async ({ ctx, input }) => {
      const businessDate = requireCurrentStaffBusinessDate(input.businessDate, ctx.storeTimezone);
      const entry = await createSubmissionHistoryEntry({
        storeId: ctx.user.storeId,
        businessDate,
        submissionType: input.submissionType,
        staffName: input.staffName,
        submittedByUserId: ctx.user.id,
        payload: input.payload,
      });

      if (input.notifyOwner && input.notificationSummary) {
        await notifyOwner({
          title: input.notificationSummary.title,
          content: `${input.notificationSummary.summary} Review: ${buildDashboardUrl(ctx.req, input.origin)}`,
        });
      }

      return { success: true, entry } as const;
    }),
    extractGelatoPhotos: protectedProcedure.input(extractGelatoPhotosSchema).mutation(async ({ input }) => {
      const result = await extractGelatoPhotos(input.photos);

      return {
        success: true,
        shiftType: input.shiftType,
        extractedPhotos: result.extractedPhotos,
        groupedEntries: result.groupedEntries,
      } as const;
    }),
    submitReadyMadeGelato: protectedProcedure.input(readyMadeGelatoSchema).mutation(async ({ ctx, input }) => {
      const businessDate = requireCurrentStaffBusinessDate(input.businessDate, ctx.storeTimezone);
      const records = await saveReadyMadeGelatoWeights({
        storeId: ctx.user.storeId,
        businessDate,
        shiftType: input.shiftType,
        submittedByUserId: ctx.user.id,
        entries: input.entries.map(entry => ({
          flavor: entry.flavor,
          smallPanCount: entry.smallPanCount,
          smallGrossWeightKg: entry.smallGrossWeightKg?.toFixed(2),
          largePanCount: entry.largePanCount,
          largeGrossWeightKg: entry.largeGrossWeightKg?.toFixed(2),
          combinedGrossWeightKg: entry.combinedGrossWeightKg?.toFixed(2),
        })),
      });

      if (input.notifyOwner) {
        await notifyOwner({
          title: `Ready-made gelato ${input.shiftType} saved: ${businessDate}`,
          content: `${ctx.user.name || "A team member"} saved ${records.length} ${input.shiftType} gelato measurements for ${businessDate}. Review: ${buildDashboardUrl(ctx.req, input.origin)}`,
        });
      }

      return { success: true, records } as const;
    }),
    submitOpening: protectedProcedure.input(openingChecklistSchema).mutation(async ({ ctx, input }) => {
      const businessDate = requireCurrentStaffBusinessDate(input.businessDate, ctx.storeTimezone);
      const answersBySection = input.checklistAnswers.reduce<Record<string, Array<string>>>((acc, answer) => {
        const line = `${answer.prompt}: ${answer.answer}${answer.detail ? ` — ${answer.detail}` : ""}`;
        acc[answer.sectionTitle] = [...(acc[answer.sectionTitle] ?? []), line];
        return acc;
      }, {});

      const record = await createOpeningChecklist({
        storeId: ctx.user.storeId,
        businessDate,
        staffName: input.staffName,
        equipmentStatus: (answersBySection.Equipment ?? []).join("\n") || "No equipment responses provided",
        cleanlinessStatus: (answersBySection.Cleanliness ?? []).join("\n") || "No cleanliness responses provided",
        setupStatus: [
          `Cup counts — 4oz: ${input.stockCounts.cups4oz}, 8oz: ${input.stockCounts.cups8oz}, Pint: ${input.stockCounts.cupsPint}, Liter: ${input.stockCounts.cupsLiter}`,
          `Lid counts — 8oz: ${input.stockCounts.lids8oz}, Pint: ${input.stockCounts.lidsPint}, Liter: ${input.stockCounts.lidsLiter}`,
          `Spoons stocked: ${input.stockCounts.spoons}`,
          ...(answersBySection.Setup ?? []),
          ...(answersBySection["Employee Preparation"] ?? []),
        ].join("\n") || "No setup responses provided",
        startingCash: input.startingCash.toFixed(2),
        cashMatchesSystem: input.cashCountedAndCorrect,
        storeReadyStatus: input.storeReadyToOpen,
        responseJson: JSON.stringify({
          checklistAnswers: input.checklistAnswers,
          stockCounts: input.stockCounts,
        }),
        notes: input.notes ?? "",
        submittedByUserId: ctx.user.id,
      });

      const failedItems = input.checklistAnswers.filter(item => item.answer === "No").length;
      if (input.notifyOwner) {
        await notifyOwner({
          title: `Opening form submitted for ${record.businessDate}`,
          content: `${record.staffName} submitted the opening form. Cash counted and correct: ${record.cashMatchesSystem}. Store ready: ${record.storeReadyStatus}. Failed confirmations: ${failedItems}. Review: ${buildDashboardUrl(ctx.req, input.origin)}`,
        });
      }

      return { success: true } as const;
    }),
    submitClosing: protectedProcedure.input(closingChecklistSchema).mutation(async ({ ctx, input }) => {
      const businessDate = requireCurrentStaffBusinessDate(input.businessDate, ctx.storeTimezone);
      const answersBySection = input.checklistAnswers.reduce<Record<string, Array<string>>>((acc, answer) => {
        const line = `${answer.prompt}: ${answer.answer}${answer.detail ? ` — ${answer.detail}` : ""}`;
        acc[answer.sectionTitle] = [...(acc[answer.sectionTitle] ?? []), line];
        return acc;
      }, {});
      const storeClosedAnswer = input.checklistAnswers.find(answer => answer.prompt === "Store closed properly")?.answer ?? "No";

      const record = await createClosingChecklist({
        storeId: ctx.user.storeId,
        businessDate,
        staffName: input.staffName,
        cashCounted: input.cashCounted.toFixed(2),
        cashMatchesSystem: input.cashMatchesSystem,
        cleaningStatus: (answersBySection.Cleaning ?? []).join("\n") || "No cleaning responses provided",
        productStorageStatus: [(answersBySection.Product ?? []).join("\n"), (answersBySection.Final ?? []).join("\n")]
          .filter(Boolean)
          .join("\n") || "No product responses provided",
        storeClosedStatus: storeClosedAnswer,
        responseJson: JSON.stringify(input.checklistAnswers),
        notes: input.notes ?? "",
        submittedByUserId: ctx.user.id,
      });

      const failedItems = input.checklistAnswers.filter(item => item.answer === "No").length;
      if (input.notifyOwner) {
        await notifyOwner({
          title: `Closing form submitted for ${record.businessDate}`,
          content: `${record.staffName} submitted the closing form. Cash match: ${record.cashMatchesSystem}. Store closed: ${record.storeClosedStatus}. Failed confirmations: ${failedItems}. Review: ${buildDashboardUrl(ctx.req, input.origin)}`,
        });
      }

      return { success: true } as const;
    }),
    submitEndOfDay: protectedProcedure.input(endOfDayReportSchema).mutation(async ({ ctx, input }) => {
      const businessDate = requireCurrentStaffBusinessDate(input.businessDate, ctx.storeTimezone);
      const record = await createEndOfDayReport({
        storeId: ctx.user.storeId,
        ...input,
        businessDate,
        cups4oz: input.cups4ozHere + input.cups4ozToGo,
        cups8oz: input.cups8ozHere + input.cups8ozToGo,
        cupsPint: input.cupsPintToGo,
        cupsLiter: input.cupsLiterToGo,
        cupsPintHere: 0,
        cupsLiterHere: 0,
        cashTotal: input.cashTotal.toFixed(2),
        cardTotal: input.cardTotal.toFixed(2),
        zelleTotal: input.zelleTotal.toFixed(2),
        venmoTotal: input.venmoTotal.toFixed(2),
        sampleOunces: (input.sampleOunces ?? 0).toFixed(2),
        wasteOunces: (input.wasteOunces ?? 0).toFixed(2),
        wasteNotes: input.wasteNotes ?? "",
        lowItemNotes: input.lowItemNotes ?? "",
        generalNotes: input.generalNotes ?? "",
        submittedByUserId: ctx.user.id,
      });

      const totalSales = input.cashTotal + input.cardTotal + input.zelleTotal + input.venmoTotal;
      if (input.notifyOwner) {
        await notifyOwner({
          title: `Closing submission recorded for ${record.businessDate}`,
          content: `${record.staffName} submitted the closing sales report. Total sales: $${totalSales.toFixed(2)}. Review: ${buildDashboardUrl(ctx.req, input.origin)}`,
        });
      }

    return { success: true } as const;
    }),
    adminRetroactiveClosingStatus: adminProcedure
      .input(z.object({ businessDate: requiredBusinessDateSchema }))
      .query(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "The current store is not active" });
        try {
          return await getRetroactiveClosingStatus({ storeId: store.id, businessDate: input.businessDate, timeZone: store.timezone });
        } catch (error) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "Unable to read the selected historical date" });
        }
      }),
    saveAdminRetroactiveClosing: adminProcedure
      .input(z.object({
        businessDate: requiredBusinessDateSchema,
        mode: z.enum(["weights_only", "complete"]),
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
        reason: z.string().min(12).max(500),
        source: z.enum(["original_closing_form", "operator_statement", "historical_ledger"]),
        staffName: z.string().min(1).max(160),
        checklistAnswers: z.array(checklistAnswerSchema).default([]),
        report: z.object({
          staffName: z.string().min(1).max(160),
          cashCounted: z.number().min(0),
          cashMatchesSystem: z.enum(["Yes", "No"]),
          cups4ozHere: z.number().int().min(0), cups4ozToGo: z.number().int().min(0),
          cups8ozHere: z.number().int().min(0), cups8ozToGo: z.number().int().min(0),
          cupsPintHere: z.number().int().min(0), cupsPintToGo: z.number().int().min(0),
          cupsLiterHere: z.number().int().min(0), cupsLiterToGo: z.number().int().min(0),
          cashTotal: z.number().min(0), cardTotal: z.number().min(0), zelleTotal: z.number().min(0), venmoTotal: z.number().min(0),
          sampleOunces: z.number().min(0), wasteOunces: z.number().min(0),
          wasteNotes: z.string().max(4000).optional(), lowItemNotes: z.string().max(4000).optional(), generalNotes: z.string().max(4000).optional(),
        }).optional(),
        weights: z.array(readyMadeGelatoEntrySchema).min(1).max(100),
      }))
      .mutation(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "The current store is not active" });
        try {
          return await saveRetroactiveClosing({
            storeId: store.id,
            submittedByUserId: ctx.user.id,
            timeZone: store.timezone,
            businessDate: input.businessDate,
            mode: input.mode,
            expectedRevision: input.expectedRevision,
            reason: input.reason,
            source: input.source,
            staffName: input.staffName,
            checklistAnswers: input.checklistAnswers,
            report: input.report,
            weights: input.weights,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unable to save the retroactive closing";
          const code = message.includes("changed") || message.includes("already has closing data") || message.includes("overwritten") ? "CONFLICT" : message === "Database not available" ? "INTERNAL_SERVER_ERROR" : "BAD_REQUEST";
          throw new TRPCError({ code, message });
        }
      }),
  }),
  frigate: router({
    submitGlassObservation: glassMachine.input(z.object({ record: glassRecordSchema })).mutation(async ({ctx,input}) => {
      return saveGlassObservation(new PlatformGlassStore(), ctx.glassStore.id, ctx.glassStore.timezone, input.record);
    }),
    glassDayReceipt: glassMachine.input(glassDayInput).mutation(async ({ctx,input}) => {
      return glassDayView(new PlatformGlassStore(), ctx.glassStore.id, input.deviceId, input.businessDate, ctx.glassStore.timezone);
    }),
    submitCounts: publicProcedure
      .input(z.object({
        apiKey: z.string().min(1),
        businessDate: requiredBusinessDateSchema,
        cameraName: z.string().min(1).default("handoff"),
        cupsDetected: z.number().int().min(0),
        peopleEntries: z.number().int().min(0).default(0),
        sourceDetail: z.string().optional().default(""),
        sourceEventId: z.string().min(8).max(128),
        sourceEventAt: z.string().datetime({ offset: false }),
      }))
      .mutation(async ({ ctx, input }) => {
        const clientKey = credentialClientKey(ctx.req);
        enforceCredentialRateLimit("frigate", clientKey);
        const store = await resolveFrigateStore(input.apiKey);
        if (!store) {
          recordCredentialFailure("frigate", clientKey);
          throw new Error("Unauthorized");
        }
        clearCredentialFailures("frigate", clientKey);
        const sourceEventAt = normalizeFrigateEventAt(input.sourceEventAt);
        if (!sourceEventAt || sourceEventAt.getTime() > Date.now() + 5 * 60 * 1_000) {
          throw new Error("Invalid Frigate source event timestamp");
        }
        const result = await upsertFrigateCupCount({
          storeId: store.id,
          businessDate: input.businessDate,
          cameraName: input.cameraName,
          cupsDetected: input.cupsDetected,
          peopleEntries: input.peopleEntries,
          sourceDetail: input.sourceDetail,
          sourceEventId: input.sourceEventId,
          sourceEventAt,
        });
        return { success: true, disposition: result.disposition } as const;
      }),
    localLedgerCapabilities: publicProcedure.query(() => ({
      protocol: LOCAL_LEDGER_PROTOCOL, externalAiRequired: false, browserRequired: false,
      durableIngestionProtocol: "ojala_native_evidence_ingestion_v1",
      sizeClassificationProtocol: "ojala_reference_sizes_v1", sizeAssignmentsRequireLocalCalibration: true,
      counterSizeCalibrationSha256: counterSizeCalibration.modelSha256,
      counterSizeClassificationProtocol: "ojala_counter_references_v1",
      provisionalSizeClassificationProtocol: "ojala_body_templates_v1", provisionalSizeAssignmentsExplicit: true,
      ownerSizeReviewProtocol: "ojala_owner_size_review_v1", ownerReviewDoesNotCertifyDelivery: true,
      scopedByCredential: true, uniquePhysicalDeliveryCountCreated: false,
      persistedReadbackRequired: true, imageUploadsIncluded: false,
      initialWritePolicy: "conditional_create_then_readback" as const,
    })),
    submitLocalCupLedger: publicProcedure
      .input(localLedgerInputSchema.extend({ apiKey: z.string().min(1) }))
      .mutation(async ({ctx,input}) => {
        const clientKey=credentialClientKey(ctx.req);enforceCredentialRateLimit("frigate",clientKey);
        const store=await resolveFrigateStore(input.apiKey);
        if(!store){recordCredentialFailure("frigate",clientKey);throw new TRPCError({code:"UNAUTHORIZED",message:"Unauthorized"});}
        clearCredentialFailures("frigate",clientKey);
        let parsed;
        try{parsed=parseLocalLedger({sequence:input.sequence,documentJson:input.documentJson,documentSha256:input.documentSha256},store.timezone);}
        catch{throw new TRPCError({code:"BAD_REQUEST",message:"Invalid local detection ledger"});}
        try{return await saveLocalLedger(new PlatformLocalLedgerStore(),parsed,store.id,store.timezone);}
        catch(error){
          throw new TRPCError(localLedgerRouteFailure(error,"submit"));
        }
      }),
    evidenceIngestionCapabilities: publicProcedure.query(() => ({
      protocol: "ojala_native_evidence_ingestion_v1", credentialScoped: true, browserRequired: false,
      externalAiRequired: false, persistedReadbackRequired: true, validationRequiredForReceipt: false,
      preservesNativeLedgerFences: true, createsPhysicalCounts: false, createsSales: false,
      observationBatchEndpoint: "frigate.ingestLocalCupObservationBatch",
      observationReceiptEndpoint: "frigate.localCupObservationInboxReceipt",
      observationReceiptProtocol: "ojala_native_observation_inbox_receipt_v1",
      photoEndpoint: "frigate.ingestLocalCupEvidence",
      photoReceiptEndpoint: "frigate.localCupEvidenceInboxReceipt",
      photoReceiptProtocol: "ojala_native_evidence_inbox_receipt_v1",
      authority: "ingestion_only", automaticValidation: false,
    })),
    beelinkPickupCapabilities: publicProcedure.query(() => ({
      protocol: BEELINK_PICKUP_PROTOCOL, authority: "provisional_local_pickups" as const,
    })),
    ingestBeelinkPickups: glassMachine.input(beelinkPickupWriteInput).mutation(async ({ ctx, input }) => {
      const { apiKey: _apiKey, ...report } = input;
      return saveBeelinkPickups(new PlatformBeelinkPickupReadingsStore(ctx.glassStore.id), report, ctx.glassStore);
    }),
    beelinkPickupReceipt: glassMachine.input(beelinkPickupScopeInput.extend({ apiKey: z.string().min(1).max(2048) })).mutation(async ({ ctx, input }) => {
      const { deviceId, businessDate } = input;
      return { receipt: await readBeelinkPickups(
        new PlatformBeelinkPickupReadingsStore(ctx.glassStore.id), { deviceId, businessDate }, ctx.glassStore) };
    }),
    visibleCupReadingsCapabilities: publicProcedure.query(() => ({
      protocol: "ojala_visible_cup_readings_v1", receiptProtocol: "ojala_visible_cup_readings_receipt_v1",
      authority: "visible_snapshot_only", credentialScoped: true, browserRequired: false,
      ingestionEndpoint: "frigate.ingestVisibleCupReadings", receiptEndpoint: "frigate.visibleCupReadingsReceipt",
      createsPhysicalCounts: false, createsSales: false, sumsSnapshots: false,
    })),
    ingestVisibleCupReadings: publicProcedure.input(visibleCupReadingsInput).mutation(async ({ctx,input}) => {
      const clientKey=credentialClientKey(ctx.req);enforceCredentialRateLimit("frigate",clientKey);
      const store=await resolveFrigateStore(input.apiKey);
      if(!store){recordCredentialFailure("frigate",clientKey);throw new TRPCError({code:"UNAUTHORIZED",message:"Unauthorized"});}
      clearCredentialFailures("frigate",clientKey);
      try{return await ingestVisibleCupReadings(new PlatformVisibleCupReadingsStore(store.id),{deviceId:input.deviceId,jsonlText:input.jsonlText},store);}
      catch(error){
        if (!(error instanceof VisibleCupReadingsError) || error.code === "INTERNAL_SERVER_ERROR")
          console.warn("[frigate.ingestVisibleCupReadings] persistence unconfirmed", error instanceof VisibleCupReadingsError ? error.diagnostic ?? localLedgerFailureDiagnostic(error) : localLedgerFailureDiagnostic(error));
        if(error instanceof VisibleCupReadingsError)throw new TRPCError({code:error.code,message:error.message});
        throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"Visible cup readings persistence unconfirmed"});}
    }),
    visibleCupReadingsReceipt: publicProcedure.input(z.object({apiKey:z.string().min(1).max(2048),deviceId:z.string().uuid(),businessDate:requiredBusinessDateSchema}).strict()).mutation(async ({ctx,input}) => {
      const clientKey=credentialClientKey(ctx.req);enforceCredentialRateLimit("frigate",clientKey);
      const store=await resolveFrigateStore(input.apiKey);
      if(!store){recordCredentialFailure("frigate",clientKey);throw new TRPCError({code:"UNAUTHORIZED",message:"Unauthorized"});}
      clearCredentialFailures("frigate",clientKey);
      try{return {receipt:await readVisibleCupReadings(new PlatformVisibleCupReadingsStore(store.id),{storeId:store.id,deviceId:input.deviceId,businessDate:input.businessDate},store.timezone)};}
      catch(error){
        console.warn("[frigate.visibleCupReadingsReceipt] readback unavailable", error instanceof VisibleCupReadingsError ? error.diagnostic ?? localLedgerFailureDiagnostic(error) : localLedgerFailureDiagnostic(error));
        throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"Visible cup readings readback unavailable"});}
    }),
    localCupObservationInboxReceipt: publicProcedure.input(nativeObservationInboxReceiptInput).mutation(async ({ ctx, input }) => {
      const clientKey = credentialClientKey(ctx.req); enforceCredentialRateLimit("frigate", clientKey);
      const store = await resolveFrigateStore(input.apiKey);
      if (!store) { recordCredentialFailure("frigate", clientKey); throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" }); }
      clearCredentialFailures("frigate", clientKey);
      try {
        return { receipt: await readNativeObservationInboxReceipt(new PlatformNativeEvidenceInboxStore(store.id), {
          storeId: store.id, deviceId: input.deviceId, businessDate: input.businessDate,
          sequence: input.sequence, documentSha256: input.documentSha256,
        }, store.timezone) };
      } catch (error) {
        if (error instanceof NativeObservationInboxError) throw new TRPCError({ code: error.code, message: error.message });
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Observation inbox readback unavailable; no receipt confirmed" });
      }
    }),
    ingestLocalCupObservationBatch: publicProcedure
      .input(nativeObservationInboxInput)
      .mutation(async ({ ctx, input }) => {
        const clientKey = credentialClientKey(ctx.req);
        enforceCredentialRateLimit("frigate", clientKey);
        const store = await resolveFrigateStore(input.apiKey);
        if (!store) {
          recordCredentialFailure("frigate", clientKey);
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
        }
        clearCredentialFailures("frigate", clientKey);
        try {
          const revisionStore = new PlatformNativeEvidenceInboxStore(store.id);
          const result = await ingestNativeObservationInbox(revisionStore, {
            sequence: input.sequence,
            documentJson: input.documentJson,
            documentSha256: input.documentSha256,
          }, store);
          await registerConfirmedObservationInboxLatest(new PlatformNativeObservationInboxLatestStore(store.id), revisionStore, {
            storeId: store.id, deviceId: result.receipt.deviceId, businessDate: result.receipt.businessDate,
            sequence: result.receipt.sequence, documentSha256: result.receipt.documentSha256,
          }, store.timezone);
          return result;
        } catch (error) {
          if (error instanceof NativeObservationInboxError) {
            throw new TRPCError({ code: error.code, message: error.message });
          }
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR",
            message: "Observation inbox persistence was not confirmed; no receipt issued" });
        }
      }),
    localCupLedgerReceipt: publicProcedure
      .input(z.object({apiKey:z.string().min(1),businessDate:requiredBusinessDateSchema,deviceId:z.string().uuid()}))
      .mutation(async ({ctx,input}) => {
        const clientKey=credentialClientKey(ctx.req);enforceCredentialRateLimit("frigate",clientKey);
        const store=await resolveFrigateStore(input.apiKey);
        if(!store){recordCredentialFailure("frigate",clientKey);throw new TRPCError({code:"UNAUTHORIZED",message:"Unauthorized"});}
        clearCredentialFailures("frigate",clientKey);
        try{return {receipt:await readLocalLedgerReceipt(new PlatformLocalLedgerStore(),store.id,input.deviceId,input.businessDate,store.timezone)};}
        catch(error){throw new TRPCError(localLedgerRouteFailure(error,"receipt"));}
      }),
    directionalHandoffCapabilities: publicProcedure.query(() => ({
      protocol: DIRECTIONAL_HANDOFF_PROTOCOL,
      receiptProtocol: DIRECTIONAL_HANDOFF_RECEIPT_PROTOCOL,
      credentialScoped: true,
      browserRequired: false,
      externalAiRequired: false,
      requiresPersistedLocalObservation: true,
      persistedReadbackRequired: true,
      createsSales: false,
      createsReviewedPhysicalCounts: false,
    })),
    submitDirectionalHandoffs: publicProcedure
      .input(directionalHandoffInputSchema.extend({ apiKey: z.string().min(1).max(2048) }))
      .mutation(async ({ ctx, input }) => {
        const clientKey = credentialClientKey(ctx.req);
        enforceCredentialRateLimit("frigate", clientKey);
        const store = await resolveFrigateStore(input.apiKey);
        if (!store) {
          recordCredentialFailure("frigate", clientKey);
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
        }
        clearCredentialFailures("frigate", clientKey);
        try {
          return await saveDirectionalHandoffs(
            new PlatformDirectionalHandoffStore(),
            { sequence: input.sequence, documentJson: input.documentJson, documentSha256: input.documentSha256 },
            store.id,
            store.timezone,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : "directional_handoff_failed";
          const conflict = /conflict|stale|omitted|not_monotone|changed|policy_or_scope|windows_omitted|route_changed/i.test(message);
          const invalid = /checksum|json|policy_|document_|sample_|route_|event_|duplicate_|window_|business_date|scope|identity|evidence_|directional_revision|directional_storage_key/i.test(message);
          if (conflict) throw new TRPCError({ code: "CONFLICT", message: "Directional handoff revision conflict; reconcile before retrying" });
          if (invalid) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid directional handoff document" });
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Directional handoff storage unavailable; no receipt confirmed" });
        }
      }),
    directionalHandoffReceipt: publicProcedure
      .input(z.object({ apiKey: z.string().min(1).max(2048), deviceId: z.string().uuid(), businessDate: requiredBusinessDateSchema }).strict())
      .mutation(async ({ ctx, input }) => {
        const clientKey = credentialClientKey(ctx.req);
        enforceCredentialRateLimit("frigate", clientKey);
        const store = await resolveFrigateStore(input.apiKey);
        if (!store) {
          recordCredentialFailure("frigate", clientKey);
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
        }
        clearCredentialFailures("frigate", clientKey);
        try {
          return { receipt: await readDirectionalHandoffReceipt(new PlatformDirectionalHandoffStore(), store.id, input.deviceId, input.businessDate, store.timezone) };
        } catch {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Directional handoff receipt is not available" });
        }
      }),
    counterPickupCapabilities: publicProcedure.query(() => ({
      protocol: COUNTER_PICKUP_PROTOCOL,
      receiptProtocol: COUNTER_PICKUP_RECEIPT_PROTOCOL,
      credentialScoped: true,
      browserRequired: false,
      externalAiRequired: false,
      requiresPersistedLocalObservation: true,
      requiresPersistedNativePhoto: true,
      persistedReadbackRequired: true,
      createsSales: false,
      createsReviewedPhysicalCounts: false,
    })),
    submitCounterPickups: publicProcedure
      .input(counterPickupInputSchema.extend({ apiKey: z.string().min(1).max(2048) }))
      .mutation(async ({ ctx, input }) => {
        const clientKey = credentialClientKey(ctx.req);
        enforceCredentialRateLimit("frigate", clientKey);
        const store = await resolveFrigateStore(input.apiKey);
        if (!store) {
          recordCredentialFailure("frigate", clientKey);
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
        }
        clearCredentialFailures("frigate", clientKey);
        try {
          return await saveCounterPickups(
            new PlatformCounterPickupStore(),
            { sequence: input.sequence, documentJson: input.documentJson, documentSha256: input.documentSha256 },
            store.id,
            store.timezone,
            counterPickupPhotoReader,
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : "counter_pickup_failed";
          const conflict = /conflict|stale|omitted|changed|policy_or_scope|revision|readback/i.test(message);
          const invalid = /checksum|json|policy_|document_|sample_|segment_|record_|event_|duplicate_|business_date|scope|identity|native_binding|persisted_(observation|photo)|source_conflict|source_invalid|seed_|pickup_|counter_pickup_storage_key/i.test(message);
          if (conflict) throw new TRPCError({ code: "CONFLICT", message: "Counter pickup revision conflict; read the exact receipt before retrying" });
          if (invalid) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid optical pickup document or persisted native evidence" });
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Counter pickup storage unavailable; no receipt confirmed" });
        }
      }),
    counterPickupReceipt: publicProcedure
      .input(z.object({ apiKey: z.string().min(1).max(2048), deviceId: z.string().uuid(), businessDate: requiredBusinessDateSchema }).strict())
      .mutation(async ({ ctx, input }) => {
        const clientKey = credentialClientKey(ctx.req);
        enforceCredentialRateLimit("frigate", clientKey);
        const store = await resolveFrigateStore(input.apiKey);
        if (!store) {
          recordCredentialFailure("frigate", clientKey);
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
        }
        clearCredentialFailures("frigate", clientKey);
        try {
          return { receipt: await readCounterPickupReceipt(new PlatformCounterPickupStore(), store.id, input.deviceId, input.businessDate, store.timezone, counterPickupPhotoReader) };
        } catch {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Counter pickup receipt is not available" });
        }
      }),
    localEvidenceCapabilities: publicProcedure.query(()=>({protocol:NATIVE_EVIDENCE_PROTOCOL,durableIngestionProtocol:"ojala_native_evidence_ingestion_v1",receiptProtocol:"ojala_local_cup_evidence_receipt_v1",automaticValidationProtocol:NATIVE_AUTOMATIC_VALIDATION_PROTOCOL,validationBlockerProtocol:"ojala_local_validation_blocker_v1",objectFenceProtocol:"ojala_local_ledger_object_fence_v1",finalizationObjectFenceRequired:true,analysisModel:NATIVE_LOCAL_PROOF_MODEL,finalizeEndpoint:"frigate.finalizeLocalCupEvidence",finalizeRequired:true,humanApprovalRequired:false,scopedByCredential:true,credentialScoped:true,browserRequired:false,externalAiRequired:false,requiresPersistedLocalObservation:true,persistedReadbackRequired:true,source:"verified_snapshot",createsPhysicalCounts:false})),
    localCupEvidenceInboxReceipt: publicProcedure.input(nativeEvidenceInboxReceiptInput).mutation(async ({ ctx, input }) => {
      const clientKey = credentialClientKey(ctx.req); enforceCredentialRateLimit("frigate", clientKey);
      const store = await resolveFrigateStore(input.apiKey);
      if (!store) { recordCredentialFailure("frigate", clientKey); throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" }); }
      clearCredentialFailures("frigate", clientKey);
      try {
        return { receipt: await readNativeEvidenceInboxReceipt(input, store, {
          readCapture: getHandoffVisualEventByCapture, readById: getHandoffVisualEventById,
        }) };
      } catch (error) {
        if (error instanceof NativeEvidenceInboxError) throw new TRPCError({ code: error.code, message: error.message });
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Inbox SQL receipt readback unavailable" });
      }
    }),
    ingestLocalCupEvidence: publicProcedure.input(nativeEvidenceInboxInput).mutation(async ({ ctx, input }) => {
      const clientKey = credentialClientKey(ctx.req);
      enforceCredentialRateLimit("frigate", clientKey);
      const store = await resolveFrigateStore(input.apiKey);
      if (!store) {
        recordCredentialFailure("frigate", clientKey);
        throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
      }
      clearCredentialFailures("frigate", clientKey);
      // Sender observation is an envelope, never a ledger read or CV authority.
      // This route has no daily stored-ledger check, fence or finalization call.
      try {
        return await ingestNativeEvidenceInbox(input, store, {
          readCapture: getHandoffVisualEventByCapture,
          readById: getHandoffVisualEventById,
          process: processHandoffVisualEvent,
        });
      } catch (error) {
        if (error instanceof NativeEvidenceInboxError) {
          throw new TRPCError({ code: error.code, message: error.message });
        }
        if (error instanceof TRPCError) throw error;
        const message = error instanceof Error ? error.message : "inbox_storage_unavailable";
        const conflict = /conflict|already reserved|identity|provenance|changed/i.test(message);
        throw new TRPCError({ code: conflict ? "CONFLICT" : "INTERNAL_SERVER_ERROR",
          message: conflict ? "Inbox capture identity or provenance conflicts with existing evidence"
            : "Inbox persistence was not confirmed; no receipt issued" });
      }
    }),
    submitLocalCupEvidence: publicProcedure.input(nativeEvidenceUpload.extend({apiKey:z.string().min(1).max(2048)})).mutation(async({ctx,input})=>{
      const clientKey=credentialClientKey(ctx.req);enforceCredentialRateLimit("frigate",clientKey);
      const store=await resolveFrigateStore(input.apiKey);
      if(!store){recordCredentialFailure("frigate",clientKey);throw new TRPCError({code:"UNAUTHORIZED",message:"Unauthorized"});}
      clearCredentialFailures("frigate",clientKey);
      const original=await readLocalEvidenceObservation(new PlatformLocalLedgerStore(),store.id,input.deviceId,input.businessDate,input.observationId,store.timezone)
        .catch(error => { throw new TRPCError(localLedgerRouteFailure(error,"receipt")); });
      let observation;let metadata;
      try{observation=requireEvidenceObservation(original,input,true);metadata=validateNativeEvidence(observation,input,store.timezone);}
      catch{throw new TRPCError({code:"BAD_REQUEST",message:"Evidence must match its persisted local observation"});}
      // No deferred source envelope: neither this call nor the AI worker may analyze this upload.
      const result=await processHandoffVisualEvent({storeId:store.id,storeTimeZone:store.timezone,metadata,imageDataUrl:input.imageDataUrl,evidenceOrigin:"verified_snapshot",sourceDetail:localEvidenceSource(observation),requiredSourceDetail:localEvidenceSource(observation),deferAnalysis:true});
      let row: Awaited<ReturnType<typeof getHandoffVisualEventById>> | null=await getHandoffVisualEventById({id:result.eventId,storeId:store.id});
      if(!row)throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"Native photo row is not available"});
      if(!row.imageKey)throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"Native photo not confirmed in storage"});
      let finalizationFence: NonNullable<Awaited<ReturnType<typeof finalizeLocalCupEvidence>>>["nativeObjectFence"] | undefined;
      // Storage succeeded even when processHandoffVisualEvent withheld local
      // validation for a zone mismatch. Reread the blocker from that same row;
      // do not turn an uploaded image into a 500 or invite another upload.
      const storedReceipt=nativeEvidenceReceipt(row,observation,store.id);
      if(storedReceipt?.validationBlocker){
        return {success:true,receipt:storedReceipt,validationBlocked:true,
          disposition:storedReceipt.validationBlocker.reason,retryable:false};
      }
      if (row?.analysisStatus === "pending_review") {
        try {
          const proof=buildNativeAutomaticValidationProof(observation,row,store.timezone);
          const finalized=await finalizeLocalCupEvidence({id:row.id,storeId:store.id,sourceDetail:localEvidenceSource(observation),imageSha256:observation.sameFrameEvidence!.imageSha256,proof,expectedRow:row,timeZone:store.timezone});
          finalizationFence=finalized?.nativeObjectFence;
          row=finalized;
          if (!row) throw new Error("automatic_validation_conflict");
        } catch (error) {
          if(error instanceof NativeLedgerFenceHoldError)throw new TRPCError({code:"CONFLICT",message:`${error.blockerCode}; ledger fence requires reconciliation; token ${error.fenceToken}. Do not repeat upload or finalization.`});
          throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"Native photo persisted but automatic local validation was not confirmed; read the receipt before retrying"});
        }
      }
      const receipt=nativeEvidenceReceipt(row,observation,store.id);
      if(!receipt)throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"Native photo not confirmed in storage"});
      return {success:true,receipt,...(finalizationFence?{objectFence:finalizationFence,sqlOutcome:"committed_readback_confirmed" as const,retryable:false as const}:{})};
    }),
    finalizeLocalCupEvidence: publicProcedure.input(nativeEvidenceIdentity.extend({apiKey:z.string().min(1).max(2048)})).mutation(async({ctx,input})=>{
      const clientKey=credentialClientKey(ctx.req);enforceCredentialRateLimit("frigate",clientKey);
      const store=await resolveFrigateStore(input.apiKey);
      if(!store){recordCredentialFailure("frigate",clientKey);throw new TRPCError({code:"UNAUTHORIZED",message:"Unauthorized"});}
      clearCredentialFailures("frigate",clientKey);
      const original=await readLocalEvidenceObservation(new PlatformLocalLedgerStore(),store.id,input.deviceId,input.businessDate,input.observationId,store.timezone)
        .catch(error => { throw new TRPCError(localLedgerRouteFailure(error,"receipt")); });
      let observation;try{observation=requireEvidenceObservation(original,input,true);}catch{throw new TRPCError({code:"BAD_REQUEST",message:"Persisted local observation unavailable"});}
      let row: Awaited<ReturnType<typeof getHandoffVisualEventByCapture>> | null=await getHandoffVisualEventByCapture({storeId:store.id,businessDate:observation.businessDate,cameraName:observation.cameraName,cupEventId:observation.sourceEventId});
      if(!row)throw new TRPCError({code:"CONFLICT",message:"Native photo row is not available"});
      let finalizationFence: NonNullable<Awaited<ReturnType<typeof finalizeLocalCupEvidence>>>["nativeObjectFence"] | undefined;
      try{
        const storedReceipt=nativeEvidenceReceipt(row,observation,store.id);
        if(storedReceipt?.validationBlocker){
          return {success:false,receipt:storedReceipt,validationBlocked:true,
            disposition:storedReceipt.validationBlocker.reason,retryable:false};
        }
        if(row.analysisStatus==="pending_review"){
          const proof=buildNativeAutomaticValidationProof(observation,row,store.timezone);
          const finalized=await finalizeLocalCupEvidence({id:row.id,storeId:store.id,sourceDetail:localEvidenceSource(observation),imageSha256:observation.sameFrameEvidence!.imageSha256,proof,expectedRow:row,timeZone:store.timezone});
          finalizationFence=finalized?.nativeObjectFence;
          row=finalized;
          if(!row)throw new Error("automatic_validation_conflict");
        }
        const receipt=nativeEvidenceReceipt(row,observation,store.id);
        if(!receipt)throw new Error("native_receipt_unavailable");
        return {success:true,receipt,...(finalizationFence?{objectFence:finalizationFence,sqlOutcome:"committed_readback_confirmed" as const,retryable:false as const}:{})};
      }catch(error){
        if(error instanceof NativeLedgerFenceHoldError)throw new TRPCError({code:"CONFLICT",message:`${error.blockerCode}; ledger fence requires reconciliation; token ${error.fenceToken}. Do not repeat finalization.`});
        const message=error instanceof Error?error.message:"native_validation_conflict";
        const conflict=/conflict|mismatch|manager|proof_required|source_conflict/i.test(message);
        throw new TRPCError({code:conflict?"CONFLICT":"INTERNAL_SERVER_ERROR",message:message.includes("manager")?"Native photo has a manager decision and was not overwritten":"Native photo automatic validation was not confirmed; no receipt issued"});
      }
    }),
    localCupEvidenceReceipt: publicProcedure.input(nativeEvidenceIdentity.extend({apiKey:z.string().min(1).max(2048)})).mutation(async({ctx,input})=>{
      const clientKey=credentialClientKey(ctx.req);enforceCredentialRateLimit("frigate",clientKey);
      const store=await resolveFrigateStore(input.apiKey);
      if(!store){recordCredentialFailure("frigate",clientKey);throw new TRPCError({code:"UNAUTHORIZED",message:"Unauthorized"});}
      clearCredentialFailures("frigate",clientKey);
      const original=await readLocalEvidenceObservation(new PlatformLocalLedgerStore(),store.id,input.deviceId,input.businessDate,input.observationId,store.timezone)
        .catch(error => { throw new TRPCError(localLedgerRouteFailure(error,"receipt")); });
      let observation;try{observation=requireEvidenceObservation(original,input);}catch{throw new TRPCError({code:"BAD_REQUEST",message:"Persisted local observation unavailable"});}
      const row=await getHandoffVisualEventByCapture({storeId:store.id,businessDate:observation.businessDate,cameraName:observation.cameraName,cupEventId:observation.sourceEventId});
      try{return {receipt:nativeEvidenceReceipt(row,observation,store.id)};}catch{throw new TRPCError({code:"CONFLICT",message:"Photo provenance conflicts; no native receipt issued"});}
    }),
    ingestionCapabilities: publicProcedure.query(() => ({
      protocol: HANDOFF_RECEIPT_PROTOCOL, receiptModes: ["after_analysis", "after_storage"],
      scopedByCredential: true, physicalCupCountCreatedByVisualIngestion: false,
    })),
    submitHandoffVisual: publicProcedure
      .input(z.object({
        apiKey: z.string().min(1),
        receiptMode: z.enum(["after_analysis", "after_storage"]).optional().default("after_analysis"),
        imageDataUrl: z.string().min(32).max(12 * 1024 * 1024),
        capture: z.object({
          schema_version: z.union([z.literal(2), z.literal(3)]).optional(),
          camera: z.literal("handoff"),
          cup_zone: z.literal("handoff_zone"),
          cup_event_id: z.string().min(8).max(128),
          captured_at_utc: z.string().min(20).max(40),
          image_sha256: z.string().regex(/^[a-f0-9]{64}$/),
          zone_geometry: z.array(z.object({ x: z.number(), y: z.number() })).min(3).max(16).optional(),
          zone_config_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
          image_dimensions: z.object({ width: z.number().int(), height: z.number().int() }).optional(),
        }),
        sourceDetail: z.string().max(500).optional().default("verified_snapshot"),
      }))
      .mutation(async ({ ctx, input }) => {
        const clientKey = credentialClientKey(ctx.req);
        enforceCredentialRateLimit("frigate", clientKey);
        const store = await resolveFrigateStore(input.apiKey);
        if (!store) {
          recordCredentialFailure("frigate", clientKey);
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Unauthorized" });
        }
        clearCredentialFailures("frigate", clientKey);
        if (isNativeLocalEvidenceSource(input.sourceDetail) || isNativeEvidenceInboxSource(input.sourceDetail)) {
          throw new TRPCError({ code: "CONFLICT", message: "Local evidence requires its credential-scoped route" });
        }

        const metadata = parseHandoffCaptureMetadata({
          camera: input.capture.camera,
          cupZone: input.capture.cup_zone,
          cupEventId: input.capture.cup_event_id,
          capturedAtUtc: input.capture.captured_at_utc,
          imageSha256: input.capture.image_sha256,
          schemaVersion: input.capture.schema_version,
          zoneGeometry: input.capture.zone_geometry,
          zoneConfigSha256: input.capture.zone_config_sha256,
          imageDimensions: input.capture.image_dimensions,
        });
        if (metadata.capturedAt.getTime() > Date.now() + 5 * 60 * 1_000) {
          throw new Error("Invalid handoff image timestamp");
        }

        const result = await processHandoffVisualEvent({
          storeId: store.id,
          storeTimeZone: store.timezone,
          metadata,
          imageDataUrl: input.imageDataUrl,
          evidenceOrigin: "verified_snapshot",
          sourceDetail: input.receiptMode === "after_storage"
            ? deferredHandoffSource(input.sourceDetail) : input.sourceDetail,
          deferAnalysis: input.receiptMode === "after_storage",
        });

        if (input.receiptMode === "after_storage") {
          const persisted = await getHandoffVisualEventById({ id: result.eventId, storeId: store.id });
          if (!persisted) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Persisted receipt unavailable" });
          const receipt = persistedHandoffReceipt(persisted, {
            storeId: store.id, businessDate: getBusinessDate(metadata.capturedAt, store.timezone), metadata,
          });
          return { success: true, ...result, status: persisted.analysisStatus, retryable: false, receipt } as const;
        }
        return { success: true, ...result } as const;
      }),
  }),
  timeclock: router({
    clockIn: protectedProcedure
      .input(z.object({ staffName: staffAttendanceNameSchema }))
      .mutation(async ({ ctx, input }) => {
        const entry = await clockInStaff({
          storeId: ctx.user.storeId,
          staffName: input.staffName,
          submittedByUserId: ctx.user.id,
        });

        return {
          success: true,
          entry,
          businessDate: getPacificBusinessDate(new Date(entry.clockInAt)),
        } as const;
      }),
    clockOut: protectedProcedure
      .input(z.object({ staffName: staffAttendanceNameSchema }))
      .mutation(async ({ ctx, input }) => {
        const entry = await clockOutStaff({
          storeId: ctx.user.storeId,
          staffName: input.staffName,
          submittedByUserId: ctx.user.id,
        });

        return {
          success: true,
          entry,
          businessDate: entry.businessDate,
        } as const;
      }),
    todayStatus: protectedProcedure
      .input(z.object({ businessDate: requiredBusinessDateSchema.optional() }).optional())
      .query(async ({ ctx, input }) => {
        const businessDate = input?.businessDate ?? getPacificBusinessDate();
        const staff = await getTodayAttendance(businessDate, ctx.user.storeId);

        return {
          businessDate,
          staff,
        } as const;
      }),
    weeklyHours: adminProcedure
      .input(weeklyAttendanceRangeSchema)
      .query(async ({ ctx, input }) => {
        const endDate = input?.endDate ?? getPacificBusinessDate();
        const startDate = input?.startDate ?? getPacificSundayWeekStart(endDate);
        return getWeeklyAttendanceSummary({ startDate, endDate, storeId: ctx.user.storeId });
      }),
    timeBook: adminProcedure
      .input(weeklyAttendanceRangeSchema)
      .query(async ({ ctx, input }) => {
        const endDate = input?.endDate ?? getPacificBusinessDate();
        const startDate = input?.startDate ?? getPacificSundayWeekStart(endDate);
        return getAttendanceTimeBook({ startDate, endDate, storeId: ctx.user.storeId });
      }),
    saveEntry: adminProcedure
      .input(
        z.object({
          entryId: z.number().int().positive().optional(),
          staffName: staffAttendanceNameSchema,
          businessDate: requiredBusinessDateSchema,
          clockInTime: staffAttendanceTimeSchema,
          clockOutTime: staffAttendanceTimeSchema.nullish(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const entry = await saveAttendanceEntry({
          storeId: ctx.user.storeId,
          entryId: input.entryId,
          staffName: input.staffName,
          businessDate: input.businessDate,
          clockInAt: getBusinessDateTimeTimestamp(input.businessDate, input.clockInTime),
          clockOutAt:
            input.clockOutTime && input.clockOutTime.trim().length > 0
              ? getBusinessDateTimeTimestamp(input.businessDate, input.clockOutTime)
              : null,
          submittedByUserId: ctx.user.id,
        });

        return {
          success: true,
          entry,
        } as const;
      }),
  }),
  dashboard: router({
    shiftCupCounts: adminProcedure
      .input(z.object({ businessDate: comparisonBusinessDateSchema }).strict())
      .query(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "Tienda no disponible." });
        try { validateShiftCupDate(input.businessDate, store.timezone); }
        catch { throw new TRPCError({ code: "BAD_REQUEST", message: "Fecha de operación inválida." }); }
        return readShiftCupCounts(new PlatformComparisonSourcesStore(store.id, "shift-cup-counts"), store.id, input.businessDate);
      }),
    saveShiftCupCounts: adminProcedure
      .input(z.object({
        businessDate: comparisonBusinessDateSchema,
        expectedRevision: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
        counts: z.object({
          chico: z.number().int().min(0).max(10000),
          mediano: z.number().int().min(0).max(10000),
          pint: z.number().int().min(0).max(10000),
          litro: z.number().int().min(0).max(10000),
        }).strict(),
      }).strict())
      .mutation(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "Tienda no disponible." });
        try { validateShiftCupDate(input.businessDate, store.timezone); }
        catch { throw new TRPCError({ code: "BAD_REQUEST", message: "Fecha de operación inválida." }); }
        try {
          return await saveShiftCupCounts(new PlatformComparisonSourcesStore(store.id, "shift-cup-counts"), store.id, ctx.user.id, input);
        } catch (error) {
          if (error instanceof ShiftCupCountConflict) {
            throw new TRPCError({ code: "CONFLICT", message: "El conteo cambió. Carga la versión guardada y vuelve a editar." });
          }
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "No se pudo confirmar el registro. Comprueba el conteo guardado antes de reintentar.", cause: error });
        }
      }),
    daily: adminProcedure
      .input(
        z.object({
          businessDate: optionalBusinessDateSchema,
        })
      )
      .query(async ({ ctx, input }) => getDailyOperationsSnapshot(input.businessDate, ctx.user.storeId)),
    latestHandoffCameraEvidenceDate: adminProcedure
      .query(async ({ ctx }) => getLatestHandoffCameraEvidenceDate(ctx.user.storeId)),
    salesTrend: adminProcedure
      .input(
        z.object({
          days: z.number().int().min(7).max(90).default(28),
        })
      )
      .query(async ({ ctx, input }) => getSalesTrend(input.days, ctx.user.storeId)),
    weekOverWeek: adminProcedure.query(async ({ ctx }) => getWeekOverWeekSales(ctx.user.storeId)),
    inventoryAlerts: adminProcedure.query(async ({ ctx }) => getInventoryAlerts(ctx.user.storeId)),
    inventoryItems: adminProcedure.query(async ({ ctx }) => listInventoryItems(ctx.user.storeId)),
    recipes: adminProcedure.query(async ({ ctx }) => listRecipesWithCosts(ctx.user.storeId)),
    checklistQuestions: adminProcedure.input(z.object({ checklistType: checklistTypeSchema })).query(async ({ ctx, input }) => listChecklistQuestions(input.checklistType, ctx.user.storeId)),
    saveChecklistQuestion: adminProcedure.input(checklistQuestionSchema).mutation(async ({ ctx, input }) => {
      const question = await saveChecklistQuestion({ ...input, storeId: ctx.user.storeId });
      return { success: true, question } as const;
    }),
    removeChecklistQuestion: adminProcedure.input(z.object({ id: z.number().int().positive() })).mutation(async ({ ctx, input }) => removeChecklistQuestion(input.id, ctx.user.storeId)),
    saveInventoryItem: adminProcedure.input(inventoryItemSchema).mutation(async ({ ctx, input }) => {
      const item = await saveInventoryItem({
        storeId: ctx.user.storeId,
        ...input,
        costPerUnit: input.costPerUnit.toFixed(2),
        currentQuantity: input.currentQuantity.toFixed(2),
        parLevel: input.parLevel.toFixed(2),
        reorderQuantity: input.reorderQuantity.toFixed(2),
        supplier: input.supplier ?? "",
        supplierContact: input.supplierContact ?? "",
        lastCountDate: input.lastCountDate ?? "",
        notes: input.notes ?? "",
      });

      return { success: true, item } as const;
    }),
    recentNotes: adminProcedure
      .input(
        z.object({
          limit: z.number().int().min(4).max(30).default(12),
        })
      )
      .query(async ({ ctx, input }) => getRecentNotes(input.limit, ctx.user.storeId)),
    submissionHistory: adminProcedure
      .input(
        z.object({
          businessDate: optionalBusinessDateSchema,
        }).optional()
      )
      .query(async ({ ctx, input }) => listSubmissionHistoryEntries(input?.businessDate, ctx.user.storeId)),
    importReviewedCameraCount: adminProcedure
      .input(z.object({ importJson: z.string().min(2).max(REVIEWED_COUNT_IMPORT_LIMIT), evidenceReviewed: z.literal(true) }).strict())
      .mutation(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "The current store is not active" });
        let prepared: ReturnType<typeof prepareReviewedCountImport>;
        try {
          prepared = prepareReviewedCountImport(input.importJson, { storeId: store.id, userId: ctx.user.id, timezone: store.timezone });
        } catch (error) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "Invalid reviewed count" });
        }
        const saved = await importReviewedFrigateCupCount(prepared.row);
        if (!saved) throw new TRPCError({ code: "CONFLICT", message: "An existing count differs from this record. No existing count was overwritten; reconcile it before retrying." });
        return {
          success: true, transport: "authenticated_admin_import" as const,
          storeId: saved.storeId, businessDate: saved.businessDate, cameraName: saved.cameraName,
          cupsDetected: saved.cupsDetected, coverage: prepared.coverage,
          sourceEventId: saved.sourceEventId, sourceEventAt: saved.sourceEventAt,
          recordSha256: prepared.recordSha256, receivedAt: saved.receivedAt,
          automaticPushVerified: false,
        };
      }),
    importRecordingExtractedHandoffFrame: adminProcedure
      .input(z.object({
        caseReference: z.string().regex(/^[A-Za-z0-9._-]{8,128}$/),
        imageDataUrl: z.string().min(32).max(12 * 1024 * 1024),
        capture: z.object({
          schema_version: z.literal(3),
          camera: z.literal("handoff"),
          cup_zone: z.literal("handoff_zone"),
          cup_event_id: z.string().min(8).max(128),
          captured_at_utc: z.string().min(20).max(40),
          image_sha256: z.string().regex(/^[a-f0-9]{64}$/),
          zone_geometry: z.array(z.object({ x: z.number(), y: z.number() })).min(3).max(16),
          zone_config_sha256: z.string().regex(/^[a-f0-9]{64}$/),
          image_dimensions: z.object({ width: z.number().int(), height: z.number().int() }),
        }),
      }))
      .mutation(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "The current store is not active" });

        let metadata: ReturnType<typeof parseHandoffCaptureMetadata>;
        try {
          metadata = parseHandoffCaptureMetadata({
            camera: input.capture.camera,
            cupZone: input.capture.cup_zone,
            cupEventId: input.capture.cup_event_id,
            capturedAtUtc: input.capture.captured_at_utc,
            imageSha256: input.capture.image_sha256,
            schemaVersion: input.capture.schema_version,
            zoneGeometry: input.capture.zone_geometry,
            zoneConfigSha256: input.capture.zone_config_sha256,
            imageDimensions: input.capture.image_dimensions,
          });
        } catch (error) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "Invalid recovered scene metadata" });
        }

        const result = await processHandoffVisualEvent({
          storeId: store.id,
          storeTimeZone: store.timezone,
          metadata,
          imageDataUrl: input.imageDataUrl,
          evidenceOrigin: "recording_extracted_frame",
          sourceDetail: `recording_extracted_case:${input.caseReference}`,
        });

        return { success: true, ...result } as const;
      }),
    importVerifiedSnapshotHandoffFrame: adminProcedure
      .input(z.object({
        packageReference: z.string().regex(/^[A-Za-z0-9._-]{8,160}$/),
        normalizationProof: z.object({
          adapter: z.literal("beelink_object_v3"),
          sourceMetadataJson: z.string().min(2).max(65_536),
          sourceMetadataSha256: z.string().regex(/^[a-f0-9]{64}$/),
          sourceZoneCanonicalJson: z.string().min(2).max(8_192),
        }).optional(),
        imageDataUrl: z.string().min(32).max(12 * 1024 * 1024),
        capture: z.object({
          schema_version: z.literal(3),
          camera: z.literal("handoff"),
          cup_zone: z.literal("handoff_zone"),
          cup_event_id: z.string().min(8).max(128).refine(value => !value.startsWith("rec-"), "Verified snapshots cannot use a recovery event ID"),
          captured_at_utc: z.string().min(20).max(40),
          image_sha256: z.string().regex(/^[a-f0-9]{64}$/),
          zone_geometry: z.array(z.object({ x: z.number(), y: z.number() })).min(3).max(16),
          zone_config_sha256: z.string().regex(/^[a-f0-9]{64}$/),
          image_dimensions: z.object({ width: z.number().int(), height: z.number().int() }),
        }),
      }))
      .mutation(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "The current store is not active" });

        let metadata: ReturnType<typeof parseHandoffCaptureMetadata>;
        try {
          metadata = parseHandoffCaptureMetadata({
            camera: input.capture.camera,
            cupZone: input.capture.cup_zone,
            cupEventId: input.capture.cup_event_id,
            capturedAtUtc: input.capture.captured_at_utc,
            imageSha256: input.capture.image_sha256,
            schemaVersion: input.capture.schema_version,
            zoneGeometry: input.capture.zone_geometry,
            zoneConfigSha256: input.capture.zone_config_sha256,
            imageDimensions: input.capture.image_dimensions,
          });
          if (input.normalizationProof) {
            metadata.normalizationAudit = validateVerifiedZoneNormalization(input.normalizationProof, metadata);
          }
        } catch (error) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "Invalid verified snapshot metadata" });
        }

        const result = await processHandoffVisualEvent({
          storeId: store.id,
          storeTimeZone: store.timezone,
          metadata,
          imageDataUrl: input.imageDataUrl,
          evidenceOrigin: "verified_snapshot",
          sourceDetail: `official_administrative_snapshot:${input.packageReference}`,
        });

        return { success: true, transport: "authenticated_admin_verified_snapshot_import" as const, automaticPushVerified: false, ...result } as const;
      }),
    handoffVisualEvents: adminProcedure
      .input(z.object({
        businessDate: optionalBusinessDateSchema,
        status: z.enum(["all", "pending_review", "approved_by_ai", "discarded", "approved_by_manager", "discarded_by_manager"]).default("all"),
        limit: z.number().int().min(1).max(200).default(60),
      }).optional())
      .query(async ({ ctx, input }) => {
        const events = await listHandoffVisualEvents({
          storeId: ctx.user.storeId,
          businessDate: input?.businessDate,
          status: input?.status ?? "all",
          limit: input?.limit ?? 60,
        });
        return events.map(event => ({
          ...event,
          humanReviewContext: getHandoffHumanReviewContext({
            businessDate: event.businessDate,
            cupEventId: event.cupEventId,
          }),
        }));
      }),
    glassObservations: adminProcedure.input(glassDayInput.strict()).query(async ({ctx,input}) => {
      const store = await getActiveStoreById(ctx.user.storeId);
      if (!store) throw new TRPCError({code: "FORBIDDEN", message: "Store unavailable"});
      const result = await readGlassDayStatus(new PlatformGlassStore(), store.id, input.deviceId, input.businessDate, store.timezone);
      if (result.availability === "unavailable") console.warn("[dashboard.glassObservations] unavailable", result.diagnostic);
      return result;
    }),
    localCupLedger: adminProcedure
      .input(z.object({businessDate:requiredBusinessDateSchema,deviceId:z.string().uuid()}).strict())
      .query(async ({ctx,input}) => {
        const store=await getActiveStoreById(ctx.user.storeId);
        if(!store)throw new TRPCError({code:"FORBIDDEN",message:"Store unavailable"});
        try{
          const result = await readCameraDetectionStatus({storeId:store.id,deviceId:input.deviceId,
            businessDate:input.businessDate,timeZone:store.timezone});
          if (result.diagnostic) console.warn("[dashboard.localCupLedger] read diagnostic", result.diagnostic);
          return result;
        }
        catch{throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"Local detection registry is temporarily unavailable"});}
      }),
    visibleCupReadings: adminProcedure.input(z.object({businessDate:requiredBusinessDateSchema,deviceId:z.string().uuid()}).strict()).query(async ({ctx,input}) => {
      const store=await getActiveStoreById(ctx.user.storeId);
      if(!store)throw new TRPCError({code:"FORBIDDEN",message:"Store unavailable"});
      try{return await readVisibleCupReadings(new PlatformVisibleCupReadingsStore(store.id),{storeId:store.id,deviceId:input.deviceId,businessDate:input.businessDate},store.timezone);}
      catch(error){
        console.warn("[dashboard.visibleCupReadings] unavailable", error instanceof VisibleCupReadingsError ? error.diagnostic ?? localLedgerFailureDiagnostic(error) : localLedgerFailureDiagnostic(error));
        throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"Visible cup readings unavailable"});}
    }),
    beelinkPickups: adminProcedure.input(beelinkPickupScopeInput).query(async ({ ctx, input }) => {
      const store = await getActiveStoreById(ctx.user.storeId);
      if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "Store unavailable" });
      return readBeelinkPickups(new PlatformBeelinkPickupReadingsStore(store.id), input, store);
    }),
    directionalHandoffs: adminProcedure
      .input(z.object({ businessDate: requiredBusinessDateSchema, deviceId: z.string().uuid() }).strict())
      .query(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "Store unavailable" });
        try {
          return await readDirectionalHandoffs(new PlatformDirectionalHandoffStore(), store.id, input.deviceId, input.businessDate, store.timezone);
        } catch {
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Directional handoff registry is temporarily unavailable" });
        }
      }),
    counterPickups: adminProcedure
      .input(z.object({ businessDate: requiredBusinessDateSchema, deviceId: z.string().uuid() }).strict())
      .query(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "Store unavailable" });
        try {
          return {
            availability: "available" as const,
            registry: await readCounterPickups(new PlatformCounterPickupStore(), store.id, input.deviceId, input.businessDate, store.timezone, counterPickupPhotoReader),
          };
        } catch {
          // The private registry is optional dashboard evidence. Preserve the
          // explicit unavailable state instead of failing the entire overview
          // or misrepresenting unavailable storage as an empty/zero result.
          return { availability: "unavailable" as const, registry: null };
        }
      }),
    manualCameraComparison: adminProcedure
      .input(z.object({businessDate:requiredBusinessDateSchema,deviceId:z.string().uuid()}))
      .query(async ({ctx,input}) => {
        const store=await getActiveStoreById(ctx.user.storeId);
        if(!store)throw new TRPCError({code:"FORBIDDEN",message:"Store unavailable"});
        const daily=await getDailyOperationsSnapshot(input.businessDate,store.id);
        let nativeLedger=null;
        let nativeLedgerState:"received"|"absent"|"unavailable"="absent";
        try {
          nativeLedger=await readLocalLedger(new PlatformLocalLedgerStore(),store.id,input.deviceId,input.businessDate,store.timezone);
          nativeLedgerState=nativeLedger?"received":"absent";
        } catch {
          // Preserve the manual/physical read but never represent an unavailable private ledger as zero.
          nativeLedgerState="unavailable";
        }
        return {
          selectedDate:input.businessDate,
          manual:{businessDate:daily.businessDate,reportCount:daily.reportCount,cups:daily.cups,cupsHere:daily.cupsHere,cupsToGo:daily.cupsToGo},
          nativeLedger,
          nativeLedgerState,
          reviewedPhysicalCount:daily.frigateCounts?{
            businessDate:daily.frigateCounts.businessDate,cameraName:daily.frigateCounts.cameraName,
            cupsDetected:daily.frigateCounts.cupsDetected,sourceDetail:daily.frigateCounts.sourceDetail,
          }:null,
        };
      }),
    comparisonSources: adminProcedure
      .input(z.object({ businessDate: comparisonBusinessDateSchema }).strict())
      .query(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "Store unavailable" });
        try {
          return await readComparisonSources(new PlatformComparisonSourcesStore(store.id), store.id, input.businessDate, store.timezone);
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          if (message.includes("future_") || message.includes("invalid_comparison_business_date")) throw new TRPCError({ code: "BAD_REQUEST", message: "The selected business date is invalid or in the future." });
          return { storeId: store.id, businessDate: input.businessDate, availability: "unavailable" as const, revision: null, document: null };
        }
      }),
    saveIndependentManualComparison: adminProcedure
      .input(independentManualComparisonInputSchema)
      .mutation(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "Store unavailable" });
        try {
          return await saveIndependentManualComparison(new PlatformComparisonSourcesStore(store.id), store.id, store.timezone, input);
        } catch (error) {
          if (error instanceof ComparisonSourcesConflict) throw new TRPCError({ code: "CONFLICT", message: "Comparison source changed; reload before saving." });
          const message = error instanceof Error ? error.message : "Comparison source could not be saved";
          if (message.includes("future_") || message.includes("interval") || message.includes("invalid_") || message.includes("no_explicit_categories")) throw new TRPCError({ code: "BAD_REQUEST", message: "The date, interval, or manual tally is invalid." });
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Comparison storage is temporarily unavailable; no source was confirmed." });
        }
      }),
    saveShopifyComparison: adminProcedure
      .input(shopifyComparisonInputSchema)
      .mutation(async ({ ctx, input }) => {
        const store = await getActiveStoreById(ctx.user.storeId);
        if (!store) throw new TRPCError({ code: "FORBIDDEN", message: "Store unavailable" });
        try {
          return await saveShopifyComparison(new PlatformComparisonSourcesStore(store.id), store.id, store.timezone, input);
        } catch (error) {
          if (error instanceof ComparisonSourcesConflict) throw new TRPCError({ code: "CONFLICT", message: "Comparison source changed; reload before saving." });
          const message = error instanceof Error ? error.message : "Shopify source could not be saved";
          if (message.includes("future_") || message.includes("interval") || message.includes("invalid_") || message.includes("Shopify CSV") || message.includes("Upload a Shopify")) throw new TRPCError({ code: "BAD_REQUEST", message: "The Shopify source, date, interval, or CSV format is invalid." });
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Comparison storage is temporarily unavailable; no source was confirmed." });
        }
      }),
    cameraSizeBreakdown: adminProcedure.input(z.object({businessDate:requiredBusinessDateSchema})).query(async ({ctx,input}) => getHandoffCameraSizeBreakdown({storeId:ctx.user.storeId,businessDate:input.businessDate})),
    classifyHandoffCupSizes: adminProcedure.input(z.object({id:z.number().int().positive()}).strict()).mutation(async ({ctx,input}) => {
      try{return await classifyHandoffCupSizes({id:input.id,storeId:ctx.user.storeId});}
      catch(error){if(error instanceof Error&&error.message.includes("not found"))throw new TRPCError({code:"NOT_FOUND",message:"Handoff visual event was not found"});throw new TRPCError({code:"INTERNAL_SERVER_ERROR",message:"Automatic size classification unavailable"});}
    }),
    handoffVisualEvidenceOverview: adminProcedure
      .input(z.object({ businessDate: requiredBusinessDateSchema }))
      .query(async ({ ctx, input }) => {
        return getHandoffVisualEvidenceOverview({
          storeId: ctx.user.storeId,
          businessDate: input.businessDate,
          cameraName: "handoff",
        });
      }),
    saveHandoffCupDescriptions: adminProcedure
      .input(z.object({
        id: z.number().int().positive(), expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
        items: z.array(z.object({ slot: z.number().int().min(1).max(8), size: z.enum(CUP_SIZE_KEYS), note: z.string().max(160).default("") })).max(8)
          .refine(items => items.every((item, index) => item.slot === index + 1), "Cup positions must be consecutive"),
      }).strict())
      .mutation(async ({ctx, input}) => {
        try { return await saveHandoffCupDescriptions({ ...input, storeId: ctx.user.storeId, userId: ctx.user.id }); }
        catch (error) {
          const text = error instanceof Error ? error.message : "Unable to save cup descriptions";
          if (text.includes("not found")) throw new TRPCError({ code: "NOT_FOUND", message: "Handoff visual event was not found" });
          if (text.includes("changed")) throw new TRPCError({ code: "CONFLICT", message: text });
          throw new TRPCError({ code: "BAD_REQUEST", message: "Unable to save cup descriptions; reload and try again" });
        }
      }),
    reviewHandoffVisualEvent: adminProcedure
      .input(z.object({
        id: z.number().int().positive(),
        decision: z.enum(["approved_by_manager", "discarded_by_manager"]),
        reviewNotes: z.string().max(2_000).optional().default(""),
      }))
      .mutation(async ({ ctx, input }) => {
        let event;
        try {
          event = await reviewHandoffVisualEvent({
            id: input.id,
            storeId: ctx.user.storeId,
            reviewedByUserId: ctx.user.id,
            decision: input.decision,
            reviewNotes: input.reviewNotes,
          });
        } catch (error) {
          // Do not reveal whether an ID belongs to another tenant.
          if (error instanceof Error && error.message === "Handoff visual event was not found in this store") {
            throw new TRPCError({ code: "NOT_FOUND", message: "Handoff visual event was not found" });
          }
          throw error;
        }
        return { success: true, event } as const;
      }),
    updateSubmissionGelato: adminProcedure
      .input(
        z.object({
          entryId: z.number().int().positive(),
          gelatoEntries: z.array(readyMadeGelatoEntrySchema).min(1),
          gelatoEntryMode: z.enum(["manual", "photo"]).optional(),
          analyzedPhotos: z.array(submissionHistoryPhotoSchema).optional(),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const entry = await updateSubmissionHistoryGelato({
          storeId: ctx.user.storeId,
          entryId: input.entryId,
          submittedByUserId: ctx.user.id,
          gelatoEntryMode: input.gelatoEntryMode,
          analyzedPhotos: input.analyzedPhotos,
          gelatoEntries: input.gelatoEntries.map(row => ({
            flavor: row.flavor,
            smallPanCount: row.smallPanCount,
            smallGrossWeightKg: row.smallGrossWeightKg?.toFixed(3),
            largePanCount: row.largePanCount,
            largeGrossWeightKg: row.largeGrossWeightKg?.toFixed(3),
            combinedGrossWeightKg: row.combinedGrossWeightKg?.toFixed(3),
          })),
        });

        return { success: true, entry } as const;
      }),
    updateSubmissionForm: adminProcedure
      .input(
        z.object({
          entryId: z.number().int().positive(),
          form: z.record(z.string(), z.unknown()),
        })
      )
      .mutation(async ({ ctx, input }) => {
        const entry = await updateSubmissionHistoryForm({
          storeId: ctx.user.storeId,
          entryId: input.entryId,
          form: input.form,
          submittedByUserId: ctx.user.id,
        });

        return { success: true, entry } as const;
      }),
  }),
});

export type AppRouter = typeof appRouter;
