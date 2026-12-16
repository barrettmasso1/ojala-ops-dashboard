const inboxImageMocks = vi.hoisted(() => ({ storeNativeInboxImage: vi.fn() }));
vi.mock("./nativeInboxImageStorage", () => inboxImageMocks);
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import type { TrpcContext } from "./_core/context";

const dbMocks = vi.hoisted(() => ({
  STAFF_ATTENDANCE_NAMES: ["Karol", "Anhec", "Jesse", "Esme"] as const,
  clockInStaff: vi.fn(),
  clockOutStaff: vi.fn(),
  attachHandoffVisualImage: vi.fn(),
  claimHandoffVisualAnalysis: vi.fn(),
  createOpeningChecklist: vi.fn(),
  createClosingChecklist: vi.fn(),
  createEndOfDayReport: vi.fn(),
  deferHandoffVisualAnalysis: vi.fn(),
  finalizeHandoffVisualAnalysis: vi.fn(),
  finalizeLocalCupEvidence: vi.fn(),
  getAttendanceTimeBook: vi.fn(),
  getActiveHandoffCameraZone: vi.fn(),
  getDailyOperationsSnapshot: vi.fn(),
  getHandoffVisualEvidenceOverview: vi.fn(),
  getHandoffCameraSizeBreakdown: vi.fn(),
  getHandoffVisualEventById: vi.fn(),
  getHandoffVisualEventByCapture: vi.fn(),
  getLatestHandoffCameraEvidenceDate: vi.fn(),
  getInventoryAlerts: vi.fn(),
  getRecentNotes: vi.fn(),
  getSalesTrend: vi.fn(),
  getTodayAttendance: vi.fn(),
  getWeeklyAttendanceSummary: vi.fn(),
  getWeekOverWeekSales: vi.fn(),
  listChecklistQuestions: vi.fn(),
  listInventoryItems: vi.fn(),
  listHandoffVisualEvents: vi.fn(),
  listReadyMadeGelatoWeights: vi.fn(),
  removeChecklistQuestion: vi.fn(),
  reserveHandoffVisualEvent: vi.fn(),
  normalizePendingVerifiedCaptureMetadata: vi.fn(),
  bindHandoffVisualEventZone: vi.fn(),
  queueHandoffVisualForZoneConfiguration: vi.fn(),
  queueHandoffVisualForZoneMismatch: vi.fn(),
  reviewHandoffVisualEvent: vi.fn(),
  saveHandoffCupDescriptions: vi.fn(),
  saveChecklistQuestion: vi.fn(),
  saveInventoryItem: vi.fn(),
  saveReadyMadeGelatoWeights: vi.fn(),
  saveAttendanceEntry: vi.fn(),
  createSubmissionHistoryEntry: vi.fn(),
  getActiveStoreById: vi.fn(),
  listSubmissionHistoryEntries: vi.fn(),
  resolveActiveStoreCredential: vi.fn(),
  updateInventoryCount: vi.fn(),
  updateSubmissionHistoryForm: vi.fn(),
  updateSubmissionHistoryGelato: vi.fn(),
  upsertFrigateCupCount: vi.fn(),
  importReviewedFrigateCupCount: vi.fn(),
  upsertUser: vi.fn(),
}));

const notificationMocks = vi.hoisted(() => ({
  notifyOwner: vi.fn(),
}));

const sdkMocks = vi.hoisted(() => ({
  sdk: {
    createSessionToken: vi.fn(),
  },
}));

const gelatoPhotoMocks = vi.hoisted(() => ({
  extractGelatoPhotos: vi.fn().mockResolvedValue({ extractedPhotos: [], groupedEntries: [] }),
}));

const handoffVisualMocks = vi.hoisted(() => ({
  analyzeHandoffVisualImage: vi.fn(),
  getHandoffVisualRetryDelayMs: vi.fn(() => 60_000),
}));

const storageMocks = vi.hoisted(() => ({
  storagePut: vi.fn(),
  storageGetSignedUrl: vi.fn(),
}));

const localLedgerMocks=vi.hoisted(()=>({saveLocalLedger:vi.fn(),readLocalLedger:vi.fn(),readLocalLedgerReceipt:vi.fn(),readLocalEvidenceObservation:vi.fn()}));
const inboxLatestMocks=vi.hoisted(()=>({readLatestConfirmedObservationInbox:vi.fn(async()=>null),registerConfirmedObservationInboxLatest:vi.fn()}));
const directionalMocks=vi.hoisted(()=>({saveDirectionalHandoffs:vi.fn(),readDirectionalHandoffReceipt:vi.fn(),readDirectionalHandoffs:vi.fn()}));
const counterPickupMocks=vi.hoisted(()=>({saveCounterPickups:vi.fn(),readCounterPickupReceipt:vi.fn(),readCounterPickups:vi.fn()}));
const comparisonMocks=vi.hoisted(()=>({readComparisonSources:vi.fn(),saveIndependentManualComparison:vi.fn(),saveShopifyComparison:vi.fn()}));
const glassStoreMocks=vi.hoisted(()=>({read:vi.fn()}));
vi.mock("./localCupLedgerStorage",()=>({PlatformGlassStore:class {read=glassStoreMocks.read;},PlatformVisibleCupReadingsStore:class {},PlatformNativeEvidenceInboxStore:class {},PlatformNativeObservationInboxLatestStore:class {},PlatformLocalLedgerStore:class {},PlatformDirectionalHandoffStore:class {},PlatformCounterPickupStore:class {},PlatformComparisonSourcesStore:class {},...localLedgerMocks}));
vi.mock("./nativeObservationInboxLatest",()=>inboxLatestMocks);
vi.mock("./directionalHandoff",async()=>{const actual=await vi.importActual<typeof import("./directionalHandoff")>("./directionalHandoff");return {...actual,...directionalMocks};});
vi.mock("./counterPickups",async()=>{const actual=await vi.importActual<typeof import("./counterPickups")>("./counterPickups");return {...actual,...counterPickupMocks};});
vi.mock("./comparisonSources",async()=>{const actual=await vi.importActual<typeof import("./comparisonSources")>("./comparisonSources");return {...actual,...comparisonMocks};});
vi.mock("./db", () => dbMocks);
vi.mock("./_core/notification", () => notificationMocks);
vi.mock("./_core/sdk", () => sdkMocks);
vi.mock("./gelatoPhotoPilot", () => gelatoPhotoMocks);
vi.mock("./handoffVisualAnalysis", () => handoffVisualMocks);
vi.mock("./storage", () => storageMocks);

process.env.STAFF_PORTAL_PASSWORD = "test-staff-password";
process.env.FRIGATE_API_KEY = "test-frigate-key";

const { appRouter } = await import("./routers");

type Role = "admin" | "user";
type AuthenticatedUser = NonNullable<TrpcContext["user"]>;

const storeOne = { id: 1, nombre: "Ojala Gelato", timezone: "America/Mazatlan", isActive: 1 };
const storeTwo = { id: 2, nombre: "Second Store", timezone: "America/Los_Angeles", isActive: 1 };
const visualImageBytes = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
const visualImageDataUrl = `data:image/jpeg;base64,${visualImageBytes.toString("base64")}`;
const visualImageSha256 = createHash("sha256").update(visualImageBytes).digest("hex");
const visualZone = { id: 301, geometryVersion: 1, polygonJson: JSON.stringify([{ x: 0.1, y: 0.2 }, { x: 0.8, y: 0.2 }, { x: 0.8, y: 0.9 }]) };
const visualCapture = (cupEventId: string, capturedAt = "2026-07-18T22:03:00.000Z") => ({
  camera: "handoff" as const,
  cup_zone: "handoff_zone" as const,
  cup_event_id: cupEventId,
  captured_at_utc: capturedAt,
  image_sha256: visualImageSha256,
});
const visualCaptureV3 = (cupEventId: string, zoneGeometry = JSON.parse(visualZone.polygonJson)) => ({
  ...visualCapture(cupEventId),
  schema_version: 3 as const,
  zone_geometry: zoneGeometry,
  zone_config_sha256: createHash("sha256").update(JSON.stringify(zoneGeometry)).digest("hex"),
  image_dimensions: { width: 1920, height: 1080 },
});

function normalizationFixture() {
  const capture = visualCaptureV3("normalize-fixture-001");
  const sourceZone = { coordinate_system: "normalized", membership_rule: "box_bottom_center", name: "handoff_zone",
    polygon: capture.zone_geometry.map((p: {x:number;y:number}) => [p.x,p.y]), reference_height:1080,reference_width:1920 };
  const sourceZoneCanonicalJson = JSON.stringify(sourceZone);
  const oldHash=createHash("sha256").update(sourceZoneCanonicalJson).digest("hex");
  const sourceMetadataJson=JSON.stringify({...capture,zone_geometry:sourceZone,zone_config_sha256:oldHash});
  const proof={adapter:"beelink_object_v3" as const,sourceMetadataJson,
    sourceMetadataSha256:createHash("sha256").update(sourceMetadataJson).digest("hex"),sourceZoneCanonicalJson};
  const event={id:360001,storeId:1,analysisStatus:"pending_review",imageKey:"existing.jpg",analysisAttempts:0,
    imageSha256:visualImageSha256,capturedAt:new Date(capture.captured_at_utc),evidenceOrigin:"verified_snapshot",
    captureMetadataJson:JSON.stringify({...capture,zone_config_sha256:oldHash}),
    zoneId:visualZone.id,zoneGeometryVersion:1,zoneGeometryJson:visualZone.polygonJson};
  return {capture,proof,event};
}

function createContext(role: Role | null, storeId = 1): TrpcContext {
  const user: AuthenticatedUser | null = role
    ? {
        id: role === "admin" ? 99 : 1,
        storeId,
        openId: `${role}-user`,
        email: `${role}@example.com`,
        name: role === "admin" ? "Manager" : "Employee",
        loginMethod: "manus",
        role,
        createdAt: new Date(),
        updatedAt: new Date(),
        lastSignedIn: new Date(),
      }
    : null;

  return {
    user,
    req: {
      protocol: "https",
      headers: {},
    } as TrpcContext["req"],
    res: {
      cookie: vi.fn(),
      clearCookie: vi.fn(),
    } as unknown as TrpcContext["res"],
  };
}

describe("operations router", () => {
  const reviewedCountImport = (storeId = 1) => JSON.stringify({
    schemaVersion: 1, intendedProcedure: "dashboard.importReviewedCameraCount",
    recordJson: JSON.stringify({
      storeId, cameraName: "handoff", businessDate: "2026-07-18", status: "approved",
      countBasis: "reviewed_unique_physical_cups", cupsDetected: 1, uniqueCupIds: ["fixture-cup"],
      reviewedBy: "Test reviewer", approvedAt: "2026-07-19T02:00:00.123456Z", coverage: "partial",
      gapsDescription: "Only one scene reviewed", evidenceReferences: [{ path: "fixture.mp4", sha256: "a".repeat(64) }],
    }),
  });

  it.each([null, "user"] as const)("blocks reviewed-count import for %s", async role => {
    await expect(appRouter.createCaller(createContext(role)).dashboard.importReviewedCameraCount({
      importJson: reviewedCountImport(), evidenceReviewed: true,
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbMocks.importReviewedFrigateCupCount).not.toHaveBeenCalled();
  });

  it("imports only for the authenticated store and returns a read-back receipt", async () => {
    dbMocks.importReviewedFrigateCupCount.mockImplementation(async row => ({ ...row, receivedAt: new Date() }));
    const result = await appRouter.createCaller(createContext("admin")).dashboard.importReviewedCameraCount({
      importJson: reviewedCountImport(), evidenceReviewed: true,
    });
    expect(result).toMatchObject({ success: true, storeId: 1, cupsDetected: 1,
      coverage: "partial", transport: "authenticated_admin_import", automaticPushVerified: false });
    expect(dbMocks.importReviewedFrigateCupCount).toHaveBeenCalledWith(expect.objectContaining({ storeId: 1 }));
    expect(dbMocks.createEndOfDayReport).not.toHaveBeenCalled();
    expect(dbMocks.updateInventoryCount).not.toHaveBeenCalled();
    expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
  });

  it("rejects a forged tenant or inactive store before writing", async () => {
    const caller = appRouter.createCaller(createContext("admin"));
    await expect(caller.dashboard.importReviewedCameraCount({ importJson: reviewedCountImport(2), evidenceReviewed: true })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    dbMocks.getActiveStoreById.mockResolvedValueOnce(null);
    await expect(caller.dashboard.importReviewedCameraCount({ importJson: reviewedCountImport(), evidenceReviewed: true })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbMocks.importReviewedFrigateCupCount).not.toHaveBeenCalled();
  });

  it("reports conflicting stored counts without acknowledging the import", async () => {
    dbMocks.importReviewedFrigateCupCount.mockResolvedValueOnce(null);
    await expect(appRouter.createCaller(createContext("admin")).dashboard.importReviewedCameraCount({
      importJson: reviewedCountImport(), evidenceReviewed: true,
    })).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("requires an explicit evidence attestation", async () => {
    await expect(appRouter.createCaller(createContext("admin")).dashboard.importReviewedCameraCount({
      importJson: reviewedCountImport(), evidenceReviewed: false as unknown as true,
    })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(dbMocks.importReviewedFrigateCupCount).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    notificationMocks.notifyOwner.mockResolvedValue(true);
    sdkMocks.sdk.createSessionToken.mockResolvedValue("staff-session-token");
    dbMocks.getActiveStoreById.mockResolvedValue(storeOne);
    dbMocks.resolveActiveStoreCredential.mockResolvedValue(null);
    dbMocks.upsertFrigateCupCount.mockResolvedValue({ success: true, disposition: "apply" });
    directionalMocks.saveDirectionalHandoffs.mockResolvedValue({ success: true, disposition: "create", receipt: { persisted: true, estimatedHandoffs: null } });
    directionalMocks.readDirectionalHandoffReceipt.mockResolvedValue(null);
    directionalMocks.readDirectionalHandoffs.mockResolvedValue(null);
    comparisonMocks.readComparisonSources.mockResolvedValue({ availability: "absent", revision: null, document: null });
    comparisonMocks.saveIndependentManualComparison.mockResolvedValue({ disposition: "saved", revision: "a".repeat(64), document: { storeId: 1 } });
    comparisonMocks.saveShopifyComparison.mockResolvedValue({ disposition: "saved", revision: "b".repeat(64), document: { storeId: 1 } });
    dbMocks.getActiveHandoffCameraZone.mockResolvedValue(visualZone);
    dbMocks.reserveHandoffVisualEvent.mockResolvedValue({
      event: {
        id: 610, analysisStatus: "pending_review", imageKey: null, analysisAttempts: 0,
        imageSha256: visualImageSha256, capturedAt: new Date("2026-07-18T22:03:00.000Z"),
        evidenceOrigin: "verified_snapshot",
        zoneId: visualZone.id, zoneGeometryVersion: visualZone.geometryVersion, zoneGeometryJson: visualZone.polygonJson,
      },
      created: true,
    });
    dbMocks.attachHandoffVisualImage.mockResolvedValue({
      id: 610,
      analysisStatus: "pending_review",
      imageKey: "frigate-handoff-verified/fixture.jpg",
      analysisAttempts: 0,
      imageSha256: visualImageSha256, capturedAt: new Date("2026-07-18T22:03:00.000Z"),
      evidenceOrigin: "verified_snapshot",
      zoneId: visualZone.id, zoneGeometryVersion: visualZone.geometryVersion, zoneGeometryJson: visualZone.polygonJson,
    });
    dbMocks.claimHandoffVisualAnalysis.mockResolvedValue("fixture-lease-token");
    dbMocks.finalizeHandoffVisualAnalysis.mockResolvedValue({ id: 610, analysisStatus: "approved_by_ai" });
    dbMocks.deferHandoffVisualAnalysis.mockResolvedValue({ id: 610, analysisStatus: "pending_review" });
    dbMocks.queueHandoffVisualForZoneMismatch.mockResolvedValue({ id: 610, analysisStatus: "pending_review" });
    storageMocks.storagePut.mockResolvedValue({ key: "frigate-handoff-verified/fixture.jpg", url: "/manus-storage/frigate-handoff-verified/fixture.jpg" });
    storageMocks.storageGetSignedUrl.mockResolvedValue("https://signed.example/frigate-handoff-verified/fixture.jpg");
    handoffVisualMocks.analyzeHandoffVisualImage.mockResolvedValue({
      personPresent: true,
      gelatoCupPresent: true,
      cupInHandoffZone: true,
      visibleCupCount: 1,
      confidence: "high",
      status: "approved_by_ai",
      reason: "fixture",
    });
  });

  const sourceInterval = { startedAt: "2026-10-31T10:00:00-07:00", endedAt: "2026-10-31T11:00:00-07:00" };
  const manualComparisonInput = {
    businessDate: "2026-10-31",
    expectedRevision: null,
    sourceName: "libreta independiente",
    interval: sourceInterval,
    categories: { chico_here: 0, chico_togo: null, mediano_here: null, mediano_togo: 2, pint_togo: null, litro_togo: null },
  };

  it("lets an admin read the tenant/date comparison and preserves explicit absence", async () => {
    const result = await appRouter.createCaller(createContext("admin")).dashboard.comparisonSources({ businessDate: "2026-10-31" });
    expect(result).toMatchObject({ availability: "absent", revision: null, document: null });
    expect(comparisonMocks.readComparisonSources).toHaveBeenCalledWith(expect.any(Object), 1, "2026-10-31", "America/Mazatlan");
  });

  it("does not expose comparison sources to ordinary viewers", async () => {
    const caller = appRouter.createCaller(createContext("user"));
    await expect(caller.dashboard.comparisonSources({ businessDate: "2026-10-31" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.dashboard.saveIndependentManualComparison(manualComparisonInput)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(caller.dashboard.saveShopifyComparison({ ...manualComparisonInput, csvText: "header\nrow" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(comparisonMocks.readComparisonSources).not.toHaveBeenCalled();
    expect(comparisonMocks.saveIndependentManualComparison).not.toHaveBeenCalled();
    expect(comparisonMocks.saveShopifyComparison).not.toHaveBeenCalled();
  });

  it("binds reads and manual writes to the session store and rejects browser-supplied tenancy", async () => {
    dbMocks.getActiveStoreById.mockResolvedValueOnce(storeTwo).mockResolvedValueOnce(storeTwo);
    const caller = appRouter.createCaller(createContext("admin", 2));
    await caller.dashboard.comparisonSources({ businessDate: "2026-10-31" });
    expect(comparisonMocks.readComparisonSources).toHaveBeenCalledWith(expect.any(Object), 2, "2026-10-31", "America/Los_Angeles");
    await caller.dashboard.saveIndependentManualComparison(manualComparisonInput);
    expect(comparisonMocks.saveIndependentManualComparison).toHaveBeenCalledWith(expect.any(Object), 2, "America/Los_Angeles", manualComparisonInput);
    await expect(caller.dashboard.saveIndependentManualComparison({ ...manualComparisonInput, storeId: 1 } as never)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("passes Shopify CSV to the server aggregate path but does not invoke sales, closing, or inventory writes", async () => {
    const payload = { businessDate: manualComparisonInput.businessDate, expectedRevision: null, sourceName: manualComparisonInput.sourceName, interval: sourceInterval, csvText: "Product title,Net items sold\nSmall (to go),2" };
    await appRouter.createCaller(createContext("admin")).dashboard.saveShopifyComparison(payload);
    expect(comparisonMocks.saveShopifyComparison).toHaveBeenCalledWith(expect.any(Object), 1, "America/Mazatlan", payload);
    expect(dbMocks.createEndOfDayReport).not.toHaveBeenCalled();
    expect(dbMocks.createClosingChecklist).not.toHaveBeenCalled();
    expect(dbMocks.updateInventoryCount).not.toHaveBeenCalled();
  });

  it("keeps revision conflicts explicit and maps invalid intervals to BAD_REQUEST", async () => {
    const { ComparisonSourcesConflict } = await import("./comparisonSources");
    comparisonMocks.saveIndependentManualComparison.mockRejectedValueOnce(new ComparisonSourcesConflict());
    await expect(appRouter.createCaller(createContext("admin")).dashboard.saveIndependentManualComparison(manualComparisonInput)).rejects.toMatchObject({ code: "CONFLICT" });
    comparisonMocks.saveIndependentManualComparison.mockRejectedValueOnce(new Error("comparison_interval_in_future"));
    await expect(appRouter.createCaller(createContext("admin")).dashboard.saveIndependentManualComparison(manualComparisonInput)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("reports failed source reads as unavailable rather than absent or zero", async () => {
    comparisonMocks.readComparisonSources.mockRejectedValueOnce(new Error("storage 403"));
    await expect(appRouter.createCaller(createContext("admin")).dashboard.comparisonSources({ businessDate: "2026-10-31" })).resolves.toMatchObject({ storeId: 1, businessDate: "2026-10-31", availability: "unavailable", revision: null, document: null });
  });

  it("does not map invalid/future selected dates to an unavailable storage state", async () => {
    comparisonMocks.readComparisonSources.mockRejectedValueOnce(new Error("invalid_comparison_business_date"));
    await expect(appRouter.createCaller(createContext("admin")).dashboard.comparisonSources({ businessDate: "2026-10-31" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
    comparisonMocks.readComparisonSources.mockRejectedValueOnce(new Error("future_comparison_business_date"));
    await expect(appRouter.createCaller(createContext("admin")).dashboard.comparisonSources({ businessDate: "2026-10-31" })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("accepts the configured shared staff portal password and sets a staff session cookie", async () => {
    const context = createContext(null);
    const caller = appRouter.createCaller(context);

    const result = await caller.auth.staffPortalLogin({ password: "test-staff-password" });

    expect(result).toEqual({ success: true, role: "user" });
    expect(dbMocks.upsertUser).toHaveBeenCalledWith(
      expect.objectContaining({
        openId: "store-1-shared-staff-portal",
        role: "user",
        loginMethod: "shared-password",
      }),
    );
    expect(sdkMocks.sdk.createSessionToken).toHaveBeenCalledWith(
      "store-1-shared-staff-portal",
      expect.objectContaining({ name: "Ojala Gelato Staff" }),
    );
    expect((context.res as unknown as { cookie: ReturnType<typeof vi.fn> }).cookie).toHaveBeenCalled();
  });

  it("does not allow the shared Phase 1 staff password to select another tenant", async () => {
    const context = createContext(null);
    const caller = appRouter.createCaller(context);

    await caller.auth.staffPortalLogin({ password: "test-staff-password", storeId: 2 } as never);

    expect(dbMocks.upsertUser).toHaveBeenCalledWith(
      expect.objectContaining({
        openId: "store-1-shared-staff-portal",
        storeId: 1,
      }),
    );
  });

  it("resolves a managed staff credential to its server-assigned store and ignores a forged storeId", async () => {
    dbMocks.resolveActiveStoreCredential.mockResolvedValue({ store: storeTwo, credential: { id: 11 } });
    const caller = appRouter.createCaller(createContext(null));

    await caller.auth.staffPortalLogin({ password: "store-two-staff-secret", storeId: 1 } as never);

    expect(dbMocks.resolveActiveStoreCredential).toHaveBeenCalledWith({
      credentialType: "staff_portal",
      secret: "store-two-staff-secret",
    });
    expect(dbMocks.upsertUser).toHaveBeenCalledWith(expect.objectContaining({
      openId: "store-2-shared-staff-portal",
      storeId: 2,
      name: "Second Store Staff",
    }));
    expect(sdkMocks.sdk.createSessionToken).toHaveBeenCalledWith(
      "store-2-shared-staff-portal",
      expect.objectContaining({ name: "Second Store Staff" }),
    );
  });

  it("rejects an invalid or disabled-store staff credential without issuing a session", async () => {
    dbMocks.getActiveStoreById.mockResolvedValue(null);
    const caller = appRouter.createCaller(createContext(null));

    await expect(caller.auth.staffPortalLogin({ password: "test-staff-password" })).rejects.toThrow("Invalid staff portal password");
    await expect(caller.auth.staffPortalLogin({ password: "not-a-credential" })).rejects.toThrow("Invalid staff portal password");
    expect(sdkMocks.sdk.createSessionToken).not.toHaveBeenCalled();
    expect(dbMocks.upsertUser).not.toHaveBeenCalled();
  });

  it("propagates the authenticated tenant to store-scoped queries", async () => {
    dbMocks.listInventoryItems.mockResolvedValue([]);
    const caller = appRouter.createCaller(createContext("user", 2));
    await caller.forms.inventoryItems();
    expect(dbMocks.listInventoryItems).toHaveBeenCalledWith(2);
  });

  it("passes the authenticated store to writes even when a caller knows another store's record ID", async () => {
    dbMocks.updateInventoryCount.mockResolvedValue({ id: 401, storeId: 2, itemName: "Store 2 Cups", currentQuantity: "9.00" });
    dbMocks.updateSubmissionHistoryForm.mockResolvedValue({ id: 501, storeId: 2 });
    const caller = appRouter.createCaller(createContext("admin", 2));

    await caller.forms.submitInventoryUpdate({ id: 401, currentQuantity: 9, notes: "fixture", notifyOwner: false });
    await caller.dashboard.updateSubmissionForm({ entryId: 501, form: { notes: "fixture" } });

    expect(dbMocks.updateInventoryCount).toHaveBeenCalledWith(expect.objectContaining({ id: 401, storeId: 2 }));
    expect(dbMocks.updateSubmissionHistoryForm).toHaveBeenCalledWith(expect.objectContaining({ entryId: 501, storeId: 2 }));
  });

  it("blocks non-admin sessions from manager dashboard queries", async () => {
    const caller = appRouter.createCaller(createContext("user"));

    await expect(caller.dashboard.daily({ businessDate: "2026-04-21" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(dbMocks.getDailyOperationsSnapshot).not.toHaveBeenCalled();
  });

  it("accepts the configured Frigate API key and records camera counts", async () => {
    const caller = appRouter.createCaller(createContext(null));

    const result = await caller.frigate.submitCounts({
      apiKey: "test-frigate-key",
      businessDate: "2026-07-18",
      cameraName: "handoff",
      cupsDetected: 14,
      peopleEntries: 6,
      sourceDetail: "vitest-secret-check",
      sourceEventId: "fixture-event-0001",
      sourceEventAt: "2026-07-18T22:00:00.000Z",
    });

    expect(result).toEqual({ success: true, disposition: "apply" });
    expect(dbMocks.upsertFrigateCupCount).toHaveBeenCalledWith({
      storeId: 1,
      businessDate: "2026-07-18",
      cameraName: "handoff",
      cupsDetected: 14,
      peopleEntries: 6,
      sourceDetail: "vitest-secret-check",
      sourceEventId: "fixture-event-0001",
      sourceEventAt: new Date("2026-07-18T22:00:00.000Z"),
    });
  });

  it("resolves a managed Frigate key to Store 2 and ignores a forged payload storeId", async () => {
    dbMocks.resolveActiveStoreCredential.mockResolvedValue({ store: storeTwo, credential: { id: 22 } });
    const caller = appRouter.createCaller(createContext(null));

    await caller.frigate.submitCounts({
      apiKey: "store-two-frigate-secret",
      businessDate: "2026-07-18",
      cameraName: "handoff",
      cupsDetected: 14,
      peopleEntries: 6,
      sourceDetail: "fixture",
      sourceEventId: "fixture-event-0002",
      sourceEventAt: "2026-07-18T22:01:00.000Z",
      storeId: 1,
    } as never);

    expect(dbMocks.resolveActiveStoreCredential).toHaveBeenCalledWith({
      credentialType: "frigate",
      secret: "store-two-frigate-secret",
    });
    expect(dbMocks.upsertFrigateCupCount).toHaveBeenCalledWith({
      storeId: 2,
      businessDate: "2026-07-18",
      cameraName: "handoff",
      cupsDetected: 14,
      peopleEntries: 6,
      sourceDetail: "fixture",
      sourceEventId: "fixture-event-0002",
      sourceEventAt: new Date("2026-07-18T22:01:00.000Z"),
    });
  });

  it("rejects an invalid or disabled-store Frigate key without writing a count", async () => {
    dbMocks.getActiveStoreById.mockResolvedValue(null);
    const caller = appRouter.createCaller(createContext(null));

    await expect(caller.frigate.submitCounts({
      apiKey: "test-frigate-key",
      businessDate: "2026-07-18",
      cameraName: "handoff",
      cupsDetected: 14,
      peopleEntries: 6,
      sourceEventId: "fixture-event-0003",
      sourceEventAt: "2026-07-18T22:02:00.000Z",
    })).rejects.toThrow("Unauthorized");
    expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
  });

  it("binds a verified handoff image to the Frigate credential store and never accepts a payload storeId", async () => {
    const caller = appRouter.createCaller(createContext(null));

    const result = await caller.frigate.submitHandoffVisual({
      apiKey: "test-frigate-key",
      capture: visualCapture("cup-event-0001"),
      imageDataUrl: visualImageDataUrl,
      sourceDetail: "verified_snapshot",
      storeId: 2,
    } as never);

    expect(result).toEqual({ success: true, eventId: 610, status: "approved_by_ai", disposition: "analyzed", retryable: false });
    expect(dbMocks.reserveHandoffVisualEvent).toHaveBeenCalledWith(expect.objectContaining({
      storeId: 1,
      cameraName: "handoff",
      cupEventId: "cup-event-0001",
      imageSha256: visualImageSha256,
      zoneId: visualZone.id,
    }));
    expect(dbMocks.finalizeHandoffVisualAnalysis).toHaveBeenCalledWith(expect.objectContaining({
      storeId: 1,
      id: 610,
      analysisLeaseToken: "fixture-lease-token",
      analysis: expect.objectContaining({ status: "approved_by_ai", visibleCupCount: 1 }),
    }));
    expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
  });

  it("returns an unauthorized tRPC error for an invalid visual Frigate credential", async () => {
    const caller = appRouter.createCaller(createContext(null));

    await expect(caller.frigate.submitHandoffVisual({
      apiKey: "not-a-valid-frigate-key",
      capture: visualCapture("cup-event-invalid-key"),
      imageDataUrl: visualImageDataUrl,
    })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "Unauthorized" });

    expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();
    expect(storageMocks.storagePut).not.toHaveBeenCalled();
  });

  it.each(["after_analysis", "after_storage"] as const)("rejects a native-local source in generic receiptMode %s before reservation or analysis", async receiptMode => {
    const caller = appRouter.createCaller(createContext(null));
    await expect(caller.frigate.submitHandoffVisual({
      apiKey: "test-frigate-key", capture: visualCapture("native-source-generic"), imageDataUrl: visualImageDataUrl,
      sourceDetail: "native_local_cv_only_v1:fixture", receiptMode,
    })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();
    expect(storageMocks.storagePut).not.toHaveBeenCalled();
    expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
  });

  it("keeps a recording-extracted recovery frame separate from an automatic Frigate success", async () => {
    dbMocks.reserveHandoffVisualEvent.mockResolvedValueOnce({
      event: {
        id: 610, analysisStatus: "pending_review", imageKey: null, analysisAttempts: 0,
        imageSha256: visualImageSha256, capturedAt: new Date("2026-07-18T22:03:00.000Z"),
        evidenceOrigin: "recording_extracted_frame",
        zoneId: visualZone.id, zoneGeometryVersion: visualZone.geometryVersion, zoneGeometryJson: visualZone.polygonJson,
      },
      created: true,
    });
    dbMocks.attachHandoffVisualImage.mockResolvedValueOnce({
      id: 610, analysisStatus: "pending_review", imageKey: "frigate-handoff-recovery/fixture.jpg", analysisAttempts: 0,
      imageSha256: visualImageSha256, capturedAt: new Date("2026-07-18T22:03:00.000Z"),
      evidenceOrigin: "recording_extracted_frame",
      zoneId: visualZone.id, zoneGeometryVersion: visualZone.geometryVersion, zoneGeometryJson: visualZone.polygonJson,
    });
    dbMocks.finalizeHandoffVisualAnalysis.mockResolvedValueOnce({ id: 610, analysisStatus: "pending_review" });
    const caller = appRouter.createCaller(createContext("admin", 1));

    const result = await caller.dashboard.importRecordingExtractedHandoffFrame({
      caseReference: "ojala-2026-09-26-165652-170652",
      capture: visualCaptureV3("recovered-scene-170238"),
      imageDataUrl: visualImageDataUrl,
    });

    expect(result).toEqual({ success: true, eventId: 610, status: "pending_review", disposition: "analyzed", retryable: false });
    expect(dbMocks.reserveHandoffVisualEvent).toHaveBeenCalledWith(expect.objectContaining({
      storeId: 1,
      evidenceOrigin: "recording_extracted_frame",
      sourceDetail: "recording_extracted_case:ojala-2026-09-26-165652-170652",
    }));
    expect(dbMocks.finalizeHandoffVisualAnalysis).toHaveBeenCalledWith(expect.objectContaining({
      storeId: 1,
      analysis: expect.objectContaining({ status: "pending_review" }),
      aiSuggestedStatus: "approved_by_ai",
    }));
    expect(storageMocks.storagePut).toHaveBeenCalledWith(
      expect.stringContaining("frigate-handoff-recovery/store-1/handoff/recovered-scene-170238-"),
      expect.any(Buffer),
      "image/jpeg",
    );
    expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
  });

  it("imports an original verified snapshot for the authenticated store without creating a camera count", async () => {
    const caller = appRouter.createCaller(createContext("admin", 1));

    const result = await caller.dashboard.importVerifiedSnapshotHandoffFrame({
      packageReference: "OJALA_EVIDENCIA_16OCT_1743.zip",
      capture: visualCaptureV3("1792184419.505434-vz87p4"),
      imageDataUrl: visualImageDataUrl,
    });

    expect(result).toEqual({
      success: true,
      transport: "authenticated_admin_verified_snapshot_import",
      automaticPushVerified: false,
      eventId: 610,
      status: "approved_by_ai",
      disposition: "analyzed",
      retryable: false,
    });
    expect(dbMocks.reserveHandoffVisualEvent).toHaveBeenCalledWith(expect.objectContaining({
      storeId: 1,
      evidenceOrigin: "verified_snapshot",
      sourceDetail: "official_administrative_snapshot:OJALA_EVIDENCIA_16OCT_1743.zip",
      cupEventId: "1792184419.505434-vz87p4",
    }));
    expect(storageMocks.storagePut).toHaveBeenCalledWith(
      expect.stringContaining("frigate-handoff-verified/store-1/handoff/1792184419.505434-vz87p4-"),
      expect.any(Buffer),
      "image/jpeg",
    );
    expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
  });

  it("repairs the known pending serialization mismatch in place with a retained audit", async () => {
    const f=normalizationFixture();
    dbMocks.reserveHandoffVisualEvent.mockResolvedValue({event:f.event,created:false});
    dbMocks.normalizePendingVerifiedCaptureMetadata.mockImplementation(async input=>({
      ...f.event,captureMetadataJson:input.correctedMetadataJson}));
    await appRouter.createCaller(createContext("admin")).dashboard.importVerifiedSnapshotHandoffFrame({
      packageReference:"fixture.zip",capture:f.capture,imageDataUrl:visualImageDataUrl,normalizationProof:f.proof});
    expect(dbMocks.normalizePendingVerifiedCaptureMetadata).toHaveBeenCalledWith(expect.objectContaining({
      id:360001,storeId:1,expectedMetadataJson:f.event.captureMetadataJson}));
    const audit=JSON.parse(dbMocks.normalizePendingVerifiedCaptureMetadata.mock.calls[0][0].correctedMetadataJson).normalization_audit;
    expect(audit.previousCaptureMetadataJson).toBe(f.event.captureMetadataJson);
    expect(audit.sourceMetadataJson).toBe(f.proof.sourceMetadataJson);
    expect(handoffVisualMocks.analyzeHandoffVisualImage).toHaveBeenCalledTimes(1);
    expect(storageMocks.storagePut).not.toHaveBeenCalled();
    expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
  });

  it("does not change metadata or analyze when a manager already reviewed the capture", async () => {
    const f=normalizationFixture();
    dbMocks.reserveHandoffVisualEvent.mockResolvedValue({event:{...f.event,analysisStatus:"approved_by_manager"},created:false});
    const result=await appRouter.createCaller(createContext("admin")).dashboard.importVerifiedSnapshotHandoffFrame({
      packageReference:"fixture.zip",capture:f.capture,imageDataUrl:visualImageDataUrl,normalizationProof:f.proof});
    expect(result.status).toBe("approved_by_manager");
    expect(dbMocks.normalizePendingVerifiedCaptureMetadata).not.toHaveBeenCalled();
    expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
  });

  it("requires proof instead of silently replacing a stored zone hash on replay", async () => {
    const f=normalizationFixture();
    dbMocks.reserveHandoffVisualEvent.mockResolvedValue({event:f.event,created:false});
    await expect(appRouter.createCaller(createContext("admin")).dashboard.importVerifiedSnapshotHandoffFrame({
      packageReference:"fixture.zip",capture:f.capture,imageDataUrl:visualImageDataUrl})).rejects.toMatchObject({code:"CONFLICT"});
    expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
  });

  it("stops reanalysis if the pending row changes during its normalization", async () => {
    const f=normalizationFixture();
    dbMocks.reserveHandoffVisualEvent.mockResolvedValue({event:f.event,created:false});
    dbMocks.normalizePendingVerifiedCaptureMetadata.mockResolvedValue(null);
    await expect(appRouter.createCaller(createContext("admin")).dashboard.importVerifiedSnapshotHandoffFrame({
      packageReference:"fixture.zip",capture:f.capture,imageDataUrl:visualImageDataUrl,normalizationProof:f.proof})).rejects.toMatchObject({code:"CONFLICT"});
    expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
  });

  it("rejects altered proof before any DB reservation", async () => {
    const f=normalizationFixture();
    await expect(appRouter.createCaller(createContext("admin")).dashboard.importVerifiedSnapshotHandoffFrame({
      packageReference:"fixture.zip",capture:f.capture,imageDataUrl:visualImageDataUrl,
      normalizationProof:{...f.proof,sourceMetadataSha256:"0".repeat(64)}})).rejects.toMatchObject({code:"BAD_REQUEST"});
    expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();
  });

  it("does not allow a non-admin session to import a verified snapshot", async () => {
    const caller = appRouter.createCaller(createContext("user", 1));

    await expect(caller.dashboard.importVerifiedSnapshotHandoffFrame({
      packageReference: "OJALA_EVIDENCIA_16OCT_1743.zip",
      capture: visualCaptureV3("1792184419.505434-vz87p4"),
      imageDataUrl: visualImageDataUrl,
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();
  });

  it("does not allow a non-admin session to import a recovered recording frame", async () => {
    const caller = appRouter.createCaller(createContext("user", 1));

    await expect(caller.dashboard.importRecordingExtractedHandoffFrame({
      caseReference: "ojala-2026-09-26-165652-170652",
      capture: visualCaptureV3("recovered-scene-non-admin"),
      imageDataUrl: visualImageDataUrl,
    })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();
  });

  it("binds a recovered recording frame to the authenticated manager store", async () => {
    dbMocks.getActiveStoreById.mockResolvedValueOnce(storeTwo);
    dbMocks.reserveHandoffVisualEvent.mockResolvedValueOnce({
      event: {
        id: 612, analysisStatus: "pending_review", imageKey: null, analysisAttempts: 0,
        imageSha256: visualImageSha256, capturedAt: new Date("2026-07-18T22:03:00.000Z"),
        evidenceOrigin: "recording_extracted_frame",
        zoneId: visualZone.id, zoneGeometryVersion: visualZone.geometryVersion, zoneGeometryJson: visualZone.polygonJson,
      },
      created: true,
    });
    dbMocks.attachHandoffVisualImage.mockResolvedValueOnce({
      id: 612, analysisStatus: "pending_review", imageKey: "frigate-handoff-recovery/store-2.jpg", analysisAttempts: 0,
      imageSha256: visualImageSha256, capturedAt: new Date("2026-07-18T22:03:00.000Z"),
      evidenceOrigin: "recording_extracted_frame",
      zoneId: visualZone.id, zoneGeometryVersion: visualZone.geometryVersion, zoneGeometryJson: visualZone.polygonJson,
    });
    dbMocks.finalizeHandoffVisualAnalysis.mockResolvedValueOnce({ id: 612, analysisStatus: "pending_review" });
    const caller = appRouter.createCaller(createContext("admin", 2));

    await caller.dashboard.importRecordingExtractedHandoffFrame({
      caseReference: "ojala-2026-09-26-165652-170652",
      capture: visualCaptureV3("recovered-scene-store-two"),
      imageDataUrl: visualImageDataUrl,
    });

    expect(dbMocks.reserveHandoffVisualEvent).toHaveBeenCalledWith(expect.objectContaining({ storeId: 2, evidenceOrigin: "recording_extracted_frame" }));
  });

  it("rejects a cross-origin cup-event collision before it can change a visual label", async () => {
    dbMocks.reserveHandoffVisualEvent.mockRejectedValueOnce(new Error("cup_event_id is already reserved for a different evidence origin"));
    const caller = appRouter.createCaller(createContext("admin", 1));

    await expect(caller.dashboard.importRecordingExtractedHandoffFrame({
      caseReference: "ojala-2026-09-26-165652-170652",
      capture: visualCaptureV3("reused-automatic-event"),
      imageDataUrl: visualImageDataUrl,
    })).rejects.toThrow("different evidence origin");
    expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
    expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
  });

  it("keeps an AI outage queued for retry without treating the image as a count", async () => {
    handoffVisualMocks.analyzeHandoffVisualImage.mockRejectedValueOnce(new Error("temporary model outage"));
    const caller = appRouter.createCaller(createContext(null));

    const result = await caller.frigate.submitHandoffVisual({
      apiKey: "test-frigate-key",
      capture: visualCapture("cup-event-0002"),
      imageDataUrl: visualImageDataUrl,
    });

    expect(result).toEqual({ success: true, eventId: 610, status: "pending_review", disposition: "queued_for_retry", retryable: true });
    expect(dbMocks.deferHandoffVisualAnalysis).toHaveBeenCalledWith(expect.objectContaining({ id: 610, storeId: 1, analysisLeaseToken: "fixture-lease-token" }));
    expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
  });

  it("replays a fractional +00:00 capture using preserved sidecar identity instead of database timestamp precision", async () => {
    const originalTimestamp = "2026-07-18T22:03:00.230890+00:00";
    dbMocks.reserveHandoffVisualEvent.mockResolvedValueOnce({
      event: {
        id: 610, analysisStatus: "pending_review", imageKey: "frigate-handoff-verified/fixture.jpg", analysisAttempts: 0,
        imageSha256: visualImageSha256, capturedAt: new Date("2026-07-18T22:03:00.000Z"),
        captureMetadataJson: JSON.stringify({ captured_at_utc: originalTimestamp }),
        evidenceOrigin: "verified_snapshot",
        zoneId: visualZone.id, zoneGeometryVersion: visualZone.geometryVersion, zoneGeometryJson: visualZone.polygonJson,
      },
      created: false,
    });
    const caller = appRouter.createCaller(createContext(null));

    await expect(caller.frigate.submitHandoffVisual({
      apiKey: "test-frigate-key",
      capture: visualCapture("cup-event-fractional-retry", originalTimestamp),
      imageDataUrl: visualImageDataUrl,
    })).resolves.toMatchObject({ success: true, eventId: 610 });
  });

  it("retains evidence pending when real store-camera geometry has not been configured", async () => {
    dbMocks.getActiveHandoffCameraZone.mockResolvedValueOnce(null);
    dbMocks.reserveHandoffVisualEvent.mockResolvedValueOnce({
      event: {
        id: 611, analysisStatus: "pending_review", imageKey: null, analysisAttempts: 0,
        imageSha256: visualImageSha256, capturedAt: new Date("2026-07-18T22:03:00.000Z"),
        evidenceOrigin: "verified_snapshot",
        zoneId: null, zoneGeometryVersion: null, zoneGeometryJson: null,
      },
      created: true,
    });
    dbMocks.attachHandoffVisualImage.mockResolvedValueOnce({
      id: 611, analysisStatus: "pending_review", imageKey: "frigate-handoff-verified/unconfigured.jpg", analysisAttempts: 0,
      imageSha256: visualImageSha256, capturedAt: new Date("2026-07-18T22:03:00.000Z"),
      evidenceOrigin: "verified_snapshot",
      zoneId: null, zoneGeometryVersion: null, zoneGeometryJson: null,
    });
    dbMocks.queueHandoffVisualForZoneConfiguration.mockResolvedValueOnce({ id: 611, analysisStatus: "pending_review" });
    const caller = appRouter.createCaller(createContext(null));

    const result = await caller.frigate.submitHandoffVisual({
      apiKey: "test-frigate-key", capture: visualCapture("cup-event-no-zone"), imageDataUrl: visualImageDataUrl,
    });

    expect(result).toEqual({ success: true, eventId: 611, status: "pending_review", disposition: "awaiting_zone_configuration", retryable: true });
    expect(dbMocks.queueHandoffVisualForZoneConfiguration).toHaveBeenCalledWith({ id: 611, storeId: 1 });
    expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
  });

  it("never authorizes a v3 capture from client geometry that disagrees with the server-configured zone", async () => {
    const caller = appRouter.createCaller(createContext(null));
    const result = await caller.frigate.submitHandoffVisual({
      apiKey: "test-frigate-key",
      capture: visualCaptureV3("cup-event-zone-mismatch", [{ x: 0.01, y: 0.01 }, { x: 0.2, y: 0.01 }, { x: 0.01, y: 0.2 }]),
      imageDataUrl: visualImageDataUrl,
    });

    expect(result).toEqual({ success: true, eventId: 610, status: "pending_review", disposition: "zone_metadata_mismatch", retryable: false });
    expect(dbMocks.queueHandoffVisualForZoneMismatch).toHaveBeenCalledWith({ id: 610, storeId: 1 });
    expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
  });

  it("rejects a capture whose sidecar checksum does not match the submitted image", async () => {
    const caller = appRouter.createCaller(createContext(null));
    await expect(caller.frigate.submitHandoffVisual({
      apiKey: "test-frigate-key",
      capture: { ...visualCapture("cup-event-tampered"), image_sha256: "0".repeat(64) },
      imageDataUrl: visualImageDataUrl,
    })).rejects.toThrow("does not match");
    expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();
  });

  it("scopes manager visual review records to the authenticated store", async () => {
    dbMocks.listHandoffVisualEvents.mockResolvedValue([]);
    dbMocks.reviewHandoffVisualEvent.mockResolvedValue({ id: 778, analysisStatus: "approved_by_manager" });
    const caller = appRouter.createCaller(createContext("admin", 2));

    await caller.dashboard.handoffVisualEvents({ status: "pending_review" });
    await caller.dashboard.reviewHandoffVisualEvent({ id: 778, decision: "approved_by_manager", reviewNotes: "Confirmed cup in handoff zone." });

    expect(dbMocks.listHandoffVisualEvents).toHaveBeenCalledWith(expect.objectContaining({ storeId: 2, status: "pending_review" }));
    expect(dbMocks.reviewHandoffVisualEvent).toHaveBeenCalledWith(expect.objectContaining({
      id: 778,
      storeId: 2,
      reviewedByUserId: 99,
    }));
  });

  it("scopes the overview visual-evidence aggregate to the authenticated store and selected date", async () => {
    dbMocks.getHandoffVisualEvidenceOverview.mockResolvedValue({
      total: 12,
      statusCounts: { pendingReview: 1, approvedByAi: 8, approvedByManager: 0, discardedByAi: 3, discardedByManager: 0 },
      latestReceivedAt: new Date("2026-10-18T22:41:19.000Z"),
      thumbnails: [],
    });

    await expect(appRouter.createCaller(createContext("admin", 2)).dashboard.handoffVisualEvidenceOverview({ businessDate: "2026-10-18" }))
      .resolves.toMatchObject({ total: 12 });
    expect(dbMocks.getHandoffVisualEvidenceOverview).toHaveBeenCalledWith({
      storeId: 2,
      businessDate: "2026-10-18",
      cameraName: "handoff",
    });

    await expect(appRouter.createCaller(createContext("user", 1)).dashboard.handoffVisualEvidenceOverview({ businessDate: "2026-10-18" }))
      .rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("returns date-specific human-review context only through the admin visual queue", async () => {
    dbMocks.listHandoffVisualEvents.mockResolvedValue([{
      id: 1,
      storeId: 1,
      businessDate: "2026-10-14",
      cameraName: "handoff",
      cupEventId: "rec-20261014-1792025013.917396-9t059b",
    }]);
    const caller = appRouter.createCaller(createContext("admin", 1));

    const events = await caller.dashboard.handoffVisualEvents({ businessDate: "2026-10-14", status: "pending_review" });

    expect(events[0]?.humanReviewContext).toMatchObject({
      sceneId: "scene-05",
      videoFile: "scene-05.mp4",
      classification: "candidate_positive",
    });
    expect(dbMocks.listHandoffVisualEvents).toHaveBeenCalledWith(expect.objectContaining({ storeId: 1 }));
  });

  it("returns a non-disclosing not-found error for a forged cross-store visual record ID", async () => {
    dbMocks.reviewHandoffVisualEvent.mockRejectedValueOnce(new Error("Handoff visual event was not found in this store"));
    const caller = appRouter.createCaller(createContext("admin", 2));

    await expect(caller.dashboard.reviewHandoffVisualEvent({
      id: 610,
      decision: "discarded_by_manager",
      reviewNotes: "forged cross-store attempt",
    })).rejects.toMatchObject({ code: "NOT_FOUND", message: "Handoff visual event was not found" });
  });

  it("records a staff clock-in through the shared portal timeclock procedure", async () => {
    dbMocks.clockInStaff.mockResolvedValue({
      id: 81,
      businessDate: "2026-05-05",
      staffName: "Karol",
      clockInAt: 1778000400000,
      clockOutAt: null,
      submittedByUserId: 1,
      createdAt: new Date("2026-05-05T16:00:00.000Z"),
      updatedAt: new Date("2026-05-05T16:00:00.000Z"),
    });

    const caller = appRouter.createCaller(createContext("user"));
    const result = await caller.timeclock.clockIn({ staffName: "Karol" });

    expect(result).toEqual({
      success: true,
      businessDate: "2026-05-05",
      entry: expect.objectContaining({
        id: 81,
        staffName: "Karol",
        clockOutAt: null,
      }),
    });
    expect(dbMocks.clockInStaff).toHaveBeenCalledWith({ storeId: 1, staffName: "Karol", submittedByUserId: 1 });
  });

  it("records a staff clock-out and exposes today's staff status", async () => {
    dbMocks.clockOutStaff.mockResolvedValue({
      id: 81,
      businessDate: "2026-05-05",
      staffName: "Karol",
      clockInAt: 1778000400000,
      clockOutAt: 1778029200000,
      submittedByUserId: 1,
      createdAt: new Date("2026-05-05T16:00:00.000Z"),
      updatedAt: new Date("2026-05-05T23:00:00.000Z"),
    });
    dbMocks.getTodayAttendance.mockResolvedValue([
      {
        staffName: "Karol",
        isClockedIn: false,
        activeEntry: null,
        latestEntry: {
          id: 81,
          businessDate: "2026-05-05",
          staffName: "Karol",
          clockInAt: 1778000400000,
          clockOutAt: 1778029200000,
          submittedByUserId: 1,
          createdAt: new Date("2026-05-05T16:00:00.000Z"),
          updatedAt: new Date("2026-05-05T23:00:00.000Z"),
        },
        todayEntries: [],
        totalHoursToday: 8,
      },
    ]);

    const caller = appRouter.createCaller(createContext("user"));
    const clockOutResult = await caller.timeclock.clockOut({ staffName: "Karol" });
    const statusResult = await caller.timeclock.todayStatus({ businessDate: "2026-05-05" });

    expect(clockOutResult).toEqual({
      success: true,
      businessDate: "2026-05-05",
      entry: expect.objectContaining({
        staffName: "Karol",
        clockOutAt: 1778029200000,
      }),
    });
    expect(dbMocks.clockOutStaff).toHaveBeenCalledWith({ storeId: 1, staffName: "Karol", submittedByUserId: 1 });
    expect(statusResult).toEqual({
      businessDate: "2026-05-05",
      staff: expect.arrayContaining([
        expect.objectContaining({
          staffName: "Karol",
          totalHoursToday: 8,
        }),
      ]),
    });
    expect(dbMocks.getTodayAttendance).toHaveBeenCalledWith("2026-05-05", 1);
  });

  it("lets admin users save a manual or corrected attendance entry while blocking non-admin staff", async () => {
    dbMocks.saveAttendanceEntry.mockResolvedValue({
      id: 91,
      businessDate: "2026-05-09",
      staffName: "Karol",
      clockInAt: 1778338800000,
      clockOutAt: 1778367600000,
      submittedByUserId: 99,
      createdAt: new Date("2026-05-09T16:00:00.000Z"),
      updatedAt: new Date("2026-05-09T23:00:00.000Z"),
    });

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(
      adminCaller.timeclock.saveEntry({
        entryId: 91,
        staffName: "Karol",
        businessDate: "2026-05-09",
        clockInTime: "09:00",
        clockOutTime: "17:00",
      })
    ).resolves.toEqual({
      success: true,
      entry: expect.objectContaining({
        id: 91,
        staffName: "Karol",
        clockOutAt: 1778367600000,
      }),
    });

    expect(dbMocks.saveAttendanceEntry).toHaveBeenCalledWith({
      storeId: 1,
      entryId: 91,
      staffName: "Karol",
      businessDate: "2026-05-09",
      clockInAt: 1778342400000,
      clockOutAt: 1778371200000,
      submittedByUserId: 99,
    });

    const employeeCaller = appRouter.createCaller(createContext("user"));
    await expect(
      employeeCaller.timeclock.saveEntry({
        staffName: "Karol",
        businessDate: "2026-05-09",
        clockInTime: "09:00",
        clockOutTime: "17:00",
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets admin users load payroll hours while blocking non-admin staff from the summary", async () => {
    dbMocks.getWeeklyAttendanceSummary.mockResolvedValue({
      startDate: "2026-04-27",
      endDate: "2026-05-03",
      staff: [
        {
          staffName: "Karol",
          weeklyHours: 32,
          totalShiftCount: 4,
          openShiftCount: 0,
          dailyHours: [{ businessDate: "2026-04-27", hours: 8, shiftCount: 1, openShiftCount: 0 }],
        },
      ],
    });

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(adminCaller.timeclock.weeklyHours({ startDate: "2026-04-27", endDate: "2026-05-03" })).resolves.toEqual(
      expect.objectContaining({
        startDate: "2026-04-27",
        endDate: "2026-05-03",
        staff: expect.arrayContaining([
          expect.objectContaining({ staffName: "Karol", weeklyHours: 32 }),
        ]),
      }),
    );
    expect(dbMocks.getWeeklyAttendanceSummary).toHaveBeenCalledWith({ startDate: "2026-04-27", endDate: "2026-05-03", storeId: 1 });

    const employeeCaller = appRouter.createCaller(createContext("user"));
    await expect(employeeCaller.timeclock.weeklyHours({ startDate: "2026-04-27", endDate: "2026-05-03" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("lets admin users load the detailed time book log for a selected payroll period", async () => {
    dbMocks.getAttendanceTimeBook.mockResolvedValue({
      startDate: "2026-04-27",
      endDate: "2026-05-03",
      totalHours: 14.5,
      totalShiftCount: 2,
      openShiftCount: 0,
      dailyTotals: [
        { businessDate: "2026-04-27", totalHours: 6.5, shiftCount: 1, openShiftCount: 0 },
        { businessDate: "2026-04-28", totalHours: 8, shiftCount: 1, openShiftCount: 0 },
      ],
      staff: [
        {
          staffName: "Karol",
          totalHours: 14.5,
          totalShiftCount: 2,
          openShiftCount: 0,
          dailyLogs: [
            {
              businessDate: "2026-04-27",
              totalHours: 6.5,
              shiftCount: 1,
              openShiftCount: 0,
              entries: [
                {
                  id: 91,
                  businessDate: "2026-04-27",
                  staffName: "Karol",
                  clockInAt: 1777276800000,
                  clockOutAt: 1777300200000,
                  submittedByUserId: 1,
                  createdAt: new Date("2026-04-27T16:00:00.000Z"),
                  updatedAt: new Date("2026-04-27T22:30:00.000Z"),
                  hoursWorked: 6.5,
                },
              ],
            },
          ],
        },
      ],
    });

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(adminCaller.timeclock.timeBook({ startDate: "2026-04-27", endDate: "2026-05-03" })).resolves.toEqual(
      expect.objectContaining({
        startDate: "2026-04-27",
        endDate: "2026-05-03",
        totalHours: 14.5,
        staff: expect.arrayContaining([
          expect.objectContaining({
            staffName: "Karol",
            totalHours: 14.5,
          }),
        ]),
      }),
    );
    expect(dbMocks.getAttendanceTimeBook).toHaveBeenCalledWith({ startDate: "2026-04-27", endDate: "2026-05-03", storeId: 1 });
  });

  it("loads editable opening checklist questions for employees", async () => {
    dbMocks.listChecklistQuestions.mockResolvedValue([
      {
        id: 1,
        checklistType: "opening",
        sectionTitle: "Equipment",
        prompt: "Freezers ON and cold",
        detailPrompt: "If no, what is wrong?",
        detailTrigger: "No",
        displayOrder: 1,
        isActive: 1,
      },
    ]);

    const caller = appRouter.createCaller(createContext("user"));
    const result = await caller.forms.checklistQuestions({ checklistType: "opening" });

    expect(result).toHaveLength(1);
    expect(dbMocks.listChecklistQuestions).toHaveBeenCalledWith("opening", 1);
  });

  it("submits an opening checklist with stock counts and structured yes-no answers", async () => {
    dbMocks.createOpeningChecklist.mockResolvedValue({
      businessDate: "2026-04-21",
      staffName: "Ava",
      cashMatchesSystem: "Yes",
      storeReadyStatus: "No",
    });

    const caller = appRouter.createCaller(createContext("user"));
    const result = await caller.forms.submitOpening({
      businessDate: "2026-04-21",
      staffName: "Ava",
      startingCash: 120,
      cashCountedAndCorrect: "Yes",
      storeReadyToOpen: "No",
      stockCounts: {
        cups4oz: 24,
        cups8oz: 18,
        cupsPint: 12,
        cupsLiter: 6,
        lids4oz: 24,
        lids8oz: 18,
        lidsPint: 12,
        lidsLiter: 6,
        spoons: 140,
      },
      checklistAnswers: [
        {
          questionId: 1,
          sectionTitle: "Equipment",
          prompt: "Freezers ON and cold",
          answer: "Yes",
          detail: "",
        },
        {
          questionId: 2,
          sectionTitle: "Employee Preparation",
          prompt: "Shirt clean and ironed",
          answer: "No",
          detail: "Need replacement shirt",
        },
      ],
      notes: "Opening concern logged",
      origin: "https://ojaladarsh-m6piugsr.manus.space",
    });

    expect(result).toEqual({ success: true });
    expect(dbMocks.createOpeningChecklist).toHaveBeenCalledWith(
      expect.objectContaining({
        businessDate: "2026-04-21",
        staffName: "Ava",
        startingCash: "120.00",
        cashMatchesSystem: "Yes",
        storeReadyStatus: "No",
        setupStatus: expect.stringContaining("Cup counts — 4oz: 24, 8oz: 18, Pint: 12, Liter: 6"),
        responseJson: expect.stringContaining("\"spoons\":140"),
        submittedByUserId: 1,
      })
    );
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Opening form submitted for 2026-04-21",
        content: expect.stringContaining("Failed confirmations: 1"),
      })
    );
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("https://ojaladarsh-m6piugsr.manus.space/dashboard"),
      })
    );
  });

  it("submits a closing checklist using the checklist confirmation for store closed properly", async () => {
    dbMocks.createClosingChecklist.mockResolvedValue({
      businessDate: "2026-04-21",
      staffName: "Marco",
      cashMatchesSystem: "No",
      storeClosedStatus: "Yes",
    });

    const caller = appRouter.createCaller(createContext("user"));
    const result = await caller.forms.submitClosing({
      businessDate: "2026-04-21",
      staffName: "Marco",
      cashCounted: 210,
      cashMatchesSystem: "No",
      checklistAnswers: [
        {
          questionId: 7,
          sectionTitle: "Cleaning",
          prompt: "Trash taken out",
          answer: "No",
          detail: "Waiting on pickup",
        },
        {
          questionId: 8,
          sectionTitle: "Final",
          prompt: "Store closed properly",
          answer: "Yes",
          detail: "",
        },
      ],
      notes: "Closing note",
      origin: "https://ojaladarsh-m6piugsr.manus.space",
    });

    expect(result).toEqual({ success: true });
    expect(dbMocks.createClosingChecklist).toHaveBeenCalledWith(
      expect.objectContaining({
        cashCounted: "210.00",
        cashMatchesSystem: "No",
        storeClosedStatus: "Yes",
        productStorageStatus: expect.stringContaining("Store closed properly: Yes"),
        responseJson: expect.stringContaining("Trash taken out"),
      })
    );
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Closing form submitted for 2026-04-21",
        content: expect.stringContaining("Failed confirmations: 1"),
      })
    );
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("https://ojaladarsh-m6piugsr.manus.space/dashboard"),
      })
    );
  });

  it("blocks a staff closing submission for a past business date when the store timezone is authenticated", async () => {
    const context = { ...createContext("user"), storeTimezone: "America/Mazatlan" };
    await expect(appRouter.createCaller(context).forms.submitClosing({
      businessDate: "2026-10-23",
      staffName: "Marco",
      cashCounted: 210,
      cashMatchesSystem: "No",
      checklistAnswers: [{ questionId: 7, sectionTitle: "Final", prompt: "Store closed properly", answer: "Yes", detail: "" }],
      notes: "Historical staff attempt",
    })).rejects.toMatchObject({ code: "BAD_REQUEST", message: expect.stringContaining("current business date") });
    expect(dbMocks.createClosingChecklist).not.toHaveBeenCalled();
  });

  it.each([null, "user"] as const)("keeps retroactive closing admin-only for %s", async role => {
    await expect(appRouter.createCaller({ ...createContext(role), storeTimezone: "America/Mazatlan" }).forms.adminRetroactiveClosingStatus({ businessDate: "2026-10-22" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("lets employees submit inventory updates and notifies the owner with the saved quantity", async () => {
    dbMocks.updateInventoryCount.mockResolvedValue({
      id: 41,
      itemName: "To-Go Bags",
      currentQuantity: 18,
      unitType: "units",
    });

    const caller = appRouter.createCaller(createContext("user"));
    const result = await caller.forms.submitInventoryUpdate({
      id: 41,
      currentQuantity: 18,
      notes: "Packaging restocked and counted by front counter",
    });

    expect(result).toEqual({
      success: true,
      item: {
        id: 41,
        itemName: "To-Go Bags",
        currentQuantity: 18,
        unitType: "units",
      },
    });
    expect(dbMocks.updateInventoryCount).toHaveBeenCalledWith({
      storeId: 1,
      id: 41,
      currentQuantity: "18.00",
      notes: "Packaging restocked and counted by front counter",
    });
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Inventory updated: To-Go Bags",
        content: expect.stringContaining("updated To-Go Bags to 18 units"),
      })
    );
  });

  it("sends one consolidated owner alert for a full inventory submission summary", async () => {
    const caller = appRouter.createCaller(createContext("user"));
    const result = await caller.forms.submitInventorySubmissionSummary({
      businessDate: "2026-04-25",
      staffName: "Ojala Staff",
      gelatoEntryCount: 14,
      itemSummaries: [
        { itemName: "4oz To-Go Cups", currentQuantity: 88, unitType: "units", department: "Utensils & Cleaning" },
        { itemName: "Cane Sugar", currentQuantity: 12.5, unitType: "kg", department: "Ingredients" },
      ],
      origin: "https://ojaladarsh-m6piugsr.manus.space",
    });

    expect(result).toEqual({ success: true });
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Inventory updated for 2026-04-25",
        content: expect.stringContaining("submitted 2 inventory updates for 2026-04-25"),
      })
    );
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Ready-made gelato entries saved: 14."),
      })
    );
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("Review: https://ojaladarsh-m6piugsr.manus.space/dashboard"),
      })
    );
  });

  it("lets employees save ready-made gelato opening measurements for the business date", async () => {
    dbMocks.saveReadyMadeGelatoWeights.mockResolvedValue([
      {
        id: 1,
        businessDate: "2026-04-22",
        flavor: "Vanilla",
        shiftType: "opening",
        smallPanCount: 1,
        smallGrossWeightKg: 1.9,
        largePanCount: 1,
        largeGrossWeightKg: 4.3,
        netWeightKg: 5.51,
        totalWeightOunces: 194.5,
        totalVolumeOunces: 272,
      },
      {
        id: 2,
        businessDate: "2026-04-22",
        flavor: "Chocolate",
        shiftType: "opening",
        smallPanCount: 1,
        smallGrossWeightKg: 1.8,
        largePanCount: 0,
        largeGrossWeightKg: 0,
        netWeightKg: 1.51,
        totalWeightOunces: 53.26,
        totalVolumeOunces: 104.79,
      },
    ]);

    const caller = appRouter.createCaller(createContext("user"));
    const result = await caller.forms.submitReadyMadeGelato({
      businessDate: "2026-04-22",
      shiftType: "opening",
      entries: [
        { flavor: "Vanilla", smallPanCount: 1, smallGrossWeightKg: 1.9, largePanCount: 1, largeGrossWeightKg: 4.3 },
        { flavor: "Chocolate", smallPanCount: 1, smallGrossWeightKg: 1.8, largePanCount: 0, largeGrossWeightKg: 0 },
      ],
    });

    expect(result).toEqual({
      success: true,
      records: [
        expect.objectContaining({ flavor: "Vanilla", shiftType: "opening", totalVolumeOunces: 272 }),
        expect.objectContaining({ flavor: "Chocolate", shiftType: "opening", totalVolumeOunces: 104.79 }),
      ],
    });
    expect(dbMocks.saveReadyMadeGelatoWeights).toHaveBeenCalledWith({
      storeId: 1,
      businessDate: "2026-04-22",
      shiftType: "opening",
      submittedByUserId: 1,
      entries: [
        { flavor: "Vanilla", smallPanCount: 1, smallGrossWeightKg: "1.90", largePanCount: 1, largeGrossWeightKg: "4.30" },
        { flavor: "Chocolate", smallPanCount: 1, smallGrossWeightKg: "1.80", largePanCount: 0, largeGrossWeightKg: "0.00" },
      ],
    });
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Ready-made gelato opening saved: 2026-04-22",
        content: expect.stringContaining("saved 2 opening gelato measurements"),
      })
    );
  });

  it("stores photo-assisted submission history entries for manager review and can send one final owner notification", async () => {
    dbMocks.createSubmissionHistoryEntry.mockResolvedValue({
      id: 501,
      businessDate: "2026-04-29",
      submissionType: "opening",
      staffName: "Ava",
      submittedByUserId: 1,
      payload: {
        gelatoEntryMode: "photo",
        analyzedPhotos: [{ fileName: "IMG_1001.jpeg", imageUrl: "/manus-storage/example.jpg", flavor: "Ruby Port", smallPanCount: 1, largePanCount: 0, combinedGrossWeightKg: 1.47, confidence: "high" }],
      },
    });

    const caller = appRouter.createCaller(createContext("user"));
    const result = await caller.forms.submitSubmissionHistory({
      businessDate: "2026-04-29",
      submissionType: "opening",
      staffName: "Ava",
      notifyOwner: true,
      origin: "https://ojaladarsh-m6piugsr.manus.space",
      notificationSummary: {
        title: "Opening form submitted for 2026-04-29",
        summary: "Ava submitted the opening form. Cash counted and correct: Yes. Store ready: Yes. Failed confirmations: 0.",
      },
      payload: {
        gelatoEntryMode: "photo",
        analyzedPhotos: [{ fileName: "IMG_1001.jpeg", imageUrl: "/manus-storage/example.jpg", flavor: "Ruby Port", smallPanCount: 1, largePanCount: 0, combinedGrossWeightKg: 1.47, confidence: "high" }],
      },
    });

    expect(result).toEqual({
      success: true,
      entry: expect.objectContaining({ id: 501, submissionType: "opening", staffName: "Ava" }),
    });
    expect(dbMocks.createSubmissionHistoryEntry).toHaveBeenCalledWith({
      storeId: 1,
      businessDate: "2026-04-29",
      submissionType: "opening",
      staffName: "Ava",
      submittedByUserId: 1,
      payload: expect.objectContaining({ gelatoEntryMode: "photo" }),
    });
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith({
      title: "Opening form submitted for 2026-04-29",
      content: "Ava submitted the opening form. Cash counted and correct: Yes. Store ready: Yes. Failed confirmations: 0. Review: https://ojaladarsh-m6piugsr.manus.space/dashboard",
    });
  });

  it("accepts up to 20 gelato photos for analysis and rejects larger batches", async () => {
    const caller = appRouter.createCaller(createContext("user"));
    const basePhoto = { fileName: "IMG.jpeg", mimeType: "image/jpeg", dataUrl: "data:image/jpeg;base64,abc" };

    await expect(
      caller.forms.extractGelatoPhotos({
        shiftType: "opening",
        photos: Array.from({ length: 20 }, (_, index) => ({ ...basePhoto, fileName: `IMG-${index + 1}.jpeg` })),
      }),
    ).resolves.toMatchObject({ success: true, shiftType: "opening" });

    await expect(
      caller.forms.extractGelatoPhotos({
        shiftType: "opening",
        photos: Array.from({ length: 21 }, (_, index) => ({ ...basePhoto, fileName: `IMG-${index + 1}.jpeg` })),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("rejects future business dates before creating a new opening submission", async () => {
    const caller = appRouter.createCaller(createContext("user"));

    await expect(
      caller.forms.submitOpening({
        businessDate: "2099-05-03",
        staffName: "Ava",
        startingCash: 120,
        cashCountedAndCorrect: "Yes",
        storeReadyToOpen: "Yes",
        stockCounts: {
          cups4oz: 24,
          cups8oz: 18,
          cupsPint: 12,
          cupsLiter: 6,
          lids4oz: 24,
          lids8oz: 18,
          lidsPint: 12,
          lidsLiter: 6,
          spoons: 140,
        },
        checklistAnswers: [
          {
            questionId: 1,
            sectionTitle: "Equipment",
            prompt: "Freezers ON and cold",
            answer: "Yes",
            detail: "",
          },
        ],
        notes: "",
      })
    ).rejects.toThrow("Future business dates are not allowed.");

    expect(dbMocks.createOpeningChecklist).not.toHaveBeenCalled();
  });

  it("lets admin users load submission history for the selected business date", async () => {
    dbMocks.listSubmissionHistoryEntries.mockResolvedValue([
      {
        id: 701,
        businessDate: "2026-04-29",
        submissionType: "closing",
        staffName: "Marco",
        createdAt: new Date("2026-04-30T05:15:00.000Z"),
        payload: {
          notes: { general: "Everything cleaned." },
          analyzedPhotos: [
            {
              fileName: "closing-scale.jpg",
              imageUrl: "/manus-storage/photo",
              flavor: "Vanilla",
              smallPanCount: 1,
              largePanCount: 1,
              combinedGrossWeightKg: 3.95,
              confidence: "high",
              warning: "",
            },
          ],
        },
      },
    ]);

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(adminCaller.dashboard.submissionHistory({ businessDate: "2026-04-29" })).resolves.toEqual([
      expect.objectContaining({ id: 701, submissionType: "closing", staffName: "Marco" }),
    ]);
    expect(dbMocks.listSubmissionHistoryEntries).toHaveBeenCalledWith("2026-04-29", 1);

    const employeeCaller = appRouter.createCaller(createContext("user"));
    await expect(employeeCaller.dashboard.submissionHistory({ businessDate: "2026-04-29" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("allows admin users to overwrite saved form values for a historical submission", async () => {
    dbMocks.updateSubmissionHistoryForm.mockResolvedValue({
      id: 811,
      businessDate: "2026-05-09",
      submissionType: "closing",
      staffName: "Karol",
      payloadJson: JSON.stringify({
        form: {
          cups4ozHere: 10,
          cups4ozToGo: 2,
        },
      }),
      submittedByUserId: 99,
      createdAt: new Date("2026-05-10T05:00:00.000Z"),
      updatedAt: new Date("2026-05-10T05:30:00.000Z"),
    });

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(
      adminCaller.dashboard.updateSubmissionForm({
        entryId: 811,
        form: {
          cups4ozHere: 10,
          cups4ozToGo: 2,
        },
      })
    ).resolves.toEqual({
      success: true,
      entry: expect.objectContaining({ id: 811, staffName: "Karol" }),
    });

    expect(dbMocks.updateSubmissionHistoryForm).toHaveBeenCalledWith({
      storeId: 1,
      entryId: 811,
      form: {
        cups4ozHere: 10,
        cups4ozToGo: 2,
      },
      submittedByUserId: 99,
    });

    const employeeCaller = appRouter.createCaller(createContext("user"));
    await expect(
      employeeCaller.dashboard.updateSubmissionForm({
        entryId: 811,
        form: {
          cups4ozHere: 10,
          cups4ozToGo: 2,
        },
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("allows admin users to overwrite saved gelato rows for a historical submission", async () => {
    dbMocks.updateSubmissionHistoryGelato.mockResolvedValue({
      id: 812,
      businessDate: "2026-05-09",
      submissionType: "closing",
      staffName: "Marco",
      payload: {
        gelatoEntries: [
          {
            flavor: "Vanilla",
            smallPanCount: 1,
            smallGrossWeightKg: 1.62,
            largePanCount: 1,
            largeGrossWeightKg: 3.72,
          },
        ],
      },
    });

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(
      adminCaller.dashboard.updateSubmissionGelato({
        entryId: 812,
        gelatoEntries: [
          {
            flavor: "Vanilla",
            smallPanCount: 1,
            smallGrossWeightKg: 1.618,
            largePanCount: 1,
            largeGrossWeightKg: 3.724,
          },
        ],
      })
    ).resolves.toEqual({
      success: true,
      entry: expect.objectContaining({ id: 812, businessDate: "2026-05-09", submissionType: "closing" }),
    });

    expect(dbMocks.updateSubmissionHistoryGelato).toHaveBeenCalledWith({
      storeId: 1,
      entryId: 812,
      submittedByUserId: 99,
      gelatoEntryMode: undefined,
      analyzedPhotos: undefined,
      gelatoEntries: [
        {
          flavor: "Vanilla",
          smallPanCount: 1,
          smallGrossWeightKg: "1.618",
          largePanCount: 1,
          largeGrossWeightKg: "3.724",
          combinedGrossWeightKg: undefined,
        },
      ],
    });

    const employeeCaller = appRouter.createCaller(createContext("user"));
    await expect(
      employeeCaller.dashboard.updateSubmissionGelato({
        entryId: 812,
        gelatoEntries: [
          {
            flavor: "Vanilla",
            smallPanCount: 1,
            smallGrossWeightKg: 1.618,
            largePanCount: 1,
            largeGrossWeightKg: 3.724,
          },
        ],
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("forwards photo-based submission corrections with reviewed analyzed photos for admin users", async () => {
    dbMocks.updateSubmissionHistoryGelato.mockResolvedValue({
      id: 815,
      businessDate: "2026-05-09",
      submissionType: "closing",
      staffName: "Marco",
      payload: {
        gelatoEntryMode: "photo",
        analyzedPhotos: [
          {
            fileName: "closing-scale.jpg",
            imageUrl: "/manus-storage/photo",
            imageKey: "uploads/closing-scale.jpg",
            flavor: "Vanilla",
            smallPanCount: 1,
            largePanCount: 1,
            combinedGrossWeightKg: 5.342,
            confidence: "high",
            warning: "",
          },
        ],
        gelatoEntries: [
          {
            flavor: "Vanilla",
            smallPanCount: 1,
            smallGrossWeightKg: 1.62,
            largePanCount: 1,
            largeGrossWeightKg: 3.72,
          },
        ],
      },
    });

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(
      adminCaller.dashboard.updateSubmissionGelato({
        entryId: 815,
        gelatoEntryMode: "photo",
        analyzedPhotos: [
          {
            fileName: "closing-scale.jpg",
            imageUrl: "/manus-storage/photo",
            imageKey: "uploads/closing-scale.jpg",
            flavor: "Vanilla",
            smallPanCount: 1,
            largePanCount: 1,
            combinedGrossWeightKg: 5.342,
            confidence: "high",
            warning: "",
          },
        ],
        gelatoEntries: [
          {
            flavor: "Vanilla",
            smallPanCount: 1,
            largePanCount: 1,
            combinedGrossWeightKg: 5.342,
          },
        ],
      })
    ).resolves.toEqual({
      success: true,
      entry: expect.objectContaining({ id: 815, businessDate: "2026-05-09", submissionType: "closing" }),
    });

    expect(dbMocks.updateSubmissionHistoryGelato).toHaveBeenCalledWith({
      storeId: 1,
      entryId: 815,
      submittedByUserId: 99,
      gelatoEntryMode: "photo",
      analyzedPhotos: [
        {
          fileName: "closing-scale.jpg",
          imageUrl: "/manus-storage/photo",
          imageKey: "uploads/closing-scale.jpg",
          flavor: "Vanilla",
          smallPanCount: 1,
          largePanCount: 1,
          combinedGrossWeightKg: 5.342,
          confidence: "high",
          warning: "",
        },
      ],
      gelatoEntries: [
        {
          flavor: "Vanilla",
          smallPanCount: 1,
          smallGrossWeightKg: undefined,
          largePanCount: 1,
          largeGrossWeightKg: undefined,
          combinedGrossWeightKg: "5.342",
        },
      ],
    });
  });

  it("allows only admin users to save checklist questions", async () => {
    dbMocks.saveChecklistQuestion.mockResolvedValue({
      id: 22,
      checklistType: "opening",
      sectionTitle: "Setup",
      prompt: "Menus visible and clean",
      detailPrompt: "If no, what is wrong?",
      detailTrigger: "No",
      displayOrder: 19,
      isActive: 1,
    });

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(
      adminCaller.dashboard.saveChecklistQuestion({
        checklistType: "opening",
        sectionTitle: "Setup",
        prompt: "Menus visible and clean",
        detailPrompt: "If no, what is wrong?",
        detailTrigger: "No",
        displayOrder: 19,
      })
    ).resolves.toEqual(
      expect.objectContaining({
        success: true,
      })
    );

    const employeeCaller = appRouter.createCaller(createContext("user"));
    await expect(
      employeeCaller.dashboard.saveChecklistQuestion({
        checklistType: "opening",
        sectionTitle: "Setup",
        prompt: "Menus visible and clean",
        detailPrompt: "If no, what is wrong?",
        detailTrigger: "No",
        displayOrder: 19,
      })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("submits an end-of-day report with compact here-and-to-go cup counts and notifies the owner", async () => {
    dbMocks.createEndOfDayReport.mockResolvedValue({
      businessDate: "2026-04-21",
      staffName: "Marco",
    });

    const caller = appRouter.createCaller(createContext("user"));
    const result = await caller.forms.submitEndOfDay({
      businessDate: "2026-04-21",
      staffName: "Marco",
      cups4ozHere: 4,
      cups4ozToGo: 8,
      cups8ozHere: 6,
      cups8ozToGo: 12,
      cupsPintHere: 2,
      cupsPintToGo: 4,
      cupsLiterHere: 1,
      cupsLiterToGo: 1,
      cashTotal: 250,
      cardTotal: 410,
      zelleTotal: 80,
      venmoTotal: 60,
      wasteNotes: "Two lids cracked",
      lowItemNotes: "Need spoons",
      generalNotes: "Steady evening traffic",
      origin: "https://ojaladarsh-m6piugsr.manus.space",
    });

    expect(result).toEqual({ success: true });
    expect(dbMocks.createEndOfDayReport).toHaveBeenCalledWith(
      expect.objectContaining({
        cashTotal: "250.00",
        cardTotal: "410.00",
        zelleTotal: "80.00",
        venmoTotal: "60.00",
        cups4oz: 12,
        cups4ozHere: 4,
        cups4ozToGo: 8,
        cups8oz: 18,
        cups8ozHere: 6,
        cups8ozToGo: 12,
        cupsPint: 4,
        cupsPintHere: 0,
        cupsPintToGo: 4,
        cupsLiter: 1,
        cupsLiterHere: 0,
        cupsLiterToGo: 1,
      })
    );
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Closing submission recorded for 2026-04-21",
        content: expect.stringContaining("Total sales: $800.00"),
      })
    );
    expect(notificationMocks.notifyOwner).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining("https://ojaladarsh-m6piugsr.manus.space/dashboard"),
      })
    );
  });

  it("allows only admin users to query the dashboard daily snapshot", async () => {
    dbMocks.getDailyOperationsSnapshot.mockResolvedValue({
      businessDate: "2026-04-21",
      reportCount: 1,
      openingSubmissionCount: 1,
      closingSubmissionCount: 1,
      sales: {
        total: 800,
        cash: 250,
        card: 410,
        zelle: 80,
        venmo: 60,
      },
      cups: { "4oz": 12, "8oz": 18, Pint: 6, Liter: 2 },
      cupsHere: { "4oz": 4, "8oz": 6, Pint: 2, Liter: 1 },
      cupsToGo: { "4oz": 8, "8oz": 12, Pint: 4, Liter: 1 },
      frigateCounts: { businessDate: "2026-04-21", cameraName: "handoff", cupsDetected: 42, peopleEntries: 0 },
      checklistCompletion: { opening: 1, closing: 1 },
      latestReportStaff: "Marco",
    });

    const adminCaller = appRouter.createCaller(createContext("admin"));
    await expect(adminCaller.dashboard.daily({ businessDate: "2026-04-21" })).resolves.toEqual(
      expect.objectContaining({
        businessDate: "2026-04-21",
        reportCount: 1,
        frigateCounts: expect.objectContaining({ cupsDetected: 42 }),
      })
    );

    expect(dbMocks.getDailyOperationsSnapshot).toHaveBeenCalledWith("2026-04-21", 1);

    dbMocks.getDailyOperationsSnapshot.mockClear();
    const secondStoreAdmin = appRouter.createCaller(createContext("admin", 2));
    await secondStoreAdmin.dashboard.daily({ businessDate: "2026-04-21" });
    expect(dbMocks.getDailyOperationsSnapshot).toHaveBeenCalledWith("2026-04-21", 2);

    const employeeCaller = appRouter.createCaller(createContext("user"));
    await expect(employeeCaller.dashboard.daily({ businessDate: "2026-04-21" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
  });

  it("returns the latest handoff-evidence date only for the authenticated store admin", async () => {
    dbMocks.getLatestHandoffCameraEvidenceDate.mockResolvedValue("2026-10-16");

    await expect(appRouter.createCaller(createContext("admin", 2)).dashboard.latestHandoffCameraEvidenceDate())
      .resolves.toBe("2026-10-16");
    expect(dbMocks.getLatestHandoffCameraEvidenceDate).toHaveBeenCalledWith(2);

    await expect(appRouter.createCaller(createContext("user", 1)).dashboard.latestHandoffCameraEvidenceDate())
      .rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});


describe("receipt-first machine ingestion", () => {
  const capture = visualCapture("durable-fixture-001");
  function persisted() { return {
    id: 701, storeId: 1, businessDate: "2026-07-18", cameraName: "handoff", cupEventId: capture.cup_event_id,
    imageSha256: visualImageSha256, imageKey: "private/original.jpg", evidenceOrigin: "verified_snapshot",
    capturedAt: new Date(capture.captured_at_utc), receivedAt: new Date("2026-07-18T22:03:02Z"),
    captureMetadataJson: JSON.stringify({ ...capture, schema_version: 2 }),
    analysisStatus: "pending_review", analysisAttempts: 0,
    zoneId: visualZone.id, zoneGeometryVersion: 1, zoneGeometryJson: visualZone.polygonJson,
    sourceDetail: '{"ingestionProtocol":"handoff_persisted_receipt_v1","originalSourceDetail":"verified_snapshot"}',
  }; }
  const request = () => ({ apiKey: "test-frigate-key", capture, imageDataUrl: visualImageDataUrl, receiptMode: "after_storage" as const });
  beforeEach(() => {
    vi.clearAllMocks(); dbMocks.resolveActiveStoreCredential.mockResolvedValue(null);
    dbMocks.getActiveStoreById.mockResolvedValue(storeOne);
    dbMocks.getActiveHandoffCameraZone.mockResolvedValue(visualZone);
    dbMocks.reserveHandoffVisualEvent.mockResolvedValue({ event: { ...persisted(), imageKey: null }, created: true });
    dbMocks.attachHandoffVisualImage.mockResolvedValue(persisted());
    dbMocks.getHandoffVisualEventById.mockResolvedValue(persisted());
    storageMocks.storagePut.mockResolvedValue({ key: "private/original.jpg", url: "/manus-storage/private/original.jpg" });
  });
  it("returns read-back persistence without invoking AI or writing any count", async () => {
    const result = await appRouter.createCaller(createContext(null)).frigate.submitHandoffVisual(request());
    expect(result).toMatchObject({ success: true, eventId: 701, status: "pending_review", retryable: false,
      receipt: { protocol: "handoff_persisted_receipt_v1", evidencePersisted: true, physicalCupCountCreated: false,
        storeId: 1, cupEventId: capture.cup_event_id, imageSha256: visualImageSha256 } });
    expect(dbMocks.getHandoffVisualEventById).toHaveBeenCalledWith({id:701,storeId:1});
    expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
    expect(dbMocks.claimHandoffVisualAnalysis).not.toHaveBeenCalled();
    expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
    expect(dbMocks.createEndOfDayReport).not.toHaveBeenCalled();
    expect(dbMocks.updateInventoryCount).not.toHaveBeenCalled();
  });
  it("uses the newest persisted status if analysis finishes before read-back", async () => {
    dbMocks.getHandoffVisualEventById.mockResolvedValueOnce({ ...persisted(), analysisStatus: "approved_by_ai" });
    const result = await appRouter.createCaller(createContext(null)).frigate.submitHandoffVisual(request());
    expect(result).toMatchObject({status:"approved_by_ai",receipt:{analysisStatus:"approved_by_ai"}});
    expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
  });
  it("does not acknowledge a storage failure", async () => {
    storageMocks.storagePut.mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(appRouter.createCaller(createContext(null)).frigate.submitHandoffVisual(request())).rejects.toThrow();
    expect(dbMocks.getHandoffVisualEventById).not.toHaveBeenCalled();
  });
  it("does not acknowledge a mismatched read-back tenant", async () => {
    dbMocks.getHandoffVisualEventById.mockResolvedValueOnce({ ...persisted(), storeId: 2 });
    await expect(appRouter.createCaller(createContext(null)).frigate.submitHandoffVisual(request())).rejects.toThrow("does not match");
  });
  it("does not acknowledge an absent read-back row", async () => {
    dbMocks.getHandoffVisualEventById.mockResolvedValueOnce(null);
    await expect(appRouter.createCaller(createContext(null)).frigate.submitHandoffVisual(request())).rejects.toThrow("receipt unavailable");
  });
  it("replays the same receipt without uploading again or replacing a manager decision", async () => {
    const event = { ...persisted(), analysisStatus: "approved_by_manager" };
    dbMocks.reserveHandoffVisualEvent.mockResolvedValue({ event, created: false });
    dbMocks.getHandoffVisualEventById.mockResolvedValue(event);
    const caller = appRouter.createCaller(createContext(null));
    const a = await caller.frigate.submitHandoffVisual(request());
    const b = await caller.frigate.submitHandoffVisual(request());
    expect(a).toEqual(b);expect(a).toMatchObject({status:"approved_by_manager"});
    expect(storageMocks.storagePut).not.toHaveBeenCalled();
    expect(dbMocks.claimHandoffVisualAnalysis).not.toHaveBeenCalled();
  });
  it("resolves the store from credentials even when a payload tries to name another", async () => {
    const result = await appRouter.createCaller(createContext(null)).frigate.submitHandoffVisual({ ...request(), storeId: 2 } as never);
    expect(result).toMatchObject({receipt:{storeId:1}});
    expect(dbMocks.reserveHandoffVisualEvent).toHaveBeenCalledWith(expect.objectContaining({storeId:1}));
  });
  it("rejects invalid credentials before storing any evidence", async () => {
    await expect(appRouter.createCaller(createContext(null)).frigate.submitHandoffVisual({ ...request(), apiKey:"invalid-fixture" })).rejects.toMatchObject({code:"UNAUTHORIZED"});
    expect(storageMocks.storagePut).not.toHaveBeenCalled();expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();
  });
});

describe("cup size annotations authorization", () => {
  const request = {id: 930001, expectedRevision: "a".repeat(64), items:[{slot:1,size:"pint" as const,note:""}]};
  it("uses authenticated store and actor, never request-supplied tenancy", async () => {
    dbMocks.saveHandoffCupDescriptions.mockResolvedValueOnce({id:930001});
    await appRouter.createCaller(createContext("admin",2)).dashboard.saveHandoffCupDescriptions(request);
    expect(dbMocks.saveHandoffCupDescriptions).toHaveBeenCalledWith({...request,storeId:2,userId:99});
  });
  it("blocks staff", async () => {
    await expect(appRouter.createCaller(createContext("user",1)).dashboard.saveHandoffCupDescriptions(request)).rejects.toMatchObject({code:"FORBIDDEN"});
  });
  it("rejects duplicate cup positions", async () => {
    await expect(appRouter.createCaller(createContext("admin",1)).dashboard.saveHandoffCupDescriptions({...request,items:[request.items[0],request.items[0]]})).rejects.toMatchObject({code:"BAD_REQUEST"});
  });
  it("does not disclose foreign rows", async () => {
    dbMocks.saveHandoffCupDescriptions.mockRejectedValueOnce(new Error("Handoff visual event was not found in this store"));
    await expect(appRouter.createCaller(createContext("admin",2)).dashboard.saveHandoffCupDescriptions(request)).rejects.toMatchObject({code:"NOT_FOUND"});
  });
  it("reports concurrent editing instead of replacing it", async () => {
    dbMocks.saveHandoffCupDescriptions.mockRejectedValueOnce(new Error("Cup descriptions changed; reload before saving"));
    await expect(appRouter.createCaller(createContext("admin",1)).dashboard.saveHandoffCupDescriptions(request)).rejects.toMatchObject({code:"CONFLICT"});
  });
  it("rejects injection of sales or counts", async () => {
    await expect(appRouter.createCaller(createContext("admin",1)).dashboard.saveHandoffCupDescriptions({...request,cupsDetected:999} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});
  });
});

describe("automatic cup-size route authorization",()=>{
 it("requires owner session for classification",async()=>{await expect(appRouter.createCaller(createContext("user",1)).dashboard.classifyHandoffCupSizes({id:17})).rejects.toMatchObject({code:"FORBIDDEN"});});
 it("does not accept caller-selected store",async()=>{await expect(appRouter.createCaller(createContext("admin",1)).dashboard.classifyHandoffCupSizes({id:17,storeId:2} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});});
 it("filters breakdown by authenticated store and date",async()=>{dbMocks.getHandoffCameraSizeBreakdown.mockResolvedValue({scope:"image_observations_not_unique_deliveries"});await appRouter.createCaller(createContext("admin",2)).dashboard.cameraSizeBreakdown({businessDate:"2026-10-22"});expect(dbMocks.getHandoffCameraSizeBreakdown).toHaveBeenCalledWith({storeId:2,businessDate:"2026-10-22"});});
});

describe("native local detector ledger authorization",()=>{
 const deviceId="00000000-0000-4000-8000-000000000001",businessDate="2026-01-20";
 const envelope=()=>{const documentJson=JSON.stringify({schemaVersion:1,protocol:"ojala_local_cup_ledger_v1",deviceId,cameraName:"handoff",businessDate,records:[]});return {sequence:1,documentJson,documentSha256:createHash("sha256").update(documentJson).digest("hex")};};
 beforeEach(()=>{vi.clearAllMocks();dbMocks.resolveActiveStoreCredential.mockResolvedValue(null);dbMocks.getActiveStoreById.mockResolvedValue(storeOne);localLedgerMocks.saveLocalLedger.mockResolvedValue({success:true,receipt:{persisted:true}});localLedgerMocks.readLocalLedger.mockResolvedValue(null);});
 it("offers a capability that does not require AI or a browser",async()=>{const r=await appRouter.createCaller(createContext(null)).frigate.localLedgerCapabilities();expect(r).toMatchObject({externalAiRequired:false,browserRequired:false,persistedReadbackRequired:true,initialWritePolicy:"conditional_create_then_readback"});});
 it("derives store solely from the managed machine credential",async()=>{dbMocks.resolveActiveStoreCredential.mockResolvedValue({store:storeTwo});await appRouter.createCaller(createContext(null)).frigate.submitLocalCupLedger({apiKey:"test-managed-native",...envelope()});expect(localLedgerMocks.saveLocalLedger).toHaveBeenCalledWith(expect.anything(),expect.anything(),2,"America/Los_Angeles");expect(dbMocks.createEndOfDayReport).not.toHaveBeenCalled();expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();});
 it("rejects an invalid credential without touching storage",async()=>{await expect(appRouter.createCaller(createContext(null)).frigate.submitLocalCupLedger({apiKey:"invalid-native-fixture",...envelope()})).rejects.toMatchObject({code:"UNAUTHORIZED"});expect(localLedgerMocks.saveLocalLedger).not.toHaveBeenCalled();});
 it("rejects a false checksum before any storage write",async()=>{await expect(appRouter.createCaller(createContext(null)).frigate.submitLocalCupLedger({apiKey:"test-frigate-key",...envelope(),documentSha256:"f".repeat(64)})).rejects.toMatchObject({code:"BAD_REQUEST"});expect(localLedgerMocks.saveLocalLedger).not.toHaveBeenCalled();});
 it.each([null,"user"] as const)("blocks a dashboard read for %s",async role=>{await expect(appRouter.createCaller(createContext(role)).dashboard.localCupLedger({businessDate,deviceId})).rejects.toMatchObject({code:"FORBIDDEN"});expect(localLedgerMocks.readLocalLedger).not.toHaveBeenCalled();});
 it("scopes dashboard reads to the signed-in store",async()=>{dbMocks.getActiveStoreById.mockResolvedValue(storeTwo);await appRouter.createCaller(createContext("admin",2)).dashboard.localCupLedger({businessDate,deviceId});expect(localLedgerMocks.readLocalLedger).toHaveBeenCalledWith(expect.anything(),2,deviceId,businessDate,"America/Los_Angeles");});
 it("reads latest inbox with authenticated store and keeps legacy fenced storage untouched",async()=>{
   dbMocks.getActiveStoreById.mockResolvedValue(storeTwo);
   inboxLatestMocks.readLatestConfirmedObservationInbox.mockResolvedValueOnce({sequence:3,businessDate,deviceId,records:[{id:"fixture-observation",size:"unknown"}],sizeBreakdown:{unknown:1}} as never);
   const result=await appRouter.createCaller(createContext("admin",2)).dashboard.localCupLedger({businessDate,deviceId});
   expect(result).toMatchObject({storeId:2,sequence:3,source:"native_evidence_inbox",sourceAuthority:"ingestion_only",inboxAvailability:"received"});
   expect(inboxLatestMocks.readLatestConfirmedObservationInbox).toHaveBeenCalledWith(expect.anything(),expect.anything(),{storeId:2,deviceId,businessDate},"America/Los_Angeles");
   expect(localLedgerMocks.readLocalLedger).not.toHaveBeenCalled();expect(inboxLatestMocks.registerConfirmedObservationInboxLatest).not.toHaveBeenCalled();
 });
 it("rejects a caller-selected tenant for the inbox dashboard read",async()=>{
   await expect(appRouter.createCaller(createContext("admin",1)).dashboard.localCupLedger({businessDate,deviceId,storeId:2} as never)).rejects.toMatchObject({code:"BAD_REQUEST"});
   expect(inboxLatestMocks.readLatestConfirmedObservationInbox).not.toHaveBeenCalled();
 });
 it("registers the latest index only after a confirmed inbox ingestion with credential scope",async()=>{
  const module=await import("./nativeObservationInbox");const input=envelope();
  const confirmed={success:true,receipt:{storeId:2,deviceId,businessDate,sequence:input.sequence,documentSha256:input.documentSha256}};
  const ingestion=vi.spyOn(module,"ingestNativeObservationInbox").mockResolvedValueOnce(confirmed as never);
  dbMocks.resolveActiveStoreCredential.mockResolvedValueOnce({store:storeTwo});
  try {
   await expect(appRouter.createCaller(createContext(null)).frigate.ingestLocalCupObservationBatch({apiKey:"test-managed-native",...input})).resolves.toEqual(confirmed);
   expect(ingestion).toHaveBeenCalledWith(expect.anything(),input,storeTwo);
   expect(inboxLatestMocks.registerConfirmedObservationInboxLatest).toHaveBeenCalledWith(expect.anything(),expect.anything(),{storeId:2,deviceId,businessDate,sequence:input.sequence,documentSha256:input.documentSha256},"America/Los_Angeles");
   expect(localLedgerMocks.saveLocalLedger).not.toHaveBeenCalled();expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
  } finally {ingestion.mockRestore();}
 });
 it("reports an index registration failure without repeating or claiming unconfirmed ingestion",async()=>{
  const module=await import("./nativeObservationInbox");const input=envelope();
  const ingestion=vi.spyOn(module,"ingestNativeObservationInbox").mockResolvedValueOnce({success:true,receipt:{storeId:1,deviceId,businessDate,sequence:input.sequence,documentSha256:input.documentSha256}} as never);
  inboxLatestMocks.registerConfirmedObservationInboxLatest.mockRejectedValueOnce(new module.NativeObservationInboxError("INTERNAL_SERVER_ERROR","fixture_index_not_confirmed"));
  try {
   await expect(appRouter.createCaller(createContext(null)).frigate.ingestLocalCupObservationBatch({apiKey:"test-frigate-key",...input})).rejects.toMatchObject({code:"INTERNAL_SERVER_ERROR",message:"fixture_index_not_confirmed"});
   expect(ingestion).toHaveBeenCalledOnce();expect(inboxLatestMocks.registerConfirmedObservationInboxLatest).toHaveBeenCalledOnce();
   expect(localLedgerMocks.saveLocalLedger).not.toHaveBeenCalled();expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
  } finally {ingestion.mockRestore();}
 });
 it("a storage failure cannot produce a positive receipt",async()=>{localLedgerMocks.saveLocalLedger.mockRejectedValueOnce(Error("unavailable"));await expect(appRouter.createCaller(createContext(null)).frigate.submitLocalCupLedger({apiKey:"test-frigate-key",...envelope()})).rejects.toMatchObject({code:"INTERNAL_SERVER_ERROR"});});
 });

describe("directional handoff contract authorization",()=>{
 const deviceId="00000000-0000-4000-8000-000000000001",businessDate="2026-01-20";
 const envelope=()=>{const documentJson=JSON.stringify({fixture:true});return {sequence:1,documentJson,documentSha256:createHash("sha256").update(documentJson).digest("hex")};};
 beforeEach(()=>{vi.clearAllMocks();dbMocks.resolveActiveStoreCredential.mockResolvedValue(null);dbMocks.getActiveStoreById.mockResolvedValue(storeOne);directionalMocks.saveDirectionalHandoffs.mockResolvedValue({success:true,disposition:"create",receipt:{persisted:true,estimatedHandoffs:null}});directionalMocks.readDirectionalHandoffReceipt.mockResolvedValue(null);directionalMocks.readDirectionalHandoffs.mockResolvedValue(null);});
 it("publishes the exact capability contract without browser or AI",async()=>{const result=await appRouter.createCaller(createContext(null)).frigate.directionalHandoffCapabilities();expect(result).toEqual({protocol:"ojala_directional_handoffs_v1",receiptProtocol:"ojala_directional_handoffs_receipt_v1",credentialScoped:true,browserRequired:false,externalAiRequired:false,requiresPersistedLocalObservation:true,persistedReadbackRequired:true,createsSales:false,createsReviewedPhysicalCounts:false});});
 it("derives the submit store from the authorized credential and passes no client totals",async()=>{dbMocks.resolveActiveStoreCredential.mockResolvedValue({store:storeTwo});await appRouter.createCaller(createContext(null)).frigate.submitDirectionalHandoffs({apiKey:"test-managed-native",...envelope()});expect(directionalMocks.saveDirectionalHandoffs).toHaveBeenCalledWith(expect.anything(),expect.objectContaining(envelope()),2,"America/Los_Angeles");expect(directionalMocks.saveDirectionalHandoffs.mock.calls[0]?.[1]).not.toHaveProperty("estimatedHandoffs");expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();expect(dbMocks.createEndOfDayReport).not.toHaveBeenCalled();});
 it("rejects invalid credentials before directional storage",async()=>{await expect(appRouter.createCaller(createContext(null)).frigate.submitDirectionalHandoffs({apiKey:"invalid-native-fixture",...envelope()})).rejects.toMatchObject({code:"UNAUTHORIZED"});expect(directionalMocks.saveDirectionalHandoffs).not.toHaveBeenCalled();});
 it.each([null,"user"] as const)("blocks dashboard directional reads for %s",async role=>{await expect(appRouter.createCaller(createContext(role)).dashboard.directionalHandoffs({businessDate,deviceId})).rejects.toMatchObject({code:"FORBIDDEN"});expect(directionalMocks.readDirectionalHandoffs).not.toHaveBeenCalled();});
 it("binds the admin directional query to the authenticated store and requested date",async()=>{dbMocks.getActiveStoreById.mockResolvedValue(storeTwo);await appRouter.createCaller(createContext("admin",2)).dashboard.directionalHandoffs({businessDate,deviceId});expect(directionalMocks.readDirectionalHandoffs).toHaveBeenCalledWith(expect.anything(),2,deviceId,businessDate,"America/Los_Angeles");});
 it("returns receipt-only null without creating a document",async()=>{const result=await appRouter.createCaller(createContext(null)).frigate.directionalHandoffReceipt({apiKey:"test-frigate-key",deviceId,businessDate});expect(result).toEqual({receipt:null});expect(directionalMocks.saveDirectionalHandoffs).not.toHaveBeenCalled();});
});

describe("counter pickup contract authorization",()=>{
 const deviceId="00000000-0000-4000-8000-000000000001",businessDate="2026-01-20";
 const envelope=()=>{const documentJson=JSON.stringify({fixture:true});return {sequence:1,documentJson,documentSha256:createHash("sha256").update(documentJson).digest("hex")};};
 beforeEach(()=>{vi.clearAllMocks();dbMocks.resolveActiveStoreCredential.mockResolvedValue(null);dbMocks.getActiveStoreById.mockResolvedValue(storeOne);counterPickupMocks.saveCounterPickups.mockResolvedValue({success:true,disposition:"create",receipt:{persisted:true,partial:true,countsAreSales:false}});counterPickupMocks.readCounterPickupReceipt.mockResolvedValue(null);counterPickupMocks.readCounterPickups.mockResolvedValue(null);});
 it("publishes the exact local-only capability contract",async()=>{const result=await appRouter.createCaller(createContext(null)).frigate.counterPickupCapabilities();expect(result).toEqual({protocol:"ojala_counter_pickups_v1",receiptProtocol:"ojala_counter_pickups_receipt_v1",credentialScoped:true,browserRequired:false,externalAiRequired:false,requiresPersistedLocalObservation:true,requiresPersistedNativePhoto:true,persistedReadbackRequired:true,createsSales:false,createsReviewedPhysicalCounts:false});});
 it("derives store solely from the credential and sends no client total",async()=>{dbMocks.resolveActiveStoreCredential.mockResolvedValue({store:storeTwo});await appRouter.createCaller(createContext(null)).frigate.submitCounterPickups({apiKey:"test-managed-native",...envelope()});expect(counterPickupMocks.saveCounterPickups).toHaveBeenCalledWith(expect.anything(),expect.objectContaining(envelope()),2,"America/Los_Angeles",expect.any(Function));expect(counterPickupMocks.saveCounterPickups.mock.calls[0]?.[1]).not.toHaveProperty("estimatedPickups");expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();expect(dbMocks.createEndOfDayReport).not.toHaveBeenCalled();expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();});
 it("rejects an invalid credential before reading photos or counter storage",async()=>{await expect(appRouter.createCaller(createContext(null)).frigate.submitCounterPickups({apiKey:"invalid-native-fixture",...envelope()})).rejects.toMatchObject({code:"UNAUTHORIZED"});expect(counterPickupMocks.saveCounterPickups).not.toHaveBeenCalled();expect(dbMocks.getHandoffVisualEventByCapture).not.toHaveBeenCalled();});
 it.each([null,"user"] as const)("blocks counter-pickup dashboard reads for %s",async role=>{await expect(appRouter.createCaller(createContext(role)).dashboard.counterPickups({businessDate,deviceId})).rejects.toMatchObject({code:"FORBIDDEN"});expect(counterPickupMocks.readCounterPickups).not.toHaveBeenCalled();});
 it("binds the admin query to the session store and requested date",async()=>{dbMocks.getActiveStoreById.mockResolvedValue(storeTwo);await appRouter.createCaller(createContext("admin",2)).dashboard.counterPickups({businessDate,deviceId});expect(counterPickupMocks.readCounterPickups).toHaveBeenCalledWith(expect.anything(),2,deviceId,businessDate,"America/Los_Angeles",expect.any(Function));});
 it("returns an explicit unavailable state when private counter-pickup storage cannot be read",async()=>{counterPickupMocks.readCounterPickups.mockRejectedValueOnce(Error("storage unavailable"));const result=await appRouter.createCaller(createContext("admin")).dashboard.counterPickups({businessDate,deviceId});expect(result).toEqual({availability:"unavailable",registry:null});expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();expect(dbMocks.createEndOfDayReport).not.toHaveBeenCalled();});
 it("reads a null receipt without creating a document or a photo",async()=>{const result=await appRouter.createCaller(createContext(null)).frigate.counterPickupReceipt({apiKey:"test-frigate-key",deviceId,businessDate});expect(result).toEqual({receipt:null});expect(counterPickupMocks.saveCounterPickups).not.toHaveBeenCalled();expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();});
});

describe("manual camera comparison read model",()=>{
 const deviceId="00000000-0000-4000-8000-000000000001",businessDate="2026-10-23";
 const daily=()=>({businessDate,reportCount:1,cups:{"4oz":12,"8oz":4,Pint:3,Liter:0},cupsHere:{"4oz":5,"8oz":1,Pint:0,Liter:0},cupsToGo:{"4oz":7,"8oz":3,Pint:3,Liter:0},frigateCounts:{businessDate,cameraName:"handoff",cupsDetected:19,sourceDetail:"{}"}});
 beforeEach(()=>{vi.clearAllMocks();dbMocks.getActiveStoreById.mockResolvedValue(storeOne);dbMocks.getDailyOperationsSnapshot.mockResolvedValue(daily());localLedgerMocks.readLocalLedger.mockResolvedValue({businessDate,scope:"detector_tracks_not_certified_unique_deliveries",detectedTracks:57,locallyVerifiedTargets:21,withoutSameFrameEvidence:0,ownerExcludedTargets:0,potentialRepeatedTracks:2,sizeBreakdown:{chico:2,mediano:5,pint:0,litro:0,unknown:14}});});
 it.each([null,"user"] as const)("blocks comparison reads for %s",async role=>{await expect(appRouter.createCaller(createContext(role)).dashboard.manualCameraComparison({businessDate,deviceId})).rejects.toMatchObject({code:"FORBIDDEN"});expect(dbMocks.getDailyOperationsSnapshot).not.toHaveBeenCalled();expect(localLedgerMocks.readLocalLedger).not.toHaveBeenCalled();});
 it("uses only the session store and the requested date across both existing read sources",async()=>{dbMocks.getActiveStoreById.mockResolvedValue(storeTwo);const result=await appRouter.createCaller(createContext("admin",2)).dashboard.manualCameraComparison({businessDate,deviceId});expect(dbMocks.getDailyOperationsSnapshot).toHaveBeenCalledWith(businessDate,2);expect(localLedgerMocks.readLocalLedger).toHaveBeenCalledWith(expect.anything(),2,deviceId,businessDate,"America/Los_Angeles");expect(result).toMatchObject({selectedDate:businessDate,manual:{businessDate,reportCount:1,cups:{"4oz":12}},nativeLedgerState:"received",reviewedPhysicalCount:{businessDate,cupsDetected:19}});});
 it("keeps an unavailable native ledger explicit without turning it into zero or mutating a source",async()=>{localLedgerMocks.readLocalLedger.mockRejectedValueOnce(Error("storage unavailable"));const result=await appRouter.createCaller(createContext("admin")).dashboard.manualCameraComparison({businessDate,deviceId});expect(result).toMatchObject({nativeLedger:null,nativeLedgerState:"unavailable",manual:{reportCount:1}});expect(dbMocks.createEndOfDayReport).not.toHaveBeenCalled();expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();});
});

describe("native local photo API without browser or cloud analysis",()=>{
 function sample(){
  const {capture,proof}=normalizationFixture();const deviceId="00000000-0000-4000-8000-000000000001";
  const observationId=createHash("sha256").update(deviceId+"/handoff/"+capture.cup_event_id).digest("hex");
  const sourceZoneHash=createHash("sha256").update(proof.sourceZoneCanonicalJson).digest("hex");
  const observation={deviceId,observationId,businessDate:"2026-07-18",cameraName:"handoff",sourceEventId:capture.cup_event_id,startedAt:"2026-07-18T22:03:00.000Z",endedAt:null,detectorModelSha256:"a".repeat(64),detectorScore:.8,targetBox:[.1,.2,.2,.2],sourceFalsePositive:false,verification:"same_frame_local_cv",sourceDetectorModelHash:null,sourceDetectorType:"local",sameFrameEvidence:{imageSha256:capture.image_sha256,capturedAt:capture.captured_at_utc,originalSidecarSha256:proof.sourceMetadataSha256,sourceMetadataSha256:proof.sourceMetadataSha256,sourceZoneSha256:sourceZoneHash,targetBox:[.1,.2,.2,.2],cupScore:.8,personDetections:1,gateVersion:"fixture-local",inferenceLocation:"local_beelink",generativeAiUsed:false}};
  const captureMetadata={...capture,normalization_audit:{...proof,sourceZoneConfigSha256:sourceZoneHash,normalizedZoneConfigSha256:capture.zone_config_sha256}};
  const row={id:610,storeId:1,businessDate:"2026-07-18",cameraName:"handoff",cupEventId:capture.cup_event_id,imageSha256:capture.image_sha256,captureMetadataJson:JSON.stringify(captureMetadata),imageKey:"private.jpg",capturedAt:new Date(capture.captured_at_utc),receivedAt:new Date("2026-07-18T22:04:00Z"),evidenceOrigin:"verified_snapshot",analysisStatus:"pending_review",analysisAttempts:0,sourceDetail:`native_local_cv_only_v1:${observationId}`,zoneId:visualZone.id,zoneGeometryVersion:1,zoneGeometryJson:visualZone.polygonJson};
  return {input:{apiKey:"test-frigate-key",deviceId,businessDate:"2026-07-18",observationId,imageDataUrl:visualImageDataUrl,capture,normalizationProof:proof},observation,row};
 }
 beforeEach(()=>{
  vi.clearAllMocks();dbMocks.getActiveStoreById.mockResolvedValue(storeOne);dbMocks.resolveActiveStoreCredential.mockResolvedValue(null);
  const f=sample();localLedgerMocks.readLocalEvidenceObservation.mockResolvedValue(f.observation);
  dbMocks.getActiveHandoffCameraZone.mockResolvedValue(visualZone);dbMocks.reserveHandoffVisualEvent.mockResolvedValue({event:{...f.row,imageKey:null},created:true});
  dbMocks.attachHandoffVisualImage.mockResolvedValue(f.row);dbMocks.getHandoffVisualEventById.mockResolvedValue(f.row);dbMocks.getHandoffVisualEventByCapture.mockResolvedValue(f.row);dbMocks.finalizeLocalCupEvidence.mockImplementation(async ({proof}: {proof: unknown})=>({...f.row,analysisStatus:"approved_by_ai",analysisModel:"ojala_local_cv_proof_v1",analysisEvidenceJson:JSON.stringify(proof),analysisAttempts:1}));storageMocks.storagePut.mockResolvedValue({key:"private.jpg",url:"private"});
 });
 it.each(["submit", "finalize", "receipt"] as const)("maps an existing hold to controlled 409 before %s can write or finalize", async mode => {
  const f = sample();
  localLedgerMocks.readLocalEvidenceObservation.mockRejectedValueOnce(new Error("native_rebind_ledger_fenced"));
  const caller = appRouter.createCaller(createContext(null));
  const identity = { apiKey: f.input.apiKey, deviceId: f.input.deviceId, businessDate: f.input.businessDate, observationId: f.input.observationId };
  const request = mode === "submit" ? caller.frigate.submitLocalCupEvidence(f.input)
   : mode === "finalize" ? caller.frigate.finalizeLocalCupEvidence(identity) : caller.frigate.localCupEvidenceReceipt(identity);
  await expect(request).rejects.toMatchObject({ code: "CONFLICT", message: expect.stringContaining("native_rebind_ledger_fenced") });
  expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
  expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();
  expect(dbMocks.getHandoffVisualEventByCapture).not.toHaveBeenCalled();
  expect(storageMocks.storagePut).not.toHaveBeenCalled();
 });
 it("publishes explicit capability without credentials",async()=>expect(await appRouter.createCaller(createContext(null)).frigate.localEvidenceCapabilities()).toMatchObject({externalAiRequired:false,browserRequired:false,scopedByCredential:true,credentialScoped:true,requiresPersistedLocalObservation:true,automaticValidationProtocol:"ojala_local_automatic_validation_v1",objectFenceProtocol:"ojala_local_ledger_object_fence_v1",finalizationObjectFenceRequired:true,analysisModel:"ojala_local_cv_proof_v1",finalizeEndpoint:"frigate.finalizeLocalCupEvidence",finalizeRequired:true,humanApprovalRequired:false,persistedReadbackRequired:true,createsPhysicalCounts:false}));
 it.each(["submit", "finalize"] as const)("reports uncertain %s fence with its controlled token and no second SQL", async mode=>{
  const {NativeLedgerFenceHoldError}=await import("./localCupLedgerObjectFence");
  const f=sample(),token="00000000-0000-4000-8000-000000000123";
  dbMocks.finalizeLocalCupEvidence.mockRejectedValueOnce(new NativeLedgerFenceHoldError("native_rebind_sql_outcome_unconfirmed_fenced",token));
  const caller=appRouter.createCaller(createContext(null));
  const operation=mode==="submit"?caller.frigate.submitLocalCupEvidence(f.input):caller.frigate.finalizeLocalCupEvidence({apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId});
  await expect(operation).rejects.toMatchObject({code:"CONFLICT",message:expect.stringContaining(token)});
  expect(dbMocks.finalizeLocalCupEvidence).toHaveBeenCalledTimes(1);
  expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
 });
 it.each(["submit", "finalize"] as const)("reports confirmed %s SQL with a retained object fence without calling SQL twice", async mode=>{
  const f=sample();const token="00000000-0000-4000-8000-000000000123";
  dbMocks.finalizeLocalCupEvidence.mockImplementation(async ({proof}: {proof: unknown})=>({...f.row,
   analysisStatus:"approved_by_ai",analysisModel:"ojala_local_cv_proof_v1",analysisEvidenceJson:JSON.stringify(proof),analysisAttempts:1,
   nativeObjectFence:{state:"committed_but_fenced",fenceToken:token,blockerCode:"native_rebind_fence_release_deferred",releaseOutcome:"unconfirmed"},nativeSqlOutcome:"committed_readback_confirmed"}));
  const caller=appRouter.createCaller(createContext(null));
  const result=mode==="submit"?await caller.frigate.submitLocalCupEvidence(f.input):await caller.frigate.finalizeLocalCupEvidence({apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId});
  expect(result).toMatchObject({success:true,sqlOutcome:"committed_readback_confirmed",retryable:false,
   objectFence:{state:"committed_but_fenced",fenceToken:token},receipt:{persisted:true,automaticValidation:{status:"verified"}}});
  expect(dbMocks.finalizeLocalCupEvidence).toHaveBeenCalledTimes(1);
  expect(dbMocks.finalizeLocalCupEvidence).toHaveBeenCalledWith(expect.objectContaining({timeZone:storeOne.timezone}));
  expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
 });
 it("stores and confirms original photo without calling cloud vision",async()=>{const f=sample();const r=await appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(f.input);expect(r.receipt).toMatchObject({persisted:true,storeId:1,externalAiInvoked:false,physicalDeliveryCountCreated:false,automaticValidation:{protocol:"ojala_local_automatic_validation_v1",status:"verified",requiredHumanAction:false,observationId:f.observation.observationId,imageSha256:f.observation.sameFrameEvidence.imageSha256,externalAiInvoked:false,method:"persisted_local_cv_proof",analysisModel:"ojala_local_cv_proof_v1"}});expect(dbMocks.finalizeLocalCupEvidence).toHaveBeenCalledWith(expect.objectContaining({sourceDetail:`native_local_cv_only_v1:${f.observation.observationId}`,imageSha256:f.observation.sameFrameEvidence.imageSha256,proof:expect.objectContaining({protocol:"ojala_local_automatic_validation_v1",analysisStatus:"approved_by_ai",generativeAiUsed:false})}));expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();expect(dbMocks.reserveHandoffVisualEvent).toHaveBeenCalledWith(expect.objectContaining({sourceDetail:`native_local_cv_only_v1:${f.observation.observationId}`}));});
 it("acknowledges the stored photo while exposing a blocked zone instead of retrying upload",async()=>{
  const f=sample();const wrongZone={...visualZone,polygonJson:JSON.stringify([{x:.2,y:.2},{x:.8,y:.2},{x:.8,y:.9}])};
  const row={...f.row,zoneGeometryJson:wrongZone.polygonJson};
  dbMocks.getActiveHandoffCameraZone.mockResolvedValueOnce(wrongZone);
  dbMocks.reserveHandoffVisualEvent.mockResolvedValueOnce({event:{...row,imageKey:null},created:true});
  dbMocks.attachHandoffVisualImage.mockResolvedValueOnce(row);
  dbMocks.getHandoffVisualEventById.mockResolvedValueOnce(row);
  dbMocks.queueHandoffVisualForZoneMismatch.mockResolvedValueOnce(row);
  const r=await appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(f.input);
  expect(r).toMatchObject({success:true,validationBlocked:true,disposition:"zone_metadata_mismatch",retryable:false,
   receipt:{persisted:true,eventId:row.id,imageSha256:row.imageSha256,automaticValidation:null,
    validationBlocker:{protocol:"ojala_local_validation_blocker_v1",status:"blocked",reason:"zone_metadata_mismatch",retryable:false}}});
  expect(storageMocks.storagePut).toHaveBeenCalledTimes(1);
  expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
  expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
  expect(dbMocks.upsertFrigateCupCount).not.toHaveBeenCalled();
 });
 it("a replay of an already stored mismatched native photo does not upload it again",async()=>{
  const f=sample();const row={...f.row,zoneGeometryJson:JSON.stringify([{x:.2,y:.2},{x:.8,y:.2},{x:.8,y:.9}])};
  dbMocks.reserveHandoffVisualEvent.mockResolvedValueOnce({event:row,created:false});
  dbMocks.getHandoffVisualEventById.mockResolvedValueOnce(row);
  dbMocks.queueHandoffVisualForZoneMismatch.mockResolvedValueOnce(row);
  const r=await appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(f.input);
  expect(r.receipt).toMatchObject({persisted:true,eventId:row.id,automaticValidation:null,validationBlocker:{reason:"zone_metadata_mismatch"}});
  expect(storageMocks.storagePut).not.toHaveBeenCalled();
  expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
 });
 it("missing zone configuration preserves a valid storage acknowledgement",async()=>{
  const f=sample();const row={...f.row,zoneId:null,zoneGeometryVersion:null,zoneGeometryJson:null};
  dbMocks.getActiveHandoffCameraZone.mockResolvedValueOnce(null);
  dbMocks.reserveHandoffVisualEvent.mockResolvedValueOnce({event:{...row,imageKey:null},created:true});
  dbMocks.attachHandoffVisualImage.mockResolvedValueOnce(row);
  dbMocks.getHandoffVisualEventById.mockResolvedValueOnce(row);
  dbMocks.queueHandoffVisualForZoneConfiguration.mockResolvedValueOnce(row);
  const r=await appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(f.input);
  expect(r).toMatchObject({success:true,validationBlocked:true,retryable:false,
   receipt:{persisted:true,automaticValidation:null,validationBlocker:{reason:"awaiting_zone_configuration"}}});
  expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
 });
 it("finalize reports a deterministic zone blocker without approving or uploading",async()=>{
  const f=sample();const row={...f.row,zoneGeometryJson:JSON.stringify([{x:.2,y:.2},{x:.8,y:.2},{x:.8,y:.9}])};
  dbMocks.getHandoffVisualEventByCapture.mockResolvedValueOnce(row);
  const r=await appRouter.createCaller(createContext(null)).frigate.finalizeLocalCupEvidence({
   apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId});
  expect(r).toMatchObject({success:false,validationBlocked:true,disposition:"zone_metadata_mismatch",retryable:false,
   receipt:{persisted:true,eventId:row.id,automaticValidation:null}});
  expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
  expect(storageMocks.storagePut).not.toHaveBeenCalled();
 });
 it("a read-only receipt explains blocked geometry without mutating evidence",async()=>{
  const f=sample();const row={...f.row,zoneGeometryJson:JSON.stringify([{x:.2,y:.2},{x:.8,y:.2},{x:.8,y:.9}])};
  dbMocks.getHandoffVisualEventByCapture.mockResolvedValueOnce(row);
  const r=await appRouter.createCaller(createContext(null)).frigate.localCupEvidenceReceipt({
   apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId});
  expect(r.receipt).toMatchObject({persisted:true,validationBlocker:{reason:"zone_metadata_mismatch",retryable:false}});
  expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
  expect(dbMocks.queueHandoffVisualForZoneMismatch).not.toHaveBeenCalled();
  expect(storageMocks.storagePut).not.toHaveBeenCalled();
 });
 it("a manager decision stays terminal even when its old geometry differs",async()=>{
  const f=sample();const reviewedAt=new Date("2026-07-19T02:00:00Z");
  dbMocks.getHandoffVisualEventByCapture.mockResolvedValueOnce({...f.row,zoneGeometryJson:"[]",
   analysisStatus:"discarded_by_manager",reviewedAt,reviewedByUserId:99});
  const r=await appRouter.createCaller(createContext(null)).frigate.finalizeLocalCupEvidence({
   apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId});
  expect(r).toMatchObject({success:true,receipt:{analysisStatus:"discarded_by_manager",validationBlocker:null,
   reviewedByUserId:99,automaticValidation:null}});
  expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
 });
 it("finalizes an already uploaded native row from metadata only",async()=>{const f=sample();const r=await appRouter.createCaller(createContext(null)).frigate.finalizeLocalCupEvidence({apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId});expect(r.success).toBe(true);expect(r.receipt.automaticValidation).toMatchObject({status:"verified",requiredHumanAction:false});expect(storageMocks.storagePut).not.toHaveBeenCalled();expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();});
 it("preserves an existing manager decision and does not finalize it",async()=>{const f=sample();const reviewedAt=new Date("2026-07-19T02:00:00.000Z");dbMocks.getHandoffVisualEventByCapture.mockResolvedValueOnce({...f.row,analysisStatus:"approved_by_manager",reviewedAt,reviewedByUserId:99,reviewNotes:"Manager decision preserved"});const r=await appRouter.createCaller(createContext(null)).frigate.finalizeLocalCupEvidence({apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId});expect(r.receipt).toMatchObject({analysisStatus:"approved_by_manager",unreviewed:false,reviewedAt:reviewedAt.toISOString(),reviewedByUserId:99,automaticValidation:null});expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();});
 it("rejects a forged proof or foreign native source before finalization",async()=>{const f=sample();await expect(appRouter.createCaller(createContext(null)).frigate.finalizeLocalCupEvidence({...f.input,analysisModel:"ojala_local_cv_proof_v1"} as any)).rejects.toMatchObject({code:"BAD_REQUEST"});dbMocks.getHandoffVisualEventByCapture.mockResolvedValueOnce({...f.row,sourceDetail:"native_local_cv_only_v1:other-observation"});await expect(appRouter.createCaller(createContext(null)).frigate.finalizeLocalCupEvidence({apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId})).rejects.toMatchObject({code:"CONFLICT"});expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();});
 it.each(["verified_snapshot","official_administrative_snapshot:original"])("blocks colliding existing source %s before image writes",async(sourceDetail)=>{const f=sample();dbMocks.reserveHandoffVisualEvent.mockResolvedValue({event:{...f.row,sourceDetail},created:false});await expect(appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(f.input)).rejects.toMatchObject({code:"CONFLICT"});expect(storageMocks.storagePut).not.toHaveBeenCalled();expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();});
 it("returns no native receipt for a previously analyzed foreign record",async()=>{const f=sample();dbMocks.getHandoffVisualEventByCapture.mockResolvedValue({...f.row,sourceDetail:"verified_snapshot",analysisStatus:"approved_by_ai",analysisAttempts:1});await expect(appRouter.createCaller(createContext(null)).frigate.localCupEvidenceReceipt({apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId})).rejects.toMatchObject({code:"CONFLICT"});expect(storageMocks.storagePut).not.toHaveBeenCalled();});
 it("does not reserve an image for the wrong tenant business date",async()=>{dbMocks.getActiveStoreById.mockResolvedValue({...storeOne,timezone:"Asia/Tokyo"});await expect(appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(sample().input)).rejects.toMatchObject({code:"BAD_REQUEST"});expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();});
 it("invalid key cannot touch evidence storage",async()=>{await expect(appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence({...sample().input,apiKey:"invalid-native-fixture"})).rejects.toMatchObject({code:"UNAUTHORIZED"});expect(localLedgerMocks.readLocalEvidenceObservation).not.toHaveBeenCalled();expect(storageMocks.storagePut).not.toHaveBeenCalled();});
 it("receipt reads are store scoped and create nothing",async()=>{const f=sample();const r=await appRouter.createCaller(createContext(null)).frigate.localCupEvidenceReceipt({apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId});expect(r.receipt?.eventId).toBe(610);expect(dbMocks.getHandoffVisualEventByCapture).toHaveBeenCalledWith({storeId:1,businessDate:f.input.businessDate,cameraName:"handoff",cupEventId:f.input.capture.cup_event_id});expect(storageMocks.storagePut).not.toHaveBeenCalled();});
 it("rejects an observation that was not persisted",async()=>{localLedgerMocks.readLocalEvidenceObservation.mockResolvedValue(null);await expect(appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(sample().input)).rejects.toMatchObject({code:"BAD_REQUEST"});expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();});
 it("rejects an owner excluded source without deleting it",async()=>{localLedgerMocks.readLocalEvidenceObservation.mockResolvedValue({...sample().observation,ownerSizeReview:{label:"not_cup"}});await expect(appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(sample().input)).rejects.toMatchObject({code:"BAD_REQUEST"});expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();});
 it("does not give a receipt on missing persisted image",async()=>{dbMocks.getHandoffVisualEventById.mockResolvedValue({...sample().row,imageKey:null});await expect(appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(sample().input)).rejects.toMatchObject({code:"INTERNAL_SERVER_ERROR"});});
 it("terminal manager review remains untouched on a replay",async()=>{const f=sample();dbMocks.reserveHandoffVisualEvent.mockResolvedValue({event:{...f.row,analysisStatus:"approved_by_manager"},created:false});dbMocks.getHandoffVisualEventById.mockResolvedValue({...f.row,analysisStatus:"approved_by_manager"});const r=await appRouter.createCaller(createContext(null)).frigate.submitLocalCupEvidence(f.input);expect(r.receipt?.analysisStatus).toBe("approved_by_manager");expect(storageMocks.storagePut).not.toHaveBeenCalled();expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();});
 it("missing capture receipt returns null instead of success",async()=>{dbMocks.getHandoffVisualEventByCapture.mockResolvedValue(null);const f=sample();expect(await appRouter.createCaller(createContext(null)).frigate.localCupEvidenceReceipt({apiKey:f.input.apiKey,deviceId:f.input.deviceId,businessDate:f.input.businessDate,observationId:f.input.observationId})).toEqual({receipt:null});});
 function inboxSample() {
  const f=sample();
  const observation={...f.observation,schema:"ojala_local_cup_observation_v1",enteredHandoffZone:true,
   size:"unknown",sizeBasis:"local_model_has_no_size_classes",physicalDeliveryConfirmed:false,salesCreated:false};
  return {...f,input:{...f.input,sourceObservationJson:JSON.stringify(observation)}};
 }
 it("advertises independent durable ingestion without claiming automatic validation",async()=>{
  expect(await appRouter.createCaller(createContext(null)).frigate.evidenceIngestionCapabilities()).toMatchObject({
   protocol:"ojala_native_evidence_ingestion_v1",authority:"ingestion_only",automaticValidation:false,
   validationRequiredForReceipt:false,preservesNativeLedgerFences:true,createsPhysicalCounts:false,
   observationBatchEndpoint:"frigate.ingestLocalCupObservationBatch",photoEndpoint:"frigate.ingestLocalCupEvidence"});
 });
 it("advertises independent ingestion to both installed client transports",async()=>{
  const caller=appRouter.createCaller(createContext(null));
  expect(await caller.frigate.localLedgerCapabilities()).toMatchObject({durableIngestionProtocol:"ojala_native_evidence_ingestion_v1"});
  expect(await caller.frigate.localEvidenceCapabilities()).toMatchObject({durableIngestionProtocol:"ojala_native_evidence_ingestion_v1"});
 });
 it("reconciles original A with held native ledger without touching it or processing A again",async()=>{
  const f=inboxSample();localLedgerMocks.readLocalEvidenceObservation.mockRejectedValue(Error("native_rebind_ledger_fenced"));
  const result=await appRouter.createCaller(createContext(null)).frigate.ingestLocalCupEvidence(f.input);
  expect(result).toMatchObject({success:true,disposition:"already_persisted",receipt:{eventId:610,authority:"ingestion_only",automaticValidation:null}});
  expect(localLedgerMocks.readLocalEvidenceObservation).not.toHaveBeenCalled();
  expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
  expect(storageMocks.storagePut).not.toHaveBeenCalled();expect(inboxImageMocks.storeNativeInboxImage).not.toHaveBeenCalled();
 });
 it("reads original A receipt with metadata only while native receipt is held",async()=>{
  const {imageDataUrl,...input}=inboxSample().input;
  localLedgerMocks.readLocalEvidenceObservation.mockRejectedValue(Error("native_rebind_ledger_fenced"));
  const result=await appRouter.createCaller(createContext(null)).frigate.localCupEvidenceInboxReceipt(input);
  expect(result.receipt).toMatchObject({eventId:610,persisted:true,authority:"ingestion_only"});
  expect(dbMocks.getHandoffVisualEventByCapture).toHaveBeenCalledWith(expect.objectContaining({storeId:1,cameraName:"handoff"}));
  expect(localLedgerMocks.readLocalEvidenceObservation).not.toHaveBeenCalled();expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
 });
 it("ingests a new photo independently of active zone and native ledger finalization",async()=>{
  const f=inboxSample();const {validateNativeInboxEnvelope}=await import("./nativeEvidenceInbox");
  const envelope=validateNativeInboxEnvelope(f.input,storeOne.timezone);
  const row={...f.row,sourceDetail:envelope.sourceDetail};
  dbMocks.getHandoffVisualEventByCapture.mockResolvedValueOnce(null);
  dbMocks.reserveHandoffVisualEvent.mockResolvedValueOnce({event:{...row,imageKey:null},created:true});
  dbMocks.attachHandoffVisualImage.mockResolvedValueOnce(row);dbMocks.getHandoffVisualEventById.mockResolvedValueOnce(row);
  inboxImageMocks.storeNativeInboxImage.mockResolvedValueOnce({key:row.imageKey});
  const result=await appRouter.createCaller(createContext(null)).frigate.ingestLocalCupEvidence(f.input);
  expect(result).toMatchObject({success:true,receipt:{eventId:610,analysisStatus:"pending_review",automaticValidation:null}});
  expect(inboxImageMocks.storeNativeInboxImage).toHaveBeenCalledOnce();
  expect(dbMocks.attachHandoffVisualImage).toHaveBeenCalledWith(expect.objectContaining({expectedIdentity:expect.objectContaining({sourceDetail:envelope.sourceDetail,imageSha256:f.row.imageSha256})}));
  expect(dbMocks.getActiveHandoffCameraZone).not.toHaveBeenCalled();expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
  expect(localLedgerMocks.readLocalEvidenceObservation).not.toHaveBeenCalled();expect(handoffVisualMocks.analyzeHandoffVisualImage).not.toHaveBeenCalled();
 });
 it("does not attach or issue an ACK when storage readback was not confirmed",async()=>{
  const f=inboxSample();const {validateNativeInboxEnvelope}=await import("./nativeEvidenceInbox");
  const envelope=validateNativeInboxEnvelope(f.input,storeOne.timezone);
  dbMocks.getHandoffVisualEventByCapture.mockResolvedValue(null);
  dbMocks.reserveHandoffVisualEvent.mockResolvedValueOnce({event:{...f.row,imageKey:null,sourceDetail:envelope.sourceDetail},created:true});
  inboxImageMocks.storeNativeInboxImage.mockRejectedValueOnce(Error("inbox_image_storage_persistence_unconfirmed"));
  await expect(appRouter.createCaller(createContext(null)).frigate.ingestLocalCupEvidence(f.input)).rejects.toMatchObject({code:"INTERNAL_SERVER_ERROR"});
  expect(dbMocks.attachHandoffVisualImage).not.toHaveBeenCalled();expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();
 });
 it("rejects unauthorized inbox writes and reads before data access",async()=>{
  const f=inboxSample(),caller=appRouter.createCaller(createContext(null));const {imageDataUrl,...identity}=f.input;
  await expect(caller.frigate.ingestLocalCupEvidence({...f.input,apiKey:"invalid-inbox-key"})).rejects.toMatchObject({code:"UNAUTHORIZED"});
  await expect(caller.frigate.localCupEvidenceInboxReceipt({...identity,apiKey:"invalid-inbox-key"})).rejects.toMatchObject({code:"UNAUTHORIZED"});
  expect(dbMocks.getHandoffVisualEventByCapture).not.toHaveBeenCalled();expect(dbMocks.reserveHandoffVisualEvent).not.toHaveBeenCalled();
 });

});


describe("visible snapshot route authorization",()=>{
 const deviceId="00000000-0000-4000-8000-000000000001",businessDate="2026-01-20";
 const jsonlText=JSON.stringify({observed_at:"2026-01-20T18:00:00-07:00",visible_cups:2,labels:["pint","sin etiqueta"]});
 beforeEach(()=>{vi.clearAllMocks();dbMocks.resolveActiveStoreCredential.mockResolvedValue(null);dbMocks.getActiveStoreById.mockResolvedValue(storeOne);});
 it("announces snapshots only, never sums or physical counts",async()=>{expect(await appRouter.createCaller(createContext(null)).frigate.visibleCupReadingsCapabilities()).toMatchObject({authority:"visible_snapshot_only",credentialScoped:true,createsPhysicalCounts:false,createsSales:false,sumsSnapshots:false});});
 it("rejects an invalid machine key before visible storage",async()=>{await expect(appRouter.createCaller(createContext(null)).frigate.ingestVisibleCupReadings({apiKey:"invalid-visible-fixture",deviceId,jsonlText})).rejects.toMatchObject({code:"UNAUTHORIZED"});expect(storageMocks.storagePut).not.toHaveBeenCalled();});
 it.each([null,"user"] as const)("blocks visible admin reads for %s",async(role)=>{await expect(appRouter.createCaller(createContext(role)).dashboard.visibleCupReadings({businessDate,deviceId})).rejects.toMatchObject({code:"FORBIDDEN"});});
 it("rejects a caller-selected tenant",async()=>{await expect(appRouter.createCaller(createContext("admin")).dashboard.visibleCupReadings({businessDate,deviceId,storeId:2} as never)).rejects.toMatchObject({code:"BAD_REQUEST"});});
 it("uses credential store for ingestion without touching a native ledger",async()=>{const module=await import("./visibleCupReadings");const spy=vi.spyOn(module,"ingestVisibleCupReadings").mockResolvedValueOnce({success:true} as never);dbMocks.resolveActiveStoreCredential.mockResolvedValueOnce({store:storeTwo});try{await appRouter.createCaller(createContext(null)).frigate.ingestVisibleCupReadings({apiKey:"test-managed-visible",deviceId,jsonlText});expect(spy).toHaveBeenCalledWith(expect.anything(),{deviceId,jsonlText},storeTwo);expect(localLedgerMocks.saveLocalLedger).not.toHaveBeenCalled();expect(dbMocks.finalizeLocalCupEvidence).not.toHaveBeenCalled();}finally{spy.mockRestore();}});
 it("uses session store/timezone for a read-only visible view",async()=>{const module=await import("./visibleCupReadings");const spy=vi.spyOn(module,"readVisibleCupReadings").mockResolvedValueOnce(null);dbMocks.getActiveStoreById.mockResolvedValueOnce(storeTwo);try{await expect(appRouter.createCaller(createContext("admin",2)).dashboard.visibleCupReadings({businessDate,deviceId})).resolves.toBeNull();expect(spy).toHaveBeenCalledWith(expect.anything(),{storeId:2,deviceId,businessDate},"America/Los_Angeles");expect(localLedgerMocks.saveLocalLedger).not.toHaveBeenCalled();}finally{spy.mockRestore();}});
});


describe("optional dashboard camera and glass read statuses", () => {
  const deviceId = "00000000-0000-4000-8000-000000000001";
  const businessDate = "2026-01-20";
  beforeEach(() => {
    vi.clearAllMocks();
    dbMocks.getActiveStoreById.mockResolvedValue(storeOne);
    glassStoreMocks.read.mockResolvedValue(null);
    inboxLatestMocks.readLatestConfirmedObservationInbox.mockResolvedValue(null);
    localLedgerMocks.readLocalLedger.mockResolvedValue(null);
  });
  it.each([null, "user"] as const)("blocks both optional readers for %s before touching storage", async role => {
    const caller = appRouter.createCaller(createContext(role));
    await expect(caller.dashboard.glassObservations({businessDate, deviceId})).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(caller.dashboard.localCupLedger({businessDate, deviceId})).rejects.toMatchObject({code: "FORBIDDEN"});
    expect(glassStoreMocks.read).not.toHaveBeenCalled();
    expect(inboxLatestMocks.readLatestConfirmedObservationInbox).not.toHaveBeenCalled();
    expect(localLedgerMocks.readLocalLedger).not.toHaveBeenCalled();
  });
  it("rejects caller-selected tenants for both optional readers", async () => {
    const caller = appRouter.createCaller(createContext("admin"));
    await expect(caller.dashboard.glassObservations({businessDate, deviceId, storeId: 2} as never)).rejects.toMatchObject({code: "BAD_REQUEST"});
    await expect(caller.dashboard.localCupLedger({businessDate, deviceId, storeId: 2} as never)).rejects.toMatchObject({code: "BAD_REQUEST"});
    expect(glassStoreMocks.read).not.toHaveBeenCalled();
    expect(inboxLatestMocks.readLatestConfirmedObservationInbox).not.toHaveBeenCalled();
  });
  it("keeps inactive-store rejection separate from optional storage status", async () => {
    dbMocks.getActiveStoreById.mockResolvedValue(null);
    const caller = appRouter.createCaller(createContext("admin"));
    await expect(caller.dashboard.glassObservations({businessDate, deviceId})).rejects.toMatchObject({code: "FORBIDDEN"});
    await expect(caller.dashboard.localCupLedger({businessDate, deviceId})).rejects.toMatchObject({code: "FORBIDDEN"});
    expect(glassStoreMocks.read).not.toHaveBeenCalled();
    expect(inboxLatestMocks.readLatestConfirmedObservationInbox).not.toHaveBeenCalled();
  });
  it("reads glass under the administrative store and date with explicit absence", async () => {
    dbMocks.getActiveStoreById.mockResolvedValue(storeTwo);
    const result = await appRouter.createCaller(createContext("admin", 2)).dashboard.glassObservations({businessDate, deviceId});
    expect(glassStoreMocks.read).toHaveBeenCalledWith(`glass-observations/v1/store-2/${deviceId}/${businessDate}.json`);
    expect(result).toEqual({businessDate, deviceId, availability: "absent", records: [], total: 0});
  });
  it("distinguishes an existing valid empty glass document from a missing object", async () => {
    glassStoreMocks.read.mockResolvedValue({etag: '"fixture-strong"', text: JSON.stringify({version: 1, storeId: 1, deviceId, businessDate, records: []})});
    await expect(appRouter.createCaller(createContext("admin")).dashboard.glassObservations({businessDate, deviceId})).resolves.toEqual({businessDate, deviceId, availability: "available", records: [], total: 0});
  });
  it("returns unreadable glass with null counters and only a safe object-403 diagnostic", async () => {
    glassStoreMocks.read.mockRejectedValueOnce(new Error("ledger_storage_read_failed_403"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await appRouter.createCaller(createContext("admin")).dashboard.glassObservations({businessDate, deviceId});
      expect(result).toEqual({businessDate, deviceId, availability: "unavailable", records: null, total: null, diagnostic: {stage: "object_get", blockerCode: "ledger_storage_read_failed", upstreamStatus: 403}});
      expect(warn).toHaveBeenCalledWith("[dashboard.glassObservations] unavailable", result.availability === "unavailable" ? result.diagnostic : undefined);
    } finally { warn.mockRestore(); }
  });
  it("does not expose signer response bodies, signed URLs or tokens in glass status or logs", async () => {
    glassStoreMocks.read.mockRejectedValueOnce(new Error("Storage signed URL failed (403): fixture-secret https://private.example/signed?token=fixture-secret"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await appRouter.createCaller(createContext("admin")).dashboard.glassObservations({businessDate, deviceId});
      expect(result).toMatchObject({availability: "unavailable", diagnostic: {stage: "presign_get", upstreamStatus: 403}});
      expect(JSON.stringify([result, warn.mock.calls])).not.toMatch(/fixture-secret|https:|token=/);
    } finally { warn.mockRestore(); }
  });
  it("returns absent camera only when inbox and legacy both confirm null", async () => {
    const result = await appRouter.createCaller(createContext("admin")).dashboard.localCupLedger({businessDate, deviceId});
    expect(result).toMatchObject({businessDate, deviceId, availability: "absent"});
    expect(result).not.toHaveProperty("detectedTracks");
    expect(result).not.toHaveProperty("sizeBreakdown");
  });
  it("returns camera unavailable rather than query-500 or fabricated zero when both reads are denied", async () => {
    inboxLatestMocks.readLatestConfirmedObservationInbox.mockRejectedValueOnce(new Error("ledger_storage_read_failed_403"));
    localLedgerMocks.readLocalLedger.mockRejectedValueOnce(new Error("ledger_storage_read_failed_403"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await appRouter.createCaller(createContext("admin")).dashboard.localCupLedger({businessDate, deviceId});
      expect(result).toMatchObject({availability: "unavailable", diagnostic: {inbox: {stage: "object_get", upstreamStatus: 403}, legacy: {stage: "object_get", upstreamStatus: 403}}});
      expect(result).not.toHaveProperty("detectedTracks");
      expect(result).not.toHaveProperty("sizeBreakdown");
      expect(localLedgerMocks.saveLocalLedger).not.toHaveBeenCalled();
      expect(inboxLatestMocks.registerConfirmedObservationInboxLatest).not.toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });
  it("keeps camera unavailable when denied inbox is followed by confirmed missing legacy", async () => {
    inboxLatestMocks.readLatestConfirmedObservationInbox.mockRejectedValueOnce(new Error("ledger_storage_read_failed_403"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(appRouter.createCaller(createContext("admin")).dashboard.localCupLedger({businessDate, deviceId})).resolves.toMatchObject({availability: "unavailable", diagnostic: {inbox: {upstreamStatus: 403}}});
    } finally { warn.mockRestore(); }
  });
});
