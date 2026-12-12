import { parseAutoCupSizes, automaticDescriptionView, summarizeCameraSizes } from "../shared/autoCupSizes";
import { describeCameraCups, encodeCupReviewNotes, parseCupReviewNotes, preserveDescriptionsWithNote, validateCupDescriptions, type CupDescription } from "../shared/cupDescriptions";
import { DEFERRED_SOURCE_PREFIX, MAX_DEFERRED_ANALYSIS_ATTEMPTS } from "./handoffDurableReceipt";
import { NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX } from "./nativeEvidenceInbox";
import { NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX, isNativeLocalEvidenceSource } from "./nativeLocalEvidence";
import { createNativeInboxTask } from "./nativeInboxAnalysis";
import { nativeInboxProcessingView } from "../shared/nativeInboxProcessing";
import { NATIVE_LOCAL_PROOF_MODEL, buildNativeAutomaticValidationProof, nativeAutomaticValidationView, parseNativeAutomaticValidationProof, type NativeAutomaticValidationProof } from "./nativeLocalEvidence";
import { and, count, desc, eq, gte, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { nativeRebindRowFingerprint, readNativeHistoricalZoneAudit } from "./nativeHistoricalZoneAudit";
import { PlatformLocalLedgerStore } from "./localCupLedgerStorage";
import { assertNativeLedgerFenceStillOwned, NativeLedgerFenceHoldError, runWithNativeLedgerObjectFence } from "./localCupLedgerObjectFence";
import { hashText, type LocalObservation } from "./localCupLedger";
import { createHash, randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/mysql2";
import {
  checklistQuestions,
  closingChecklists,
  endOfDayReports,
  frigateCameraZones,
  frigateHandoffVisualEvents,
  InsertChecklistQuestion,
  InsertClosingChecklist,
  InsertEndOfDayReport,
  InsertOpeningChecklist,
  InsertRecipe,
  InsertRecipeIngredient,
  InsertFrigateCupCount,
  InsertReadyMadeGelatoWeight,
  InsertStaffAttendance,
  InsertSubmissionHistoryEntry,
  InsertUser,
  inventoryItems,
  openingChecklists,
  gelatoVolumeReadings,
  readyMadeGelatoWeights,
  recipeIngredients,
  frigateCupCounts,
  recipes,
  staffAttendance,
  storeCredentials,
  stores,
  submissionHistoryEntries,
  users,
} from "../drizzle/schema";
import { getBusinessDateTimeTimestamp, getPacificBusinessDate, getPacificSundayWeekStart, getPacificWeekStart, isFuturePacificBusinessDate } from "./storeBusinessDate";
import { DEFAULT_INVENTORY_ITEMS, DEFAULT_RECIPE_ITEMS, READY_MADE_GELATO_FLAVORS } from "../shared/opsCatalog";
import { ENV } from "./_core/env";
import { storageGetSignedUrl } from "./storage";
import { compareFrigateEventOrder } from "./frigateEventOrder";
import type { HandoffVisualStatus, NormalizedHandoffVisualAnalysis } from "./handoffVisualAnalysis";
import {
  credentialFormatFor,
  hashFrigateApiKey,
  verifyStaffPassword,
  type StoreCredentialFormat,
  type StoreCredentialType,
} from "./storeCredentials";

let _db: ReturnType<typeof drizzle> | null = null;

function toNumber(value: unknown): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "string") {
    const normalized = value.trim().replace(/,/g, ".");
    const parsed = Number(normalized);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function normalizeDate(date?: string) {
  const normalized = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : getPacificBusinessDate();
  if (isFuturePacificBusinessDate(normalized)) {
    throw new Error("Future business dates are not allowed.");
  }
  return normalized;
}

function requireStoreId(storeId: number | null | undefined): number {
  if (typeof storeId !== "number" || !Number.isInteger(storeId) || storeId <= 0) {
    throw new Error("An explicit storeId is required");
  }
  return storeId;
}

const KG_TO_WEIGHT_OUNCES = 35.27396195;
const SMALL_PAN_EMPTY_KG = 0.286;
const LARGE_PAN_EMPTY_KG = 0.4;
const SMALL_PAN_FULL_GROSS_KG = 3.5;
const LARGE_PAN_FULL_GROSS_KG = 4.5;
const SMALL_PAN_MAX_GROSS_KG = 4;
const LARGE_PAN_MAX_GROSS_KG = 5;
const SMALL_PAN_FULL_WEIGHT_OUNCES = (SMALL_PAN_FULL_GROSS_KG - SMALL_PAN_EMPTY_KG) * KG_TO_WEIGHT_OUNCES;
const LARGE_PAN_FULL_WEIGHT_OUNCES = (LARGE_PAN_FULL_GROSS_KG - LARGE_PAN_EMPTY_KG) * KG_TO_WEIGHT_OUNCES;
const SMALL_PAN_FULL_VOLUME_OUNCES = 112;
const LARGE_PAN_FULL_VOLUME_OUNCES = 160;
const MINOR_GELATO_DISCREPANCY_VOLUME_OUNCES = 8;
const MINOR_SERVICE_ITEM_DISCREPANCY_COUNT = 2;
const AUTO_CLOCK_OUT_HOUR_PACIFIC = 22;
const AWAITING_CLOSING_FORM_LABEL = "Awaiting closing form";
const AWAITING_SAME_DAY_CLOSING_COUNT_LABEL = "Awaiting same-day closing inventory count";
const READY_MADE_GELATO_FLAVOR_POSITION = new Map(READY_MADE_GELATO_FLAVORS.map((flavor, index) => [normalizeKey(flavor), index]));

type ReadyMadeShiftType = "opening" | "closing";
type SubmissionHistoryType = "opening" | "closing" | "inventory";
type StaffAttendanceName = "Karol" | "Anhec" | "Jesse" | "Esme";

export const STAFF_ATTENDANCE_NAMES: StaffAttendanceName[] = ["Karol", "Anhec", "Jesse", "Esme"];

type StaffAttendanceRecord = {
  id: number;
  businessDate: string;
  staffName: StaffAttendanceName;
  clockInAt: number;
  clockOutAt: number | null;
  submittedByUserId: number;
  createdAt: Date;
  updatedAt: Date;
};

export type StaffAttendanceStatus = {
  staffName: StaffAttendanceName;
  isClockedIn: boolean;
  activeEntry: StaffAttendanceRecord | null;
  latestEntry: StaffAttendanceRecord | null;
  todayEntries: StaffAttendanceRecord[];
  totalHoursToday: number;
};

export type WeeklyAttendanceSummaryRow = {
  businessDate: string;
  hours: number;
  shiftCount: number;
  openShiftCount: number;
};

export type WeeklyAttendanceSummary = {
  startDate: string;
  endDate: string;
  staff: Array<{
    staffName: StaffAttendanceName;
    weeklyHours: number;
    totalShiftCount: number;
    openShiftCount: number;
    dailyHours: WeeklyAttendanceSummaryRow[];
  }>;
};

export type TimeBookAttendanceEntry = StaffAttendanceRecord & {
  hoursWorked: number;
};

export type TimeBookAttendanceDay = {
  businessDate: string;
  totalHours: number;
  shiftCount: number;
  openShiftCount: number;
  entries: TimeBookAttendanceEntry[];
};

export type TimeBookAttendanceSummary = {
  startDate: string;
  endDate: string;
  totalHours: number;
  totalShiftCount: number;
  openShiftCount: number;
  dailyTotals: Array<{
    businessDate: string;
    totalHours: number;
    shiftCount: number;
    openShiftCount: number;
  }>;
  staff: Array<{
    staffName: StaffAttendanceName;
    totalHours: number;
    totalShiftCount: number;
    openShiftCount: number;
    dailyLogs: TimeBookAttendanceDay[];
  }>;
};

function safeParseJson<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCount(value: unknown) {
  return Math.max(0, Math.trunc(toNumber(value)));
}

function normalizeOptionalTime(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return null;
  return Number(value);
}

type ReadyMadeMeasurementRow = {
  id?: number;
  businessDate?: string;
  flavor?: string;
  shiftType?: ReadyMadeShiftType;
  smallPanCount?: number | string | null;
  smallGrossWeightKg?: number | string | null;
  largePanCount?: number | string | null;
  largeGrossWeightKg?: number | string | null;
  combinedGrossWeightKg?: number | string | null;
  weightKg?: number | string | null;
  submittedByUserId?: number | null;
  createdAt?: Date | null;
  updatedAt?: Date | null;
};

export type DailyDataAvailability = {
  openingForm: "missing" | "partial" | "complete";
  closingForm: "missing" | "partial" | "complete";
  salesReport: "missing" | "partial" | "complete";
  gelatoOpening: "missing" | "partial" | "complete";
  gelatoClosing: "missing" | "partial" | "complete";
  gelatoReconciliation: "missing" | "partial" | "complete";
  packagingOpening: "missing" | "partial" | "complete";
  packagingClosing: "missing" | "partial" | "complete";
  packagingReconciliation: "missing" | "partial" | "complete";
  samplesWaste: "missing" | "partial" | "complete";
};

type SourceAvailability = DailyDataAvailability["openingForm"];

function hasProvidedNumber(value: unknown) {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "string" || value.trim() === "") return false;
  return Number.isFinite(Number(value.trim().replace(/,/g, ".")));
}

function classifyAvailability(hasAny: boolean, isComplete: boolean): SourceAvailability {
  if (!hasAny) return "missing";
  return isComplete ? "complete" : "partial";
}

type OpeningStockCountsSummary = {
  cups4oz: number;
  cups8oz: number;
  cupsPint: number;
  cupsLiter: number;
  lids4oz: number;
  lids8oz: number;
  lidsPint: number;
  lidsLiter: number;
  spoons: number;
};

function roundTo(value: number, decimals = 2) {
  return Number(value.toFixed(decimals));
}

function convertKgToWeightOunces(weightKg: number) {
  return weightKg * KG_TO_WEIGHT_OUNCES;
}

function convertSalesToVolumeOunces(cups: { cups4oz: number; cups8oz: number; cupsPint: number; cupsLiter: number }) {
  return cups.cups4oz * 4 + cups.cups8oz * 8 + cups.cupsPint * 16 + cups.cupsLiter * 32;
}

function shouldResolveReadyMadeFromCombinedGrossWeight(row?: ReadyMadeMeasurementRow) {
  const providedSmallGrossWeightKg = Math.max(0, toNumber(row?.smallGrossWeightKg));
  const providedLargeGrossWeightKg = Math.max(0, toNumber(row?.largeGrossWeightKg));
  const combinedGrossWeightKg = Math.max(0, toNumber(row?.combinedGrossWeightKg));
  return combinedGrossWeightKg > 0 && providedSmallGrossWeightKg <= 0 && providedLargeGrossWeightKg <= 0;
}

export function resolveReadyMadeGrossWeights(row?: ReadyMadeMeasurementRow) {
  const smallPanCount = Math.max(0, Math.trunc(toNumber(row?.smallPanCount)));
  const largePanCount = Math.max(0, Math.trunc(toNumber(row?.largePanCount)));
  const providedSmallGrossWeightKg = Math.max(0, toNumber(row?.smallGrossWeightKg));
  const providedLargeGrossWeightKg = Math.max(0, toNumber(row?.largeGrossWeightKg));
  const combinedGrossWeightKg = Math.max(0, toNumber(row?.combinedGrossWeightKg));

  if (!shouldResolveReadyMadeFromCombinedGrossWeight(row)) {
    return {
      smallGrossWeightKg: providedSmallGrossWeightKg,
      largeGrossWeightKg: providedLargeGrossWeightKg,
      combinedGrossWeightKg: roundTo(providedSmallGrossWeightKg + providedLargeGrossWeightKg),
    };
  }

  if (combinedGrossWeightKg <= 0) {
    return {
      smallGrossWeightKg: providedSmallGrossWeightKg,
      largeGrossWeightKg: providedLargeGrossWeightKg,
      combinedGrossWeightKg: roundTo(providedSmallGrossWeightKg + providedLargeGrossWeightKg),
    };
  }

  if (smallPanCount > 0 && largePanCount === 0) {
    return {
      smallGrossWeightKg: roundTo(combinedGrossWeightKg),
      largeGrossWeightKg: 0,
      combinedGrossWeightKg: roundTo(combinedGrossWeightKg),
    };
  }

  if (largePanCount > 0 && smallPanCount === 0) {
    return {
      smallGrossWeightKg: 0,
      largeGrossWeightKg: roundTo(combinedGrossWeightKg),
      combinedGrossWeightKg: roundTo(combinedGrossWeightKg),
    };
  }

  if (smallPanCount === 0 && largePanCount === 0) {
    return {
      smallGrossWeightKg: providedSmallGrossWeightKg,
      largeGrossWeightKg: providedLargeGrossWeightKg,
      combinedGrossWeightKg: roundTo(combinedGrossWeightKg),
    };
  }

  const totalNetWeightKg = Math.max(
    0,
    combinedGrossWeightKg - smallPanCount * SMALL_PAN_EMPTY_KG - largePanCount * LARGE_PAN_EMPTY_KG
  );
  const smallCapacityWeightKg =
    smallPanCount * (SMALL_PAN_FULL_WEIGHT_OUNCES / KG_TO_WEIGHT_OUNCES);
  const largeCapacityWeightKg =
    largePanCount * (LARGE_PAN_FULL_WEIGHT_OUNCES / KG_TO_WEIGHT_OUNCES);
  const totalCapacityWeightKg = smallCapacityWeightKg + largeCapacityWeightKg;
  const smallNetWeightKg =
    totalCapacityWeightKg > 0
      ? totalNetWeightKg * (smallCapacityWeightKg / totalCapacityWeightKg)
      : 0;
  const largeNetWeightKg = Math.max(0, totalNetWeightKg - smallNetWeightKg);

  return {
    smallGrossWeightKg: roundTo(smallPanCount * SMALL_PAN_EMPTY_KG + smallNetWeightKg),
    largeGrossWeightKg: roundTo(largePanCount * LARGE_PAN_EMPTY_KG + largeNetWeightKg),
    combinedGrossWeightKg: roundTo(combinedGrossWeightKg),
  };
}

function getReadyMadeGrossWeightToleranceKg(smallPanCount: number, largePanCount: number) {
  const totalPanCount = smallPanCount + largePanCount;
  if (totalPanCount <= 0) return 0.03;
  return roundTo(0.03 + totalPanCount * 0.08);
}

function clampGrossWeightToCapacity(grossWeightKg: number, panCount: number, maxGrossPerPanKg: number, toleranceKg = 0) {
  if (panCount <= 0) return 0;
  return Math.min(Math.max(0, grossWeightKg), roundTo(panCount * maxGrossPerPanKg + toleranceKg));
}

export function hasImpossibleReadyMadeGrossWeights(row?: ReadyMadeMeasurementRow) {
  const smallPanCount = Math.max(0, Math.trunc(toNumber(row?.smallPanCount)));
  const largePanCount = Math.max(0, Math.trunc(toNumber(row?.largePanCount)));
  const resolvedWeights = resolveReadyMadeGrossWeights(row);
  const maxSmallGrossWeightKg = roundTo(smallPanCount * SMALL_PAN_MAX_GROSS_KG);
  const maxLargeGrossWeightKg = roundTo(largePanCount * LARGE_PAN_MAX_GROSS_KG);
  const maxCombinedGrossWeightKg = roundTo(maxSmallGrossWeightKg + maxLargeGrossWeightKg);
  const toleranceKg = getReadyMadeGrossWeightToleranceKg(smallPanCount, largePanCount);
  const shouldValidateCombinedGrossWeight = shouldResolveReadyMadeFromCombinedGrossWeight(row);

  return (
    resolvedWeights.smallGrossWeightKg > maxSmallGrossWeightKg + toleranceKg ||
    resolvedWeights.largeGrossWeightKg > maxLargeGrossWeightKg + toleranceKg ||
    (shouldValidateCombinedGrossWeight && resolvedWeights.combinedGrossWeightKg > maxCombinedGrossWeightKg + toleranceKg)
  );
}

function calculateReadyMadeMeasurement(row?: ReadyMadeMeasurementRow, defaultShiftType: ReadyMadeShiftType = "opening") {
  const available = Boolean(row);
  const registeredNetWeightKg = hasProvidedNumber(row?.weightKg) ? Math.max(0, toNumber(row?.weightKg)) : null;
  const registeredCombinedGrossWeightKg = hasProvidedNumber(row?.combinedGrossWeightKg)
    ? Math.max(0, toNumber(row?.combinedGrossWeightKg))
    : null;
  const hasRegisteredGrossFields = hasProvidedNumber(row?.smallGrossWeightKg)
    || hasProvidedNumber(row?.largeGrossWeightKg)
    || registeredCombinedGrossWeightKg != null;
  const smallPanCount = Math.max(0, Math.trunc(toNumber(row?.smallPanCount)));
  const largePanCount = Math.max(0, Math.trunc(toNumber(row?.largePanCount)));
  const resolvedWeights = resolveReadyMadeGrossWeights(row);
  const hasPositiveGrossInput =
    Math.max(0, toNumber(row?.smallGrossWeightKg)) > 0 ||
    Math.max(0, toNumber(row?.largeGrossWeightKg)) > 0 ||
    (registeredCombinedGrossWeightKg ?? 0) > 0;
  const netOnlyRecord = (registeredNetWeightKg ?? 0) > 0 && !hasPositiveGrossInput;
  const registeredGrossWeightKg = hasRegisteredGrossFields && !netOnlyRecord
    ? roundTo(
        registeredCombinedGrossWeightKg != null
          && Math.max(0, toNumber(row?.smallGrossWeightKg)) <= 0
          && Math.max(0, toNumber(row?.largeGrossWeightKg)) <= 0
          ? registeredCombinedGrossWeightKg
          : Math.max(0, toNumber(row?.smallGrossWeightKg)) + Math.max(0, toNumber(row?.largeGrossWeightKg))
      )
    : null;
  const volumeAvailable = available && !netOnlyRecord && (smallPanCount + largePanCount > 0 || !hasPositiveGrossInput);
  const toleranceKg = getReadyMadeGrossWeightToleranceKg(smallPanCount, largePanCount);
  const smallGrossWeightKg = clampGrossWeightToCapacity(resolvedWeights.smallGrossWeightKg, smallPanCount, SMALL_PAN_MAX_GROSS_KG, toleranceKg);
  const largeGrossWeightKg = clampGrossWeightToCapacity(resolvedWeights.largeGrossWeightKg, largePanCount, LARGE_PAN_MAX_GROSS_KG, toleranceKg);
  const combinedGrossWeightKg = roundTo(smallGrossWeightKg + largeGrossWeightKg);
  const smallNetWeightKg = Math.max(0, smallGrossWeightKg - smallPanCount * SMALL_PAN_EMPTY_KG);
  const largeNetWeightKg = Math.max(0, largeGrossWeightKg - largePanCount * LARGE_PAN_EMPTY_KG);
  const totalNetWeightKg = roundTo(smallNetWeightKg + largeNetWeightKg);
  const smallWeightOunces = convertKgToWeightOunces(smallNetWeightKg);
  const largeWeightOunces = convertKgToWeightOunces(largeNetWeightKg);
  const totalWeightOunces = volumeAvailable ? roundTo(smallWeightOunces + largeWeightOunces) : null;
  const totalVolumeOunces = volumeAvailable
    ? roundTo(
        smallWeightOunces * (SMALL_PAN_FULL_VOLUME_OUNCES / SMALL_PAN_FULL_WEIGHT_OUNCES) +
          largeWeightOunces * (LARGE_PAN_FULL_VOLUME_OUNCES / LARGE_PAN_FULL_WEIGHT_OUNCES)
      )
    : null;

  return {
    available,
    volumeAvailable,
    registeredGrossWeightKg,
    registeredNetWeightKg,
    registeredCombinedGrossWeightKg,
    id: row?.id ?? null,
    businessDate: row?.businessDate ?? normalizeDate(),
    flavor: row?.flavor ?? "",
    shiftType: row?.shiftType ?? defaultShiftType,
    smallPanCount,
    smallGrossWeightKg: roundTo(smallGrossWeightKg),
    largePanCount,
    largeGrossWeightKg: roundTo(largeGrossWeightKg),
    combinedGrossWeightKg,
    smallNetWeightKg: roundTo(smallNetWeightKg),
    largeNetWeightKg: roundTo(largeNetWeightKg),
    netWeightKg: registeredNetWeightKg ?? totalNetWeightKg,
    totalWeightOunces,
    totalVolumeOunces,
    submittedByUserId: row?.submittedByUserId ?? null,
    createdAt: row?.createdAt ?? null,
    updatedAt: row?.updatedAt ?? null,
  };
}

function classifyGelatoDiscrepancy(varianceVolumeOunces: number) {
  const absoluteVariance = Math.abs(varianceVolumeOunces);
  if (absoluteVariance < 0.5) {
    return { status: "aligned" as const, label: "Aligned" };
  }

  if (absoluteVariance <= MINOR_GELATO_DISCREPANCY_VOLUME_OUNCES) {
    return { status: "minor" as const, label: "Sample / minor discrepancy" };
  }

  return { status: "major" as const, label: "Major discrepancy" };
}

function emptyOpeningStockCounts(): OpeningStockCountsSummary {
  return {
    cups4oz: 0,
    cups8oz: 0,
    cupsPint: 0,
    cupsLiter: 0,
    lids4oz: 0,
    lids8oz: 0,
    lidsPint: 0,
    lidsLiter: 0,
    spoons: 0,
  };
}

function getReadyMadeGelatoFlavorList(rows: ReadyMadeMeasurementRow[]) {
  const seeded = [...READY_MADE_GELATO_FLAVORS];
  const seen = new Set(seeded.map(flavor => normalizeKey(flavor)));
  const custom = rows
    .map(row => row.flavor?.trim() ?? "")
    .filter(Boolean)
    .filter(flavor => {
      const key = normalizeKey(flavor);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => a.localeCompare(b));

  return [...seeded, ...custom];
}

function readOpeningStockCounts(responseJson?: string | null): OpeningStockCountsSummary {
  if (!responseJson) return emptyOpeningStockCounts();

  try {
    const parsed = JSON.parse(responseJson) as { stockCounts?: Partial<Record<keyof OpeningStockCountsSummary, unknown>> };
    const stockCounts = parsed?.stockCounts ?? {};
    return {
      cups4oz: toNumber(stockCounts.cups4oz),
      cups8oz: toNumber(stockCounts.cups8oz),
      cupsPint: toNumber(stockCounts.cupsPint),
      cupsLiter: toNumber(stockCounts.cupsLiter),
      lids4oz: toNumber(stockCounts.lids4oz),
      lids8oz: toNumber(stockCounts.lids8oz),
      lidsPint: toNumber(stockCounts.lidsPint),
      lidsLiter: toNumber(stockCounts.lidsLiter),
      spoons: toNumber(stockCounts.spoons),
    };
  } catch {
    return emptyOpeningStockCounts();
  }
}

function hasCompleteOpeningStockCounts(responseJson?: string | null) {
  if (!responseJson) return false;
  try {
    const parsed = JSON.parse(responseJson) as { stockCounts?: Partial<Record<keyof OpeningStockCountsSummary, unknown>> };
    const stockCounts = parsed?.stockCounts;
    const keysUsedByOpeningForm: Array<keyof OpeningStockCountsSummary> = [
      "cups4oz",
      "cups8oz",
      "cupsPint",
      "cupsLiter",
      "lids8oz",
      "lidsPint",
      "lidsLiter",
      "spoons",
    ];
    return Boolean(stockCounts) && keysUsedByOpeningForm.every(key => hasProvidedNumber(stockCounts?.[key]));
  } catch {
    return false;
  }
}

function classifyServiceItemDiscrepancy(varianceCount: number) {
  const absoluteVariance = Math.abs(varianceCount);
  if (absoluteVariance < 0.5) {
    return { status: "aligned" as const, label: "Aligned" };
  }

  if (absoluteVariance <= MINOR_SERVICE_ITEM_DISCREPANCY_COUNT) {
    return { status: "minor" as const, label: "Minor discrepancy" };
  }

  return { status: "major" as const, label: "Major discrepancy" };
}

function buildReadyMadeGelatoReconciliation(
  rows: ReadyMadeMeasurementRow[],
  soldVolumeOunces: number,
  hasClosingSubmission = false,
  sampleOunces = 0,
  wasteOunces = 0,
  hasSalesReport = false,
) {
  const rowByFlavorShift = new Map(rows.map(row => [`${normalizeKey(row.flavor ?? "")}:${row.shiftType}`, row]));
  const observedFlavorKeys = new Set(rows.map(row => normalizeKey(row.flavor ?? "")).filter(Boolean));
  const openingFlavorKeys = new Set(rows.filter(row => row.shiftType === "opening").map(row => normalizeKey(row.flavor ?? "")).filter(Boolean));
  const closingFlavorKeys = new Set(rows.filter(row => row.shiftType === "closing").map(row => normalizeKey(row.flavor ?? "")).filter(Boolean));
  const hasObservedFlavors = observedFlavorKeys.size > 0;
  const openingComplete = hasObservedFlavors && Array.from(observedFlavorKeys).every(flavor => openingFlavorKeys.has(flavor));
  const closingComplete = hasObservedFlavors && Array.from(observedFlavorKeys).every(flavor => closingFlavorKeys.has(flavor));
  const openingRows = rows.filter(row => row.shiftType === "opening");
  const closingRows = rows.filter(row => row.shiftType === "closing");
  const openingConvertible = openingRows.length > 0 && openingRows.every(row => calculateReadyMadeMeasurement(row, "opening").volumeAvailable);
  const closingConvertible = closingRows.length > 0 && closingRows.every(row => calculateReadyMadeMeasurement(row, "closing").volumeAvailable);
  const gelatoOpening = classifyAvailability(openingFlavorKeys.size > 0, openingComplete && openingConvertible);
  const gelatoClosing = classifyAvailability(closingFlavorKeys.size > 0, closingComplete && closingConvertible);
  const flavors = getReadyMadeGelatoFlavorList(rows).map(flavor => {
    const flavorKey = normalizeKey(flavor);
    const opening = calculateReadyMadeMeasurement(rowByFlavorShift.get(`${flavorKey}:opening`), "opening");
    const closing = calculateReadyMadeMeasurement(rowByFlavorShift.get(`${flavorKey}:closing`), "closing");
    const usedVolumeOunces = opening.volumeAvailable && closing.volumeAvailable && opening.totalVolumeOunces != null && closing.totalVolumeOunces != null
      ? roundTo(opening.totalVolumeOunces - closing.totalVolumeOunces)
      : null;

    return {
      flavor,
      opening,
      closing,
      usedVolumeOunces,
    };
  });

  const openingVolumeOunces = gelatoOpening === "complete" && openingConvertible
    ? roundTo(flavors.reduce((sum, flavor) => sum + (flavor.opening.totalVolumeOunces ?? 0), 0))
    : null;
  const closingVolumeOunces = gelatoClosing === "complete" && closingConvertible
    ? roundTo(flavors.reduce((sum, flavor) => sum + (flavor.closing.totalVolumeOunces ?? 0), 0))
    : null;
  const hasConvertibleMeasurements = openingVolumeOunces != null && closingVolumeOunces != null && flavors
    .filter(flavor => flavor.opening.available || flavor.closing.available)
    .every(flavor => flavor.opening.volumeAvailable && flavor.closing.volumeAvailable);
  const actualDistributedVolumeOunces = hasConvertibleMeasurements && openingVolumeOunces != null && closingVolumeOunces != null
    ? roundTo(openingVolumeOunces - closingVolumeOunces)
    : null;
  const accountedForOunces = hasSalesReport ? soldVolumeOunces + sampleOunces + wasteOunces : null;
  const varianceVolumeOunces = actualDistributedVolumeOunces != null && accountedForOunces != null
    ? roundTo(actualDistributedVolumeOunces - accountedForOunces)
    : null;
  const discrepancy = varianceVolumeOunces == null ? null : classifyGelatoDiscrepancy(varianceVolumeOunces);
  const pendingLabel = !hasObservedFlavors
    ? AWAITING_CLOSING_FORM_LABEL
    : gelatoOpening !== "complete"
      ? "Awaiting opening gelato measurements"
      : gelatoClosing !== "complete"
        ? "Awaiting closing gelato measurements"
        : !hasSalesReport
          ? "Awaiting same-day sales report"
          : "Awaiting complete gelato reconciliation";

  return {
    flavors,
    availability: {
      opening: gelatoOpening,
      closing: gelatoClosing,
      reconciliation: hasConvertibleMeasurements ? "complete" as const : hasObservedFlavors ? "partial" as const : "missing" as const,
    },
    hasClosingMeasurements: hasConvertibleMeasurements,
    openingVolumeOunces,
    closingVolumeOunces,
    actualDistributedVolumeOunces,
    soldVolumeOunces: hasSalesReport ? roundTo(soldVolumeOunces) : null,
    varianceVolumeOunces,
    discrepancyStatus: discrepancy?.status ?? "pending",
    discrepancyLabel: discrepancy?.label ?? pendingLabel,
    minorDiscrepancyThresholdOunces: MINOR_GELATO_DISCREPANCY_VOLUME_OUNCES,
  };
}

function buildServicePackagingReconciliation(
  openingEntries: Array<{ staffName: string; responseJson?: string | null; createdAt?: Date }>,
  reports: Array<{ cups4ozToGo?: number; cups8ozToGo?: number; cupsPintToGo?: number; cupsLiterToGo?: number }>,
  inventoryRows: Array<{ itemName: string; currentQuantity: string | number; lastCountDate?: string | null }>,
  businessDate: string,
  hasClosingSubmission = false
) {
  const latestOpening = [...openingEntries].sort((a, b) => (b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0))[0];
  const openingStockCounts = readOpeningStockCounts(latestOpening?.responseJson ?? null);
  const openingStockComplete = Boolean(latestOpening) && hasCompleteOpeningStockCounts(latestOpening?.responseJson ?? null);
  const hasSalesReport = reports.length > 0;
  const soldToGo = reports.reduce(
    (acc, report) => {
      acc.cups4oz += toNumber(report.cups4ozToGo);
      acc.cups8oz += toNumber(report.cups8ozToGo);
      acc.cupsPint += toNumber(report.cupsPintToGo);
      acc.cupsLiter += toNumber(report.cupsLiterToGo);
      return acc;
    },
    { cups4oz: 0, cups8oz: 0, cupsPint: 0, cupsLiter: 0 }
  );
  const totalToGoServings = soldToGo.cups4oz + soldToGo.cups8oz + soldToGo.cupsPint + soldToGo.cupsLiter;
  const inventoryByName = new Map(inventoryRows.map(item => [normalizeKey(item.itemName), item]));

  const resolveClosingQuantity = (itemNames: string[]) => {
    if (!hasClosingSubmission) return null;
    const matched = itemNames.map(name => inventoryByName.get(normalizeKey(name))).filter(Boolean) as Array<{ currentQuantity: string | number; lastCountDate?: string | null }>;
    if (matched.length === 0 || matched.some(item => !hasProvidedNumber(item.currentQuantity))) return null;
    if (matched.some(item => (item.lastCountDate ?? "") !== businessDate)) return null;
    return roundTo(matched.reduce((sum, item) => sum + toNumber(item.currentQuantity), 0));
  };

  const items = [
    {
      key: "cups4oz",
      label: "4oz To-Go Cups",
      openingQuantity: openingStockComplete ? openingStockCounts.cups4oz : null,
      expectedUsed: hasSalesReport ? soldToGo.cups4oz : null,
      closingQuantity: resolveClosingQuantity(["4oz To-Go Cups"]),
    },
    {
      key: "cups8oz",
      label: "8oz To-Go Cups",
      openingQuantity: openingStockComplete ? openingStockCounts.cups8oz : null,
      expectedUsed: hasSalesReport ? soldToGo.cups8oz : null,
      closingQuantity: resolveClosingQuantity(["8oz To-Go Cups"]),
    },
    {
      key: "lids8oz",
      label: "8oz To-Go Lids",
      openingQuantity: openingStockComplete ? openingStockCounts.lids8oz : null,
      expectedUsed: hasSalesReport ? soldToGo.cups8oz : null,
      closingQuantity: resolveClosingQuantity(["8oz To-Go Lids"]),
    },
    {
      key: "cupsPint",
      label: "16oz To-Go Cups",
      openingQuantity: openingStockComplete ? openingStockCounts.cupsPint : null,
      expectedUsed: hasSalesReport ? soldToGo.cupsPint : null,
      closingQuantity: resolveClosingQuantity(["16oz To-Go Cups"]),
    },
    {
      key: "lidsPint",
      label: "16oz To-Go Lids",
      openingQuantity: openingStockComplete ? openingStockCounts.lidsPint : null,
      expectedUsed: hasSalesReport ? soldToGo.cupsPint : null,
      closingQuantity: resolveClosingQuantity(["16oz To-Go Lids"]),
    },
    {
      key: "cupsLiter",
      label: "32oz To-Go Cups",
      openingQuantity: openingStockComplete ? openingStockCounts.cupsLiter : null,
      expectedUsed: hasSalesReport ? soldToGo.cupsLiter : null,
      closingQuantity: resolveClosingQuantity(["32oz To-Go Cups"]),
    },
    {
      key: "lidsLiter",
      label: "32oz To-Go Lids",
      openingQuantity: openingStockComplete ? openingStockCounts.lidsLiter : null,
      expectedUsed: hasSalesReport ? soldToGo.cupsLiter : null,
      closingQuantity: resolveClosingQuantity(["32oz To-Go Lids"]),
    },
    {
      key: "spoons",
      label: "To-Go Spoons",
      openingQuantity: openingStockComplete ? openingStockCounts.spoons : null,
      expectedUsed: hasSalesReport ? totalToGoServings : null,
      closingQuantity: resolveClosingQuantity(["Bamboo To-Go Spoons", "Edible Spoons"]),
    },
  ].map(item => {
    if (item.openingQuantity === null || item.closingQuantity === null) {
      return {
        ...item,
        actualUsed: null,
        variance: null,
        discrepancyStatus: "pending" as const,
        discrepancyLabel: !openingStockComplete
          ? "Awaiting opening inventory count"
          : hasClosingSubmission
            ? AWAITING_SAME_DAY_CLOSING_COUNT_LABEL
            : AWAITING_CLOSING_FORM_LABEL,
      };
    }

    const actualUsed = roundTo(item.openingQuantity - item.closingQuantity);
    if (item.expectedUsed === null) {
      return {
        ...item,
        actualUsed,
        variance: null,
        discrepancyStatus: "pending" as const,
        discrepancyLabel: !hasSalesReport ? "Awaiting same-day sales report" : "Awaiting sales comparison",
      };
    }

    const variance = roundTo(actualUsed - item.expectedUsed);
    const discrepancy = classifyServiceItemDiscrepancy(variance);

    return {
      ...item,
      actualUsed,
      variance,
      discrepancyStatus: discrepancy.status,
      discrepancyLabel: discrepancy.label,
    };
  });

  const comparableItems = items.filter(item => item.variance !== null);
  const varianceCount = comparableItems.length ? roundTo(comparableItems.reduce((sum, item) => sum + (item.variance ?? 0), 0)) : null;
  const discrepancy = varianceCount === null ? null : classifyServiceItemDiscrepancy(varianceCount);

  return {
    openingRecorded: Boolean(latestOpening),
    availability: {
      opening: openingStockComplete ? "complete" as const : latestOpening ? "partial" as const : "missing" as const,
      closing: items.some(item => item.closingQuantity != null) ? items.every(item => item.closingQuantity != null) ? "complete" as const : "partial" as const : "missing" as const,
      reconciliation: items.every(item => item.variance != null) ? "complete" as const : items.some(item => item.openingQuantity != null || item.closingQuantity != null || item.expectedUsed != null) ? "partial" as const : "missing" as const,
    },
    latestOpeningStaff: latestOpening?.staffName ?? null,
    soldToGo,
    totalToGoServings,
    items,
    varianceCount,
    discrepancyStatus: discrepancy?.status ?? "pending",
    discrepancyLabel: discrepancy?.label ?? (!openingStockComplete ? "Awaiting opening inventory count" : !hasSalesReport ? "Awaiting same-day sales report" : hasClosingSubmission ? AWAITING_SAME_DAY_CLOSING_COUNT_LABEL : AWAITING_CLOSING_FORM_LABEL),
    minorDiscrepancyThresholdCount: MINOR_SERVICE_ITEM_DISCREPANCY_COUNT,
  };
}

function getWeekStart(dateString: string) {
  return getPacificWeekStart(dateString);
}

const defaultChecklistQuestions: Array<InsertChecklistQuestion> = [
  { checklistType: "opening", sectionTitle: "Equipment", prompt: "Freezers ON and cold", detailPrompt: "If no, what is wrong?", detailTrigger: "No", displayOrder: 1, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Equipment", prompt: "Display freezer stocked", detailPrompt: "If no, what needs to be stocked?", detailTrigger: "No", displayOrder: 2, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Equipment", prompt: "Gelato texture checked", detailPrompt: "If no, what texture issue did you notice?", detailTrigger: "No", displayOrder: 3, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Equipment", prompt: "Machines running properly", detailPrompt: "If no, describe the issue.", detailTrigger: "No", displayOrder: 4, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Cleanliness", prompt: "Counters clean", detailPrompt: "If no, what still needs to be cleaned?", detailTrigger: "No", displayOrder: 5, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Cleanliness", prompt: "Floors clean", detailPrompt: "If no, what still needs attention?", detailTrigger: "No", displayOrder: 6, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Cleanliness", prompt: "Sink clean", detailPrompt: "If no, what still needs attention?", detailTrigger: "No", displayOrder: 7, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Cleanliness", prompt: "All trash is emptied", detailPrompt: "If no, explain why.", detailTrigger: "No", displayOrder: 8, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Setup", prompt: "Napkins stocked", detailPrompt: "If no, what is missing?", detailTrigger: "No", displayOrder: 9, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Employee Preparation", prompt: "Employee ready for work", detailPrompt: "If no, explain what is incomplete.", detailTrigger: "No", displayOrder: 10, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Employee Preparation", prompt: "Shirt clean and ironed", detailPrompt: "If no, explain the issue.", detailTrigger: "No", displayOrder: 11, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Employee Preparation", prompt: "Specified uniform worn correctly", detailPrompt: "If no, explain the issue.", detailTrigger: "No", displayOrder: 12, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Employee Preparation", prompt: "Presentation clean and professional", detailPrompt: "If no, explain the issue.", detailTrigger: "No", displayOrder: 13, isActive: 1 },
  { checklistType: "opening", sectionTitle: "Final", prompt: "Store ready to open", detailPrompt: "If no, what is still pending?", detailTrigger: "No", displayOrder: 14, isActive: 1 },
  { checklistType: "closing", sectionTitle: "Cleaning", prompt: "Counters cleaned", detailPrompt: "If no, what remains?", detailTrigger: "No", displayOrder: 1, isActive: 1 },
  { checklistType: "closing", sectionTitle: "Cleaning", prompt: "Floors cleaned", detailPrompt: "If no, what remains?", detailTrigger: "No", displayOrder: 2, isActive: 1 },
  { checklistType: "closing", sectionTitle: "Cleaning", prompt: "Utensils washed", detailPrompt: "If no, what remains?", detailTrigger: "No", displayOrder: 3, isActive: 1 },
  { checklistType: "closing", sectionTitle: "Cleaning", prompt: "Trash taken out", detailPrompt: "If no, explain why.", detailTrigger: "No", displayOrder: 4, isActive: 1 },
  { checklistType: "closing", sectionTitle: "Product", prompt: "Gelato stored properly", detailPrompt: "If no, explain the issue.", detailTrigger: "No", displayOrder: 5, isActive: 1 },
  { checklistType: "closing", sectionTitle: "Product", prompt: "Freezers closed and working", detailPrompt: "If no, explain the issue.", detailTrigger: "No", displayOrder: 6, isActive: 1 },
  { checklistType: "closing", sectionTitle: "Final", prompt: "Store closed properly", detailPrompt: "If no, explain the issue.", detailTrigger: "No", displayOrder: 7, isActive: 1 },
];

const retiredChecklistPrompts = new Set([
  "Cups stocked",
  "Lids stocked",
  "Spoons stocked",
  "Toppings filled",
]);

function normalizeKey(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function normalizeUnit(value?: string) {
  const raw = normalizeKey(value ?? "");
  if (!raw) return "";
  const aliases: Record<string, string> = {
    bag: "bag",
    bags: "bag",
    box: "box",
    boxes: "box",
    pack: "pack",
    packs: "pack",
    set: "set",
    unit: "unit",
    units: "unit",
    g: "g",
    gram: "g",
    grams: "g",
    kg: "kg",
    kilo: "kg",
    kilos: "kg",
    kilogram: "kg",
    kilograms: "kg",
    l: "l",
    liter: "l",
    liters: "l",
    litre: "l",
    litres: "l",
    ml: "ml",
    cup: "cup",
    cups: "cup",
    tsp: "tsp",
    teaspoon: "tsp",
    teaspoons: "tsp",
    tbsp: "tbsp",
    tablespoon: "tbsp",
    tablespoons: "tbsp",
    lime: "lime",
    limes: "lime",
  };
  return aliases[raw] ?? raw;
}

const recipeIngredientInventoryAliases: Record<string, string> = {
  "cacao powder": "cacao",
  "lemon juice": "lemon",
  "lemon zest": "lemon",
  "strawberry blended": "strawberry",
  "vanilla extract": "vanilla",
};

function findInventoryMatchByName<T extends { id?: number; itemName: string; unitType?: string; costPerUnit?: string | number }>(name: string, items: T[]) {
  const normalized = normalizeKey(name);
  const aliasTarget = recipeIngredientInventoryAliases[normalized];

  return items.find(item => normalizeKey(item.itemName) === normalized)
    ?? (aliasTarget ? items.find(item => normalizeKey(item.itemName) === aliasTarget) : undefined);
}

async function ensureInventorySeeded(storeId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const existing = await db.select().from(inventoryItems).where(eq(inventoryItems.storeId, storeId)).limit(1);
  if (existing.length > 0) return;

  await db.insert(inventoryItems).values(
    DEFAULT_INVENTORY_ITEMS.map(item => ({
      storeId,
      department: item.department,
      category: item.category,
      itemName: item.itemName,
      unitType: item.unitType,
      packSize: item.packSize,
      costPerUnit: item.costPerUnit,
      currentQuantity: item.currentInventory,
      parLevel: item.parLevel,
      reorderQuantity: item.reorderQuantity,
      supplier: item.supplier,
      supplierContact: item.supplierContact,
      lastCountDate: "",
      notes: item.notes,
    }))
  );
}

async function ensureRecipesSeeded(storeId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const existing = await db.select().from(recipes).where(eq(recipes.storeId, storeId)).limit(1);
  if (existing.length > 0) return;

  const recipeNames = Array.from(new Set(DEFAULT_RECIPE_ITEMS.map(item => item.recipeName)));
  if (recipeNames.length === 0) return;

  const recipeRows: InsertRecipe[] = recipeNames.map(name => ({
    storeId,
    name,
    batchYieldOunces: "0.00",
    notes: "",
    processSteps: "",
  }));

  await db.insert(recipes).values(recipeRows);
  const insertedRecipes = await db.select().from(recipes).where(eq(recipes.storeId, storeId)).orderBy(recipes.name);
  const recipeIdByName = new Map(insertedRecipes.map(recipe => [recipe.name, recipe.id]));

  const ingredientRows: InsertRecipeIngredient[] = DEFAULT_RECIPE_ITEMS.map((item, index) => ({
    storeId,
    recipeId: recipeIdByName.get(item.recipeName) ?? 0,
    inventoryItemId: null,
    ingredientName: item.ingredientName,
    quantity: item.quantity || "0",
    unitType: item.unitType || "units",
    costPerUnit: item.costPerUnit || "0.00",
    totalCost: item.totalCost || "0.00",
    sortOrder: index + 1,
    processSteps: item.processSteps || "",
  })).filter(item => item.recipeId > 0);

  if (ingredientRows.length > 0) {
    await db.insert(recipeIngredients).values(ingredientRows);
  }
}

function calculateOpeningCompletion(entry: {
  staffName: string;
  equipmentStatus: string;
  cleanlinessStatus: string;
  setupStatus: string;
  startingCash: unknown;
  cashMatchesSystem: string;
  storeReadyStatus: string;
}) {
  const checks = [
    Boolean(entry.staffName?.trim()),
    Boolean(entry.equipmentStatus?.trim()),
    Boolean(entry.cleanlinessStatus?.trim()),
    Boolean(entry.setupStatus?.trim()),
    hasProvidedNumber(entry.startingCash),
    entry.cashMatchesSystem === "Yes",
    entry.storeReadyStatus === "Yes",
  ];
  return checks.filter(Boolean).length / checks.length;
}

function calculateClosingCompletion(entry: {
  staffName: string;
  cashCounted: unknown;
  cashMatchesSystem: string;
  cleaningStatus: string;
  productStorageStatus: string;
  storeClosedStatus: string;
}) {
  const checks = [
    Boolean(entry.staffName?.trim()),
    hasProvidedNumber(entry.cashCounted),
    entry.cashMatchesSystem === "Yes",
    Boolean(entry.cleaningStatus?.trim()),
    Boolean(entry.productStorageStatus?.trim()),
    entry.storeClosedStatus === "Yes",
  ];
  return checks.filter(Boolean).length / checks.length;
}

export function buildDailySnapshot(
  openingEntries: Array<{
    staffName: string;
    equipmentStatus: string;
    cleanlinessStatus: string;
    setupStatus: string;
    startingCash: unknown;
    cashMatchesSystem: string;
    storeReadyStatus: string;
    responseJson?: string | null;
    createdAt?: Date;
  }>,
  closingEntries: Array<{
    staffName: string;
    cashCounted: unknown;
    cashMatchesSystem: string;
    cleaningStatus: string;
    productStorageStatus: string;
    storeClosedStatus: string;
    createdAt?: Date;
  }>,
  reports: Array<{
    businessDate: string;
    staffName: string;
    cups4oz: number;
    cups4ozHere?: number;
    cups4ozToGo?: number;
    cups8oz: number;
    cups8ozHere?: number;
    cups8ozToGo?: number;
    cupsPint: number;
    cupsPintHere?: number;
    cupsPintToGo?: number;
    cupsLiter: number;
    cupsLiterHere?: number;
    cupsLiterToGo?: number;
    cashTotal: unknown;
    cardTotal: unknown;
    zelleTotal: unknown;
    venmoTotal: unknown;
    sampleOunces?: unknown;
    wasteOunces?: unknown;
    createdAt?: Date;
  }>,
  gelatoRows: ReadyMadeMeasurementRow[],
  inventoryRowsOrBusinessDate: Array<{ itemName: string; currentQuantity: string | number; lastCountDate?: string | null }> | string,
  businessDateArg?: string
) {
  const inventoryRows = Array.isArray(inventoryRowsOrBusinessDate) ? inventoryRowsOrBusinessDate : [];
  const businessDate = typeof inventoryRowsOrBusinessDate === "string" ? inventoryRowsOrBusinessDate : businessDateArg ?? normalizeDate();

  const sales = reports.reduce(
    (acc, report) => {
      acc.cash += toNumber(report.cashTotal);
      acc.card += toNumber(report.cardTotal);
      acc.zelle += toNumber(report.zelleTotal);
      acc.venmo += toNumber(report.venmoTotal);
      acc.total += toNumber(report.cashTotal) + toNumber(report.cardTotal) + toNumber(report.zelleTotal) + toNumber(report.venmoTotal);
      acc.cups4oz += report.cups4oz;
      acc.cups8oz += report.cups8oz;
      acc.cupsPint += report.cupsPint;
      acc.cupsLiter += report.cupsLiter;
      acc.cups4ozHere += toNumber(report.cups4ozHere);
      acc.cups4ozToGo += toNumber(report.cups4ozToGo);
      acc.cups8ozHere += toNumber(report.cups8ozHere);
      acc.cups8ozToGo += toNumber(report.cups8ozToGo);
      acc.cupsPintHere += toNumber(report.cupsPintHere);
      acc.cupsPintToGo += toNumber(report.cupsPintToGo);
      acc.cupsLiterHere += toNumber(report.cupsLiterHere);
      acc.cupsLiterToGo += toNumber(report.cupsLiterToGo);
      return acc;
    },
    {
      total: 0,
      cash: 0,
      card: 0,
      zelle: 0,
      venmo: 0,
      cups4oz: 0,
      cups8oz: 0,
      cupsPint: 0,
      cupsLiter: 0,
      cups4ozHere: 0,
      cups4ozToGo: 0,
      cups8ozHere: 0,
      cups8ozToGo: 0,
      cupsPintHere: 0,
      cupsPintToGo: 0,
      cupsLiterHere: 0,
      cupsLiterToGo: 0,
    }
  );

  const soldVolumeOunces = convertSalesToVolumeOunces(sales);
  const hasClosingSubmission = closingEntries.length > 0;
  const openingForm = classifyAvailability(
    openingEntries.length > 0,
    openingEntries.length > 0 && openingEntries.every(entry => calculateOpeningCompletion(entry) === 1)
  );
  const closingForm = classifyAvailability(
    closingEntries.length > 0,
    closingEntries.length > 0 && closingEntries.every(entry => calculateClosingCompletion(entry) === 1)
  );
  const salesReport = classifyAvailability(reports.length > 0, reports.length > 0);
  const sampleOuncesTotal = reports.reduce((sum, r) => sum + toNumber(r.sampleOunces ?? 0), 0);
  const wasteOuncesTotal = reports.reduce((sum, r) => sum + toNumber(r.wasteOunces ?? 0), 0);
  const gelato = buildReadyMadeGelatoReconciliation(gelatoRows, soldVolumeOunces, hasClosingSubmission, sampleOuncesTotal, wasteOuncesTotal, reports.length > 0);
  const packaging = buildServicePackagingReconciliation(openingEntries, reports, inventoryRows, businessDate, hasClosingSubmission);
  const openingCompletionRate = openingEntries.length
    ? openingEntries.reduce((sum, entry) => sum + calculateOpeningCompletion(entry), 0) / openingEntries.length
    : null;
  const closingCompletionRate = closingEntries.length
    ? closingEntries.reduce((sum, entry) => sum + calculateClosingCompletion(entry), 0) / closingEntries.length
    : null;

  const latestReport = [...reports].sort((a, b) => (b.createdAt?.getTime?.() ?? 0) - (a.createdAt?.getTime?.() ?? 0))[0];

  return {
    businessDate,
    reportCount: reports.length,
    openingSubmissionCount: openingEntries.length,
    closingSubmissionCount: closingEntries.length,
    sales,
    soldVolumeOunces,
    cups: {
      "4oz": sales.cups4oz,
      "8oz": sales.cups8oz,
      Pint: sales.cupsPint,
      Liter: sales.cupsLiter,
    },
    cupsHere: {
      "4oz": sales.cups4ozHere,
      "8oz": sales.cups8ozHere,
      Pint: sales.cupsPintHere,
      Liter: sales.cupsLiterHere,
    },
    cupsToGo: {
      "4oz": sales.cups4ozToGo,
      "8oz": sales.cups8ozToGo,
      Pint: sales.cupsPintToGo,
      Liter: sales.cupsLiterToGo,
    },
    gelato,
    packaging,
	dataAvailability: {
	  openingForm,
	  closingForm,
	  salesReport,
	  gelatoOpening: gelato.availability.opening,
	  gelatoClosing: gelato.availability.closing,
	  gelatoReconciliation: gelato.availability.reconciliation,
	  packagingOpening: packaging.availability.opening,
	  packagingClosing: packaging.availability.closing,
	  packagingReconciliation: packaging.availability.reconciliation,
	  samplesWaste: reports.length > 0 ? "complete" as const : "missing" as const,
	},
	checklistCompletion: {
      opening: openingCompletionRate,
      closing: closingCompletionRate,
    },
    latestReportStaff: latestReport?.staffName ?? null,
    sampleOuncesTotal: reports.length > 0 ? roundTo(sampleOuncesTotal) : null,
    wasteOuncesTotal: reports.length > 0 ? roundTo(wasteOuncesTotal) : null,
  };
}

export function buildWeekOverWeekSeries(
  reports: Array<{
    businessDate: string;
    cashTotal: unknown;
    cardTotal: unknown;
    zelleTotal: unknown;
    venmoTotal: unknown;
  }>
) {
  const weekly = new Map<string, number>();

  for (const report of reports) {
    const weekStart = getWeekStart(report.businessDate);
    const totalSales = toNumber(report.cashTotal) + toNumber(report.cardTotal) + toNumber(report.zelleTotal) + toNumber(report.venmoTotal);
    weekly.set(weekStart, (weekly.get(weekStart) ?? 0) + totalSales);
  }

  const series = Array.from(weekly.entries())
    .map(([weekStart, totalSales]) => ({ weekStart, totalSales }))
    .sort((a, b) => a.weekStart.localeCompare(b.weekStart));

  return series.slice(-8).map((entry, index, arr) => ({
    ...entry,
    previousWeekSales: index > 0 ? arr[index - 1]?.totalSales ?? 0 : 0,
    delta: index > 0 ? entry.totalSales - (arr[index - 1]?.totalSales ?? 0) : entry.totalSales,
  }));
}

export function buildRecentNotesFeed(
  reports: Array<{
    businessDate: string;
    staffName: string;
    lowItemNotes?: string | null;
    wasteNotes?: string | null;
    generalNotes?: string | null;
    createdAt: Date;
  }>,
  closings: Array<{
    businessDate: string;
    staffName: string;
    notes?: string | null;
    createdAt: Date;
  }>,
  limit = 12
) {
  return [
    ...reports.flatMap(report => [
      report.lowItemNotes?.trim()
        ? {
            type: "Low-item alert",
            businessDate: report.businessDate,
            staffName: report.staffName,
            detail: report.lowItemNotes,
            createdAt: report.createdAt,
          }
        : null,
      report.wasteNotes?.trim()
        ? {
            type: "Waste note",
            businessDate: report.businessDate,
            staffName: report.staffName,
            detail: report.wasteNotes,
            createdAt: report.createdAt,
          }
        : null,
      report.generalNotes?.trim()
        ? {
            type: "General note",
            businessDate: report.businessDate,
            staffName: report.staffName,
            detail: report.generalNotes,
            createdAt: report.createdAt,
          }
        : null,
    ]),
    ...closings.map(entry =>
      entry.notes?.trim()
        ? {
            type: "Closing note",
            businessDate: entry.businessDate,
            staffName: entry.staffName,
            detail: entry.notes,
            createdAt: entry.createdAt,
          }
        : null
    ),
  ]
    .filter(Boolean)
    .sort((a, b) => (b?.createdAt?.getTime?.() ?? 0) - (a?.createdAt?.getTime?.() ?? 0))
    .slice(0, limit);
}

export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _db = drizzle(process.env.DATABASE_URL);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) {
    throw new Error("User openId is required for upsert");
  }

  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot upsert user: database not available");
    return;
  }

  const values: InsertUser = { openId: user.openId };
  const updateSet: Record<string, unknown> = {};
  // Store assignment is a provisioning decision. It is used only on INSERT;
  // an upsert must never let a normal sign-in move an existing account.
  if (user.storeId !== undefined) {
    values.storeId = user.storeId;
  }
  const textFields = ["name", "email", "loginMethod"] as const;

  for (const field of textFields) {
    const value = user[field];
    if (value === undefined) continue;
    const normalized = value ?? null;
    values[field] = normalized;
    updateSet[field] = normalized;
  }

  if (user.lastSignedIn !== undefined) {
    values.lastSignedIn = user.lastSignedIn;
    updateSet.lastSignedIn = user.lastSignedIn;
  }
  if (user.role !== undefined) {
    values.role = user.role;
    updateSet.role = user.role;
  } else if (user.openId === ENV.ownerOpenId) {
    values.role = "admin";
    updateSet.role = "admin";
  }

  if (!values.lastSignedIn) {
    values.lastSignedIn = new Date();
  }
  if (Object.keys(updateSet).length === 0) {
    updateSet.lastSignedIn = new Date();
  }

  await db.insert(users).values(values).onDuplicateKeyUpdate({ set: updateSet });
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return undefined;
  }

  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);
  return result[0];
}

export async function getActiveStoreById(storeId: number) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const result = await db
    .select()
    .from(stores)
    .where(and(eq(stores.id, storeId), eq(stores.isActive, 1)))
    .limit(1);

  return result[0] ?? null;
}

/** Returns an existing user only when their server-assigned store is active. */
export async function getActiveUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get active user: database not available");
    return undefined;
  }

  const result = await db
    .select({ user: users })
    .from(users)
    .innerJoin(stores, eq(users.storeId, stores.id))
    .where(and(eq(users.openId, openId), eq(stores.isActive, 1)))
    .limit(1);

  return result[0]?.user;
}

/**
 * Resolves a credential to one active store. Machine keys are an indexed
 * SHA-256 lookup; staff passwords are verified against bounded scrypt rows.
 */
export async function resolveActiveStoreCredential(input: {
  credentialType: StoreCredentialType;
  secret: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const activeCredentialWhere = [
    eq(storeCredentials.credentialType, input.credentialType),
    isNull(storeCredentials.revokedAt),
    eq(stores.isActive, 1),
  ] as const;

  if (input.credentialType === "frigate") {
    const result = await db
      .select({ store: stores, credential: storeCredentials })
      .from(storeCredentials)
      .innerJoin(stores, eq(storeCredentials.storeId, stores.id))
      .where(and(...activeCredentialWhere, eq(storeCredentials.verifierFormat, "sha256_v1"), eq(storeCredentials.credentialVerifier, hashFrigateApiKey(input.secret))))
      .limit(1);
    return result[0] ?? null;
  }

  // A bounded scan prevents unbounded scrypt work if administrators retain
  // obsolete staff-password rows instead of revoking them.
  const candidates = await db
    .select({ store: stores, credential: storeCredentials })
    .from(storeCredentials)
    .innerJoin(stores, eq(storeCredentials.storeId, stores.id))
    .where(and(...activeCredentialWhere, eq(storeCredentials.verifierFormat, "scrypt_v1")))
    .limit(32);

  for (const candidate of candidates) {
    if (await verifyStaffPassword(input.secret, candidate.credential.credentialVerifier)) return candidate;
  }

  return null;
}

/** Server-side provisioning helper. It accepts only a persisted verifier. */
export async function createStoreCredential(input: {
  storeId: number;
  credentialType: StoreCredentialType;
  verifierFormat: StoreCredentialFormat;
  credentialVerifier: string;
  label?: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  if (input.verifierFormat !== credentialFormatFor(input.credentialType)) {
    throw new Error("Credential verifier format does not match credential type");
  }

  await db.insert(storeCredentials).values({
    storeId: requireStoreId(input.storeId),
    credentialType: input.credentialType,
    verifierFormat: input.verifierFormat,
    credentialVerifier: input.credentialVerifier,
    label: input.label ?? "",
  });
}

/** Revokes a credential without deleting audit history or its hash record. */
export async function revokeStoreCredential(input: { id: number; storeId: number }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await db
    .update(storeCredentials)
    .set({ revokedAt: new Date() })
    .where(and(eq(storeCredentials.id, input.id), eq(storeCredentials.storeId, input.storeId), isNull(storeCredentials.revokedAt)));
}

export async function createOpeningChecklist(input: InsertOpeningChecklist) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const storeId = requireStoreId(input.storeId);
  const values: InsertOpeningChecklist = {
    ...input,
    storeId,
    businessDate: normalizeDate(input.businessDate),
  };

  await db.delete(openingChecklists).where(and(eq(openingChecklists.storeId, storeId), eq(openingChecklists.businessDate, values.businessDate)));
  await db.insert(openingChecklists).values(values);
  return values;
}

export async function createClosingChecklist(input: InsertClosingChecklist) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const storeId = requireStoreId(input.storeId);
  const values: InsertClosingChecklist = {
    ...input,
    storeId,
    businessDate: normalizeDate(input.businessDate),
  };

  await db.delete(closingChecklists).where(and(eq(closingChecklists.storeId, storeId), eq(closingChecklists.businessDate, values.businessDate)));
  await db.insert(closingChecklists).values(values);
  return values;
}

export async function createEndOfDayReport(input: InsertEndOfDayReport) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const storeId = requireStoreId(input.storeId);
  const values: InsertEndOfDayReport = {
    ...input,
    storeId,
    businessDate: normalizeDate(input.businessDate),
  };

  await db.delete(endOfDayReports).where(and(eq(endOfDayReports.storeId, storeId), eq(endOfDayReports.businessDate, values.businessDate)));
  await db.insert(endOfDayReports).values(values);
  return values;
}

export async function updateSubmissionHistoryForm(input: {
  storeId: number;
  entryId: number;
  form: Record<string, unknown>;
  submittedByUserId: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const existingRows = await db.select().from(submissionHistoryEntries).where(and(eq(submissionHistoryEntries.id, input.entryId), eq(submissionHistoryEntries.storeId, input.storeId))).limit(1);
  const existingEntry = existingRows[0];
  if (!existingEntry) {
    throw new Error("Saved submission could not be found.");
  }

  const payload = safeParseJson<Record<string, unknown>>(existingEntry.payloadJson, {});
  const nextPayload = {
    ...payload,
    form: input.form,
  };
  const normalizedStaffName = typeof input.form.staffName === "string" && input.form.staffName.trim().length > 0
    ? input.form.staffName.trim()
    : existingEntry.staffName;

  if (existingEntry.submissionType === "opening") {
    const openingRows = await db
      .select()
      .from(openingChecklists)
      .where(and(eq(openingChecklists.storeId, input.storeId), eq(openingChecklists.businessDate, existingEntry.businessDate)))
      .orderBy(desc(openingChecklists.createdAt), desc(openingChecklists.id))
      .limit(1);
    const openingRow = openingRows[0];

    if (openingRow) {
      const responseJson = safeParseJson<Record<string, unknown>>(openingRow.responseJson ?? "{}", {});
      const currentStockCounts = isRecord(responseJson.stockCounts) ? responseJson.stockCounts : {};
      const nextStockCountsSource = isRecord(input.form.stockCounts) ? input.form.stockCounts : currentStockCounts;
      const nextStockCounts = {
        cups4oz: normalizeCount(nextStockCountsSource.cups4oz),
        cups8oz: normalizeCount(nextStockCountsSource.cups8oz),
        cupsPint: normalizeCount(nextStockCountsSource.cupsPint),
        cupsLiter: normalizeCount(nextStockCountsSource.cupsLiter),
        lids4oz: normalizeCount(nextStockCountsSource.lids4oz),
        lids8oz: normalizeCount(nextStockCountsSource.lids8oz),
        lidsPint: normalizeCount(nextStockCountsSource.lidsPint),
        lidsLiter: normalizeCount(nextStockCountsSource.lidsLiter),
        spoons: normalizeCount(nextStockCountsSource.spoons),
      };

      await db
        .update(openingChecklists)
        .set({
          staffName: normalizedStaffName,
          startingCash: toNumber(input.form.startingCash).toFixed(2),
          cashMatchesSystem: typeof input.form.cashCountedAndCorrect === "string" ? input.form.cashCountedAndCorrect : openingRow.cashMatchesSystem,
          storeReadyStatus: typeof input.form.storeReadyToOpen === "string" ? input.form.storeReadyToOpen : openingRow.storeReadyStatus,
          responseJson: JSON.stringify({
            ...responseJson,
            stockCounts: nextStockCounts,
          }),
          notes: typeof input.form.notes === "string" ? input.form.notes : openingRow.notes,
          submittedByUserId: input.submittedByUserId,
        })
        .where(and(eq(openingChecklists.id, openingRow.id), eq(openingChecklists.storeId, input.storeId)));
    }
  }

  if (existingEntry.submissionType === "closing") {
    const [closingRows, reportRows] = await Promise.all([
      db
        .select()
        .from(closingChecklists)
        .where(and(eq(closingChecklists.storeId, input.storeId), eq(closingChecklists.businessDate, existingEntry.businessDate)))
        .orderBy(desc(closingChecklists.createdAt), desc(closingChecklists.id))
        .limit(1),
      db
        .select()
        .from(endOfDayReports)
        .where(and(eq(endOfDayReports.storeId, input.storeId), eq(endOfDayReports.businessDate, existingEntry.businessDate)))
        .orderBy(desc(endOfDayReports.createdAt), desc(endOfDayReports.id))
        .limit(1),
    ]);

    const closingRow = closingRows[0];
    if (closingRow) {
      await db
        .update(closingChecklists)
        .set({
          staffName: normalizedStaffName,
          cashCounted: toNumber(input.form.cashCounted).toFixed(2),
          cashMatchesSystem: typeof input.form.cashMatchesSystem === "string" ? input.form.cashMatchesSystem : closingRow.cashMatchesSystem,
          notes: typeof input.form.notes === "string" ? input.form.notes : closingRow.notes,
          submittedByUserId: input.submittedByUserId,
        })
        .where(and(eq(closingChecklists.id, closingRow.id), eq(closingChecklists.storeId, input.storeId)));
    }

    const reportRow = reportRows[0];
    if (reportRow) {
      const cups4ozHere = normalizeCount(input.form.cups4ozHere);
      const cups4ozToGo = normalizeCount(input.form.cups4ozToGo);
      const cups8ozHere = normalizeCount(input.form.cups8ozHere);
      const cups8ozToGo = normalizeCount(input.form.cups8ozToGo);
      const cupsPintToGo = normalizeCount(input.form.cupsPintToGo ?? input.form.cupsPint);
      const cupsLiterToGo = normalizeCount(input.form.cupsLiterToGo ?? input.form.cupsLiter);

      await db
        .update(endOfDayReports)
        .set({
          staffName: normalizedStaffName,
          cups4oz: cups4ozHere + cups4ozToGo,
          cups4ozHere,
          cups4ozToGo,
          cups8oz: cups8ozHere + cups8ozToGo,
          cups8ozHere,
          cups8ozToGo,
          cupsPint: cupsPintToGo,
          cupsPintHere: 0,
          cupsPintToGo,
          cupsLiter: cupsLiterToGo,
          cupsLiterHere: 0,
          cupsLiterToGo,
          cashTotal: toNumber(input.form.cashTotal).toFixed(2),
          cardTotal: toNumber(input.form.cardTotal).toFixed(2),
          zelleTotal: toNumber(input.form.zelleTotal).toFixed(2),
          venmoTotal: toNumber(input.form.venmoTotal).toFixed(2),
          wasteNotes: typeof input.form.wasteNotes === "string" ? input.form.wasteNotes : reportRow.wasteNotes,
          lowItemNotes: typeof input.form.lowItemNotes === "string" ? input.form.lowItemNotes : reportRow.lowItemNotes,
          generalNotes: typeof input.form.generalNotes === "string" ? input.form.generalNotes : reportRow.generalNotes,
          submittedByUserId: input.submittedByUserId,
        })
        .where(and(eq(endOfDayReports.id, reportRow.id), eq(endOfDayReports.storeId, input.storeId)));
    }
  }

  await db
    .update(submissionHistoryEntries)
    .set({
      staffName: normalizedStaffName,
      payloadJson: JSON.stringify(nextPayload),
      submittedByUserId: input.submittedByUserId,
    })
    .where(and(eq(submissionHistoryEntries.id, existingEntry.id), eq(submissionHistoryEntries.storeId, input.storeId)));

  const updatedRows = await db.select().from(submissionHistoryEntries).where(and(eq(submissionHistoryEntries.id, existingEntry.id), eq(submissionHistoryEntries.storeId, input.storeId))).limit(1);
  return updatedRows[0] ?? existingEntry;
}

export async function listChecklistQuestions(checklistType: "opening" | "closing", storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const existing = await db
    .select()
    .from(checklistQuestions)
    .where(and(eq(checklistQuestions.storeId, storeId), eq(checklistQuestions.checklistType, checklistType)))
    .orderBy(checklistQuestions.displayOrder, checklistQuestions.id);

  if (existing.length > 0) {
    return existing.filter(item => item.isActive === 1 && !retiredChecklistPrompts.has(item.prompt));
  }

  const defaults = defaultChecklistQuestions.filter(item => item.checklistType === checklistType).map(item => ({ ...item, storeId }));
  if (defaults.length > 0) {
    await db.insert(checklistQuestions).values(defaults);
  }

  return db
    .select()
    .from(checklistQuestions)
    .where(and(eq(checklistQuestions.storeId, storeId), eq(checklistQuestions.checklistType, checklistType)))
    .orderBy(checklistQuestions.displayOrder, checklistQuestions.id);
}

export async function saveChecklistQuestion(input: {
  id?: number;
  storeId: number;
  checklistType: "opening" | "closing";
  sectionTitle: string;
  prompt: string;
  detailPrompt?: string;
  detailTrigger: "Yes" | "No" | "Never";
  displayOrder: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  if (input.id) {
    await db
      .update(checklistQuestions)
      .set({
        checklistType: input.checklistType,
        sectionTitle: input.sectionTitle,
        prompt: input.prompt,
        detailPrompt: input.detailPrompt ?? "",
        detailTrigger: input.detailTrigger,
        displayOrder: input.displayOrder,
        isActive: 1,
      })
      .where(and(eq(checklistQuestions.id, input.id), eq(checklistQuestions.storeId, input.storeId)));

    const updated = await db.select().from(checklistQuestions).where(and(eq(checklistQuestions.id, input.id), eq(checklistQuestions.storeId, input.storeId))).limit(1);
    return updated[0];
  }

  const result = await db.insert(checklistQuestions).values({
    storeId: input.storeId,
    checklistType: input.checklistType,
    sectionTitle: input.sectionTitle,
    prompt: input.prompt,
    detailPrompt: input.detailPrompt ?? "",
    detailTrigger: input.detailTrigger,
    displayOrder: input.displayOrder,
    isActive: 1,
  });

  const inserted = await db.select().from(checklistQuestions).where(and(eq(checklistQuestions.id, Number(result[0]?.insertId ?? 0)), eq(checklistQuestions.storeId, input.storeId))).limit(1);
  return inserted[0];
}

export async function removeChecklistQuestion(id: number, storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await db.update(checklistQuestions).set({ isActive: 0 }).where(and(eq(checklistQuestions.id, id), eq(checklistQuestions.storeId, storeId)));
  return { success: true } as const;
}

export async function listInventoryItems(storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await ensureInventorySeeded(storeId);

  const items = await db.select().from(inventoryItems).where(eq(inventoryItems.storeId, storeId)).orderBy(inventoryItems.department, inventoryItems.category, inventoryItems.itemName);
  return items.map(item => ({
    ...item,
    currentQuantity: toNumber(item.currentQuantity),
    parLevel: toNumber(item.parLevel),
    reorderQuantity: toNumber(item.reorderQuantity),
    costPerUnit: toNumber(item.costPerUnit),
    reorderNeeded: toNumber(item.currentQuantity) <= toNumber(item.parLevel),
  }));
}

export async function saveInventoryItem(input: {
  id?: number;
  storeId: number;
  department: string;
  category: string;
  itemName: string;
  unitType: string;
  packSize: string;
  costPerUnit: string;
  currentQuantity: string;
  parLevel: string;
  reorderQuantity: string;
  supplier?: string;
  supplierContact?: string;
  lastCountDate?: string;
  notes?: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const values = {
    storeId: input.storeId,
    department: input.department,
    category: input.category,
    itemName: input.itemName,
    unitType: input.unitType,
    packSize: input.packSize,
    costPerUnit: input.costPerUnit,
    currentQuantity: input.currentQuantity,
    parLevel: input.parLevel,
    reorderQuantity: input.reorderQuantity,
    supplier: input.supplier ?? "",
    supplierContact: input.supplierContact ?? "",
    lastCountDate: input.lastCountDate ?? "",
    notes: input.notes ?? "",
  };

  if (input.id) {
    await db.update(inventoryItems).set(values).where(and(eq(inventoryItems.id, input.id), eq(inventoryItems.storeId, input.storeId)));
    const updated = await db.select().from(inventoryItems).where(and(eq(inventoryItems.id, input.id), eq(inventoryItems.storeId, input.storeId))).limit(1);
    return updated[0];
  }

  const result = await db.insert(inventoryItems).values(values);
  const inserted = await db.select().from(inventoryItems).where(and(eq(inventoryItems.id, Number(result[0]?.insertId ?? 0)), eq(inventoryItems.storeId, input.storeId))).limit(1);
  return inserted[0];
}

export async function updateInventoryCount(input: {
  id: number;
  storeId: number;
  currentQuantity: string;
  notes?: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const existing = await db.select().from(inventoryItems).where(and(eq(inventoryItems.id, input.id), eq(inventoryItems.storeId, input.storeId))).limit(1);
  const current = existing[0];
  if (!current) {
    throw new Error("Inventory item not found");
  }

  await db
    .update(inventoryItems)
    .set({
      currentQuantity: input.currentQuantity,
      notes: input.notes ?? current.notes ?? "",
      lastCountDate: normalizeDate(),
    })
    .where(and(eq(inventoryItems.id, input.id), eq(inventoryItems.storeId, input.storeId)));

  const updated = await db.select().from(inventoryItems).where(and(eq(inventoryItems.id, input.id), eq(inventoryItems.storeId, input.storeId))).limit(1);
  return updated[0];
}

export async function getGelatoVolumeReadings(storeId: number, businessDate: string) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const rows = await db
    .select({ shiftType: gelatoVolumeReadings.shiftType, liters: gelatoVolumeReadings.liters })
    .from(gelatoVolumeReadings)
    .where(and(
      eq(gelatoVolumeReadings.storeId, requireStoreId(storeId)),
      eq(gelatoVolumeReadings.businessDate, businessDate),
    ));
  return {
    opening: rows.find(row => row.shiftType === "opening")?.liters ?? null,
    closing: rows.find(row => row.shiftType === "closing")?.liters ?? null,
  };
}

export async function saveGelatoVolumeReading(input: typeof gelatoVolumeReadings.$inferInsert) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await db.insert(gelatoVolumeReadings).values({
    storeId: requireStoreId(input.storeId),
    businessDate: input.businessDate,
    shiftType: input.shiftType,
    liters: input.liters,
    submittedByUserId: input.submittedByUserId,
  }).onDuplicateKeyUpdate({
    set: { liters: input.liters, submittedByUserId: input.submittedByUserId },
  });
}

export async function listReadyMadeGelatoWeights(businessDate?: string, storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const normalizedDate = normalizeDate(businessDate);
  const rows = await db
    .select()
    .from(readyMadeGelatoWeights)
    .where(and(eq(readyMadeGelatoWeights.storeId, storeId), eq(readyMadeGelatoWeights.businessDate, normalizedDate)))
    .orderBy(readyMadeGelatoWeights.flavor, readyMadeGelatoWeights.shiftType);

  const rowByFlavorShift = new Map(rows.map(row => [`${normalizeKey(row.flavor)}:${row.shiftType}`, row]));

  return getReadyMadeGelatoFlavorList(rows).map(flavor => {
    const flavorKey = normalizeKey(flavor);
    return {
      businessDate: normalizedDate,
      flavor,
      opening: calculateReadyMadeMeasurement(rowByFlavorShift.get(`${flavorKey}:opening`), "opening"),
      closing: calculateReadyMadeMeasurement(rowByFlavorShift.get(`${flavorKey}:closing`), "closing"),
    };
  });
}

export async function saveReadyMadeGelatoWeights(input: {
  businessDate?: string;
  shiftType: ReadyMadeShiftType;
  submittedByUserId: number;
  storeId: number;
  entries: Array<{
    flavor: string;
    smallPanCount: number;
    smallGrossWeightKg?: string;
    largePanCount: number;
    largeGrossWeightKg?: string;
    combinedGrossWeightKg?: string;
  }>;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const normalizedDate = normalizeDate(input.businessDate);
  const savedRows: Array<ReturnType<typeof calculateReadyMadeMeasurement>> = [];

  for (const entry of input.entries) {
    const flavor = entry.flavor.trim();
    if (!flavor) continue;

    const normalizedCombinedGrossWeightKg = toNumber(entry.combinedGrossWeightKg);
    const rawEntry = {
      businessDate: normalizedDate,
      flavor,
      shiftType: input.shiftType,
      smallPanCount: entry.smallPanCount,
      smallGrossWeightKg: entry.smallGrossWeightKg,
      largePanCount: entry.largePanCount,
      largeGrossWeightKg: entry.largeGrossWeightKg,
      combinedGrossWeightKg: normalizedCombinedGrossWeightKg > 0 ? normalizedCombinedGrossWeightKg : entry.combinedGrossWeightKg,
      submittedByUserId: input.submittedByUserId,
    };

    if (hasImpossibleReadyMadeGrossWeights(rawEntry)) {
      throw new Error(`${flavor} has an impossible pan weight for the selected pan setup. Please double-check the kilograms entered.`);
    }

    const calculated = calculateReadyMadeMeasurement(rawEntry, input.shiftType);

    const values: InsertReadyMadeGelatoWeight = {
      storeId: input.storeId,
      businessDate: normalizedDate,
      flavor,
      shiftType: input.shiftType,
      smallPanCount: calculated.smallPanCount,
      smallGrossWeightKg: calculated.smallGrossWeightKg.toFixed(2),
      largePanCount: calculated.largePanCount,
      largeGrossWeightKg: calculated.largeGrossWeightKg.toFixed(2),
      weightKg: calculated.netWeightKg.toFixed(2),
      submittedByUserId: input.submittedByUserId,
    };

    const existing = await db
      .select()
      .from(readyMadeGelatoWeights)
      .where(
        and(
          eq(readyMadeGelatoWeights.storeId, input.storeId),
          eq(readyMadeGelatoWeights.businessDate, normalizedDate),
          eq(readyMadeGelatoWeights.flavor, flavor),
          eq(readyMadeGelatoWeights.shiftType, input.shiftType)
        )
      )
      .limit(1);

    if (existing[0]) {
      await db.update(readyMadeGelatoWeights).set(values).where(and(eq(readyMadeGelatoWeights.id, existing[0].id), eq(readyMadeGelatoWeights.storeId, input.storeId)));
      savedRows.push({ ...calculated, id: existing[0].id });
      continue;
    }

    const result = await db.insert(readyMadeGelatoWeights).values(values);
    savedRows.push({ ...calculated, id: Number(result[0]?.insertId ?? 0) });
  }

  return savedRows;
}

export async function updateSubmissionHistoryGelato(input: {
  storeId: number;
  entryId: number;
  submittedByUserId: number;
  gelatoEntries: Array<{
    flavor: string;
    smallPanCount: number;
    smallGrossWeightKg?: string;
    largePanCount: number;
    largeGrossWeightKg?: string;
    combinedGrossWeightKg?: string;
  }>;
  gelatoEntryMode?: "manual" | "photo";
  analyzedPhotos?: Array<{
    fileName: string;
    imageUrl: string;
    imageKey?: string;
    flavor: string;
    smallPanCount: number;
    largePanCount: number;
    combinedGrossWeightKg: number;
    confidence: "high" | "medium" | "low";
    warning?: string;
  }>;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const existing = await db
    .select()
    .from(submissionHistoryEntries)
    .where(and(eq(submissionHistoryEntries.id, input.entryId), eq(submissionHistoryEntries.storeId, input.storeId)))
    .limit(1);

  const currentEntry = existing[0];
  if (!currentEntry) {
    throw new Error("Saved submission could not be found.");
  }

  const businessDate = normalizeDate(currentEntry.businessDate);
  const submissionType = currentEntry.submissionType as SubmissionHistoryType;
  const shiftType: ReadyMadeShiftType = submissionType === "closing" ? "closing" : "opening";
  const currentPayload = safeParseJson<Record<string, unknown>>(currentEntry.payloadJson, {});

  await db.delete(readyMadeGelatoWeights).where(
    and(
      eq(readyMadeGelatoWeights.storeId, input.storeId),
      eq(readyMadeGelatoWeights.businessDate, businessDate),
      eq(readyMadeGelatoWeights.shiftType, shiftType)
    )
  );

  const savedRows = await saveReadyMadeGelatoWeights({
    storeId: input.storeId,
    businessDate,
    shiftType,
    submittedByUserId: input.submittedByUserId,
    entries: input.gelatoEntries,
  });

  const nextPayload = {
    ...currentPayload,
    gelatoEntries: savedRows.map(row => ({
      flavor: row.flavor,
      smallPanCount: row.smallPanCount,
      smallGrossWeightKg: row.smallGrossWeightKg,
      largePanCount: row.largePanCount,
      largeGrossWeightKg: row.largeGrossWeightKg,
    })),
    gelatoEntryMode: input.gelatoEntryMode ?? currentPayload.gelatoEntryMode,
    analyzedPhotos: input.analyzedPhotos ?? currentPayload.analyzedPhotos,
  };

  await db.update(submissionHistoryEntries).set({
    payloadJson: JSON.stringify(nextPayload),
    submittedByUserId: input.submittedByUserId,
  }).where(and(eq(submissionHistoryEntries.id, input.entryId), eq(submissionHistoryEntries.storeId, input.storeId)));

  return {
    id: currentEntry.id,
    businessDate,
    submissionType,
    staffName: currentEntry.staffName,
    payload: nextPayload,
  };
}

export async function createSubmissionHistoryEntry(input: {
  businessDate?: string;
  submissionType: SubmissionHistoryType;
  staffName: string;
  submittedByUserId: number;
  storeId: number;
  payload: unknown;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const values: InsertSubmissionHistoryEntry = {
    storeId: input.storeId,
    businessDate: normalizeDate(input.businessDate),
    submissionType: input.submissionType,
    staffName: input.staffName.trim() || "Staff member",
    payloadJson: JSON.stringify(input.payload ?? {}),
    submittedByUserId: input.submittedByUserId,
  };

  await db.delete(submissionHistoryEntries).where(
    and(
      eq(submissionHistoryEntries.storeId, input.storeId),
      eq(submissionHistoryEntries.businessDate, values.businessDate),
      eq(submissionHistoryEntries.submissionType, values.submissionType)
    )
  );

  const result = await db.insert(submissionHistoryEntries).values(values);

  return {
    id: Number(result[0]?.insertId ?? 0),
    ...values,
    payload: input.payload ?? {},
  };
}

export async function listSubmissionHistoryEntries(businessDate?: string, storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const normalizedDate = normalizeDate(businessDate);
  const rows = await db
    .select()
    .from(submissionHistoryEntries)
    .where(and(eq(submissionHistoryEntries.storeId, storeId), eq(submissionHistoryEntries.storeId, storeId), eq(submissionHistoryEntries.businessDate, normalizedDate)))
    .orderBy(desc(submissionHistoryEntries.createdAt), desc(submissionHistoryEntries.id));

  return Promise.all(
    rows.map(async row => {
      const payload = safeParseJson<Record<string, unknown>>(row.payloadJson, {});
      const analyzedPhotos = Array.isArray(payload.analyzedPhotos)
        ? await Promise.all(
            payload.analyzedPhotos.map(async photo => {
              if (!photo || typeof photo !== "object") return photo;

              const imageKey = typeof (photo as { imageKey?: unknown }).imageKey === "string"
                ? (photo as { imageKey: string }).imageKey
                : "";

              if (!imageKey) return photo;

              try {
                return {
                  ...photo,
                  imageUrl: await storageGetSignedUrl(imageKey),
                };
              } catch {
                return photo;
              }
            })
          )
        : payload.analyzedPhotos;

      return {
        ...row,
        payload: {
          ...payload,
          analyzedPhotos,
        },
      };
    })
  );
}

export async function getSubmissionStatusForBusinessDate(businessDate?: string, storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const normalizedDate = normalizeDate(businessDate);
  const [openingRows, closingRows, inventoryRows, openingChecklistRows, closingChecklistRows, reportRows] = await Promise.all([
    db
      .select({ total: count() })
      .from(submissionHistoryEntries)
      .where(and(eq(submissionHistoryEntries.storeId, storeId), eq(submissionHistoryEntries.businessDate, normalizedDate), eq(submissionHistoryEntries.submissionType, "opening"))),
    db
      .select({ total: count() })
      .from(submissionHistoryEntries)
      .where(and(eq(submissionHistoryEntries.storeId, storeId), eq(submissionHistoryEntries.businessDate, normalizedDate), eq(submissionHistoryEntries.submissionType, "closing"))),
    db
      .select({ total: count() })
      .from(submissionHistoryEntries)
      .where(and(eq(submissionHistoryEntries.storeId, storeId), eq(submissionHistoryEntries.businessDate, normalizedDate), eq(submissionHistoryEntries.submissionType, "inventory"))),
    db.select({ total: count() }).from(openingChecklists).where(and(eq(openingChecklists.storeId, storeId), eq(openingChecklists.businessDate, normalizedDate))),
    db.select({ total: count() }).from(closingChecklists).where(and(eq(closingChecklists.storeId, storeId), eq(closingChecklists.businessDate, normalizedDate))),
    db.select({ total: count() }).from(endOfDayReports).where(and(eq(endOfDayReports.storeId, storeId), eq(endOfDayReports.businessDate, normalizedDate))),
  ]);

  const openingCount = Number(openingRows[0]?.total ?? 0) + Number(openingChecklistRows[0]?.total ?? 0);
  const closingCount = Number(closingRows[0]?.total ?? 0) + Number(closingChecklistRows[0]?.total ?? 0);
  const inventoryCount = Number(inventoryRows[0]?.total ?? 0) + Number(reportRows[0]?.total ?? 0);

  return {
    businessDate: normalizedDate,
    openingExists: openingCount > 0,
    closingExists: closingCount > 0,
    inventoryExists: inventoryCount > 0,
  } as const;
}

function normalizeStaffAttendanceRecord(row: typeof staffAttendance.$inferSelect): StaffAttendanceRecord {
  return {
    id: row.id,
    businessDate: row.businessDate,
    staffName: row.staffName as StaffAttendanceName,
    clockInAt: Number(row.clockInAt),
    clockOutAt: row.clockOutAt == null ? null : Number(row.clockOutAt),
    submittedByUserId: row.submittedByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getPacificBusinessDateAutoClockOutAt(businessDate: string) {
  return getBusinessDateTimeTimestamp(businessDate, `${AUTO_CLOCK_OUT_HOUR_PACIFIC}:00`);
}

export function getEffectiveAttendanceClockOutAt(record: Pick<StaffAttendanceRecord, "businessDate" | "clockInAt" | "clockOutAt">, referenceTime = Date.now()) {
  if (record.clockOutAt != null) {
    return Math.max(record.clockOutAt, record.clockInAt);
  }

  const forcedClockOutAt = Math.max(getPacificBusinessDateAutoClockOutAt(record.businessDate), record.clockInAt);
  if (referenceTime >= forcedClockOutAt) {
    return forcedClockOutAt;
  }

  return null;
}

async function forceClockOutExpiredOpenShifts(db: ReturnType<typeof drizzle>, referenceTime = Date.now(), storeId = 1) {
  const openRows = await db
    .select()
    .from(staffAttendance)
    .where(and(eq(staffAttendance.storeId, storeId), isNull(staffAttendance.clockOutAt)))
    .orderBy(desc(staffAttendance.clockInAt), desc(staffAttendance.id));

  for (const row of openRows) {
    const record = normalizeStaffAttendanceRecord(row);
    const forcedClockOutAt = getEffectiveAttendanceClockOutAt(record, referenceTime);
    if (forcedClockOutAt == null) continue;
    await db.update(staffAttendance).set({ clockOutAt: forcedClockOutAt }).where(and(eq(staffAttendance.id, record.id), eq(staffAttendance.storeId, storeId)));
  }
}

export function calculateAttendanceHours(record: Pick<StaffAttendanceRecord, "businessDate" | "clockInAt" | "clockOutAt">, referenceTime = Date.now()) {
  const end = getEffectiveAttendanceClockOutAt(record, referenceTime) ?? referenceTime;
  if (!Number.isFinite(record.clockInAt) || !Number.isFinite(end)) return 0;
  return roundTo(Math.max(0, end - record.clockInAt) / (1000 * 60 * 60), 2);
}

export async function clockInStaff(input: {
  storeId: number;
  staffName: StaffAttendanceName;
  submittedByUserId: number;
  clockInAt?: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await forceClockOutExpiredOpenShifts(db, Date.now(), input.storeId);
  const clockInAt = Number(input.clockInAt ?? Date.now());
  const openEntry = await db
    .select()
    .from(staffAttendance)
    .where(and(eq(staffAttendance.storeId, input.storeId), eq(staffAttendance.staffName, input.staffName), isNull(staffAttendance.clockOutAt)))
    .orderBy(desc(staffAttendance.clockInAt), desc(staffAttendance.id))
    .limit(1);

  if (openEntry[0]) {
    return normalizeStaffAttendanceRecord(openEntry[0]);
  }

  const values: InsertStaffAttendance = {
    storeId: input.storeId,
    businessDate: getPacificBusinessDate(new Date(clockInAt)),
    staffName: input.staffName,
    clockInAt,
    clockOutAt: null,
    submittedByUserId: input.submittedByUserId,
  };

  const result = await db.insert(staffAttendance).values(values);
  const inserted = await db
    .select()
    .from(staffAttendance)
    .where(and(eq(staffAttendance.id, Number(result[0]?.insertId ?? 0)), eq(staffAttendance.storeId, input.storeId)))
    .limit(1);

  if (!inserted[0]) {
    throw new Error("Clock-in record could not be created.");
  }

  return normalizeStaffAttendanceRecord(inserted[0]);
}

export async function clockOutStaff(input: {
  storeId: number;
  staffName: StaffAttendanceName;
  submittedByUserId?: number;
  clockOutAt?: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await forceClockOutExpiredOpenShifts(db, Number(input.clockOutAt ?? Date.now()), input.storeId);
  const clockOutAt = Number(input.clockOutAt ?? Date.now());
  const openEntry = await db
    .select()
    .from(staffAttendance)
    .where(and(eq(staffAttendance.storeId, input.storeId), eq(staffAttendance.staffName, input.staffName), isNull(staffAttendance.clockOutAt)))
    .orderBy(desc(staffAttendance.clockInAt), desc(staffAttendance.id))
    .limit(1);

  if (!openEntry[0]) {
    throw new Error(`${input.staffName} is not currently clocked in.`);
  }

  const openRecord = normalizeStaffAttendanceRecord(openEntry[0]);
  const resolvedClockOutAt = Math.max(clockOutAt, openRecord.clockInAt);

  await db.update(staffAttendance).set({ clockOutAt: resolvedClockOutAt }).where(and(eq(staffAttendance.id, openRecord.id), eq(staffAttendance.storeId, input.storeId)));

  return {
    ...openRecord,
    clockOutAt: resolvedClockOutAt,
  } satisfies StaffAttendanceRecord;
}

export async function saveAttendanceEntry(input: {
  storeId: number;
  entryId?: number;
  staffName: StaffAttendanceName;
  businessDate?: string;
  clockInAt: number;
  clockOutAt?: number | null;
  submittedByUserId: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await forceClockOutExpiredOpenShifts(db, Number(input.clockOutAt ?? input.clockInAt ?? Date.now()), input.storeId);
  const clockInAt = Number(input.clockInAt);
  if (!Number.isFinite(clockInAt)) {
    throw new Error("A valid clock-in time is required.");
  }

  const normalizedClockOutAt = normalizeOptionalTime(input.clockOutAt);
  const resolvedClockOutAt = normalizedClockOutAt == null ? null : Math.max(normalizedClockOutAt, clockInAt);
  const businessDate = normalizeDate(input.businessDate ?? getPacificBusinessDate(new Date(clockInAt)));

  if (input.entryId) {
    const existingRows = await db.select().from(staffAttendance).where(and(eq(staffAttendance.id, input.entryId), eq(staffAttendance.storeId, input.storeId))).limit(1);
    const existingRow = existingRows[0];
    if (!existingRow) {
      throw new Error("Attendance entry could not be found.");
    }

    await db
      .update(staffAttendance)
      .set({
        businessDate,
        staffName: input.staffName,
        clockInAt,
        clockOutAt: resolvedClockOutAt,
        submittedByUserId: input.submittedByUserId,
      })
      .where(and(eq(staffAttendance.id, existingRow.id), eq(staffAttendance.storeId, input.storeId)));

    const updatedRows = await db.select().from(staffAttendance).where(and(eq(staffAttendance.id, existingRow.id), eq(staffAttendance.storeId, input.storeId))).limit(1);
    if (!updatedRows[0]) {
      throw new Error("Attendance entry could not be updated.");
    }

    return normalizeStaffAttendanceRecord(updatedRows[0]);
  }

  const insertValues: InsertStaffAttendance = {
    storeId: input.storeId,
    businessDate,
    staffName: input.staffName,
    clockInAt,
    clockOutAt: resolvedClockOutAt,
    submittedByUserId: input.submittedByUserId,
  };
  const insertResult = await db.insert(staffAttendance).values(insertValues);
  const insertedRows = await db
    .select()
    .from(staffAttendance)
    .where(and(eq(staffAttendance.id, Number(insertResult[0]?.insertId ?? 0)), eq(staffAttendance.storeId, input.storeId)))
    .limit(1);

  if (!insertedRows[0]) {
    throw new Error("Attendance entry could not be created.");
  }

  return normalizeStaffAttendanceRecord(insertedRows[0]);
}

export async function getTodayAttendance(businessDate?: string, storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await forceClockOutExpiredOpenShifts(db, Date.now(), storeId);
  const normalizedDate = normalizeDate(businessDate);
  const rows = await db
    .select()
    .from(staffAttendance)
    .where(and(eq(staffAttendance.storeId, storeId), gte(staffAttendance.businessDate, normalizedDate), lte(staffAttendance.businessDate, normalizedDate)));
  const openRows = await db
    .select()
    .from(staffAttendance)
    .where(and(eq(staffAttendance.storeId, storeId), isNull(staffAttendance.clockOutAt)))
    .orderBy(desc(staffAttendance.clockInAt), desc(staffAttendance.id));

  const recordsById = new Map<number, StaffAttendanceRecord>();
  for (const row of [...rows, ...openRows]) {
    const record = normalizeStaffAttendanceRecord(row);
    recordsById.set(record.id, record);
  }

  const records = Array.from(recordsById.values()).sort((left, right) => right.clockInAt - left.clockInAt || right.id - left.id);

  return STAFF_ATTENDANCE_NAMES.map(staffName => {
    const staffRecords = records.filter(record => record.staffName === staffName);
    const todayEntries = staffRecords.filter(record => record.businessDate === normalizedDate);
    const activeEntry = staffRecords.find(record => record.clockOutAt == null) ?? null;

      return {
        staffName,
        isClockedIn: Boolean(activeEntry),
        activeEntry,
        latestEntry: staffRecords[0] ?? null,
        todayEntries,
        totalHoursToday: roundTo(todayEntries.reduce((sum, record) => sum + calculateAttendanceHours(record), 0), 2),
      } satisfies StaffAttendanceStatus;

  });
}

export async function getWeeklyAttendanceSummary(input?: {
  startDate?: string;
  endDate?: string;
  storeId?: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await forceClockOutExpiredOpenShifts(db, Date.now(), input?.storeId ?? 1);
  const storeId = input?.storeId ?? 1;
  const endDate = normalizeDate(input?.endDate);
  const startDate = normalizeDate(input?.startDate ?? getPacificSundayWeekStart(endDate));
  const rows = await db
    .select()
    .from(staffAttendance)
    .where(and(eq(staffAttendance.storeId, storeId), gte(staffAttendance.businessDate, startDate), lte(staffAttendance.businessDate, endDate)))
    .orderBy(desc(staffAttendance.businessDate), desc(staffAttendance.clockInAt), desc(staffAttendance.id));

  const normalizedRows = rows.map(normalizeStaffAttendanceRecord);

  return {
    startDate,
    endDate,
    staff: STAFF_ATTENDANCE_NAMES.map(staffName => {
      const staffRows = normalizedRows.filter(row => row.staffName === staffName);
      const groupedByDay = new Map<string, WeeklyAttendanceSummaryRow>();

      for (const row of staffRows) {
        const current = groupedByDay.get(row.businessDate) ?? {
          businessDate: row.businessDate,
          hours: 0,
          shiftCount: 0,
          openShiftCount: 0,
        };

        current.hours = roundTo(current.hours + calculateAttendanceHours(row), 2);
        current.shiftCount += 1;
        current.openShiftCount += row.clockOutAt == null ? 1 : 0;
        groupedByDay.set(row.businessDate, current);
      }

      const dailyHours = Array.from(groupedByDay.values()).sort((left, right) => left.businessDate.localeCompare(right.businessDate));

      return {
        staffName,
        weeklyHours: roundTo(dailyHours.reduce((sum, day) => sum + day.hours, 0), 2),
        totalShiftCount: staffRows.length,
        openShiftCount: staffRows.filter(row => row.clockOutAt == null).length,
        dailyHours,
      };
    }),
  } satisfies WeeklyAttendanceSummary;
}

export async function getAttendanceTimeBook(input?: {
  startDate?: string;
  endDate?: string;
  storeId?: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await forceClockOutExpiredOpenShifts(db, Date.now(), input?.storeId ?? 1);
  const storeId = input?.storeId ?? 1;
  const endDate = normalizeDate(input?.endDate);
  const startDate = normalizeDate(input?.startDate ?? getPacificSundayWeekStart(endDate));
  const rows = await db
    .select()
    .from(staffAttendance)
    .where(and(eq(staffAttendance.storeId, storeId), gte(staffAttendance.businessDate, startDate), lte(staffAttendance.businessDate, endDate)))
    .orderBy(desc(staffAttendance.businessDate), desc(staffAttendance.clockInAt), desc(staffAttendance.id));

  const normalizedRows = rows.map(normalizeStaffAttendanceRecord);
  const dailyTotals = new Map<string, { businessDate: string; totalHours: number; shiftCount: number; openShiftCount: number }>();

  const staff = STAFF_ATTENDANCE_NAMES.map(staffName => {
    const staffRows = normalizedRows.filter(row => row.staffName === staffName);
    const groupedByDay = new Map<string, TimeBookAttendanceDay>();

    for (const row of staffRows) {
      const hoursWorked = calculateAttendanceHours(row);
      const day = groupedByDay.get(row.businessDate) ?? {
        businessDate: row.businessDate,
        totalHours: 0,
        shiftCount: 0,
        openShiftCount: 0,
        entries: [],
      };

      day.entries.push({ ...row, hoursWorked });
      day.totalHours = roundTo(day.totalHours + hoursWorked, 2);
      day.shiftCount += 1;
      day.openShiftCount += row.clockOutAt == null ? 1 : 0;
      groupedByDay.set(row.businessDate, day);

      const dailyTotal = dailyTotals.get(row.businessDate) ?? {
        businessDate: row.businessDate,
        totalHours: 0,
        shiftCount: 0,
        openShiftCount: 0,
      };
      dailyTotal.totalHours = roundTo(dailyTotal.totalHours + hoursWorked, 2);
      dailyTotal.shiftCount += 1;
      dailyTotal.openShiftCount += row.clockOutAt == null ? 1 : 0;
      dailyTotals.set(row.businessDate, dailyTotal);
    }

    const dailyLogs = Array.from(groupedByDay.values())
      .map(day => ({
        ...day,
        entries: day.entries.sort((left, right) => left.clockInAt - right.clockInAt || left.id - right.id),
      }))
      .sort((left, right) => right.businessDate.localeCompare(left.businessDate));

    return {
      staffName,
      totalHours: roundTo(dailyLogs.reduce((sum, day) => sum + day.totalHours, 0), 2),
      totalShiftCount: staffRows.length,
      openShiftCount: staffRows.filter(row => row.clockOutAt == null).length,
      dailyLogs,
    };
  });

  const orderedDailyTotals = Array.from(dailyTotals.values()).sort((left, right) => left.businessDate.localeCompare(right.businessDate));

  return {
    startDate,
    endDate,
    totalHours: roundTo(orderedDailyTotals.reduce((sum, day) => sum + day.totalHours, 0), 2),
    totalShiftCount: orderedDailyTotals.reduce((sum, day) => sum + day.shiftCount, 0),
    openShiftCount: orderedDailyTotals.reduce((sum, day) => sum + day.openShiftCount, 0),
    dailyTotals: orderedDailyTotals,
    staff,
  } satisfies TimeBookAttendanceSummary;
}

export function buildRecipeCostSummaries(
  recipeRows: Array<{ id: number; name: string; batchYieldOunces: string | number | null; notes?: string | null; processSteps?: string | null }>,
  ingredientRows: Array<{ id: number; recipeId: number; ingredientName: string; quantity: string | number | null; unitType: string; inventoryItemId?: number | null; costPerUnit?: string | number | null; totalCost?: string | number | null; processSteps?: string | null }>,
  inventoryRows: Array<{ id: number; itemName: string; unitType: string; costPerUnit: string | number; currentQuantity?: string | number | null; parLevel?: string | number | null; reorderQuantity?: string | number | null }>,
) {
  return recipeRows.map(recipe => {
    const ingredients = ingredientRows
      .filter(item => item.recipeId === recipe.id)
      .map(item => {
        const matchedInventoryItem = findInventoryMatchByName(item.ingredientName, inventoryRows);
        const recipeUnit = normalizeUnit(item.unitType);
        const inventoryUnit = normalizeUnit(matchedInventoryItem?.unitType);
        const canUseInventoryCost = Boolean(matchedInventoryItem) && recipeUnit !== "" && recipeUnit === inventoryUnit;
        const inventoryCostPerUnit = canUseInventoryCost ? toNumber(matchedInventoryItem?.costPerUnit) : 0;
        const recipeCostPerUnit = toNumber(item.costPerUnit);
        const resolvedCostPerUnit = inventoryCostPerUnit > 0
          ? inventoryCostPerUnit
          : recipeCostPerUnit;
        const calculatedTotalCost = resolvedCostPerUnit > 0
          ? toNumber(item.quantity) * resolvedCostPerUnit
          : toNumber(item.totalCost);
        const costSource = inventoryCostPerUnit > 0
          ? "inventory"
          : recipeCostPerUnit > 0
            ? "recipe"
            : "missing";

        return {
          id: item.id,
          ingredientName: item.ingredientName,
          quantity: toNumber(item.quantity),
          unitType: item.unitType,
          inventoryItemId: matchedInventoryItem?.id ?? item.inventoryItemId ?? null,
          inventoryItemName: matchedInventoryItem?.itemName ?? null,
          matchedInventoryUnit: matchedInventoryItem?.unitType ?? null,
          costPerUnit: resolvedCostPerUnit,
          totalCost: calculatedTotalCost,
          costSource,
          processSteps: item.processSteps ?? "",
        };
      });

    const batchCost = ingredients.reduce((sum, item) => sum + item.totalCost, 0);
    const batchYieldOunces = toNumber(recipe.batchYieldOunces);

    return {
      id: recipe.id,
      name: recipe.name,
      batchYieldOunces,
      batchCost,
      costPerOunce: batchYieldOunces > 0 ? batchCost / batchYieldOunces : null,
      notes: recipe.notes ?? "",
      processSteps: recipe.processSteps ?? "",
      ingredients,
      missingCostCount: ingredients.filter(item => item.costSource === "missing").length,
    };
  });
}

export async function listRecipesWithCosts(storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await ensureInventorySeeded(storeId);
  await ensureRecipesSeeded(storeId);

  const [recipeRows, ingredientRows, inventoryRows] = await Promise.all([
    db.select().from(recipes).where(eq(recipes.storeId, storeId)).orderBy(recipes.name),
    db.select().from(recipeIngredients).where(eq(recipeIngredients.storeId, storeId)).orderBy(recipeIngredients.recipeId, recipeIngredients.sortOrder, recipeIngredients.id),
    db.select().from(inventoryItems).where(eq(inventoryItems.storeId, storeId)),
  ]);

  return buildRecipeCostSummaries(recipeRows, ingredientRows, inventoryRows);
}

export async function getDailyOperationsSnapshot(businessDate?: string, storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const normalizedDate = normalizeDate(businessDate);
  const [openingEntries, closingEntries, reports, gelatoRows, inventoryRows] = await Promise.all([
    db.select().from(openingChecklists).where(and(eq(openingChecklists.storeId, storeId), eq(openingChecklists.businessDate, normalizedDate))).orderBy(desc(openingChecklists.createdAt)),
    db.select().from(closingChecklists).where(and(eq(closingChecklists.storeId, storeId), eq(closingChecklists.businessDate, normalizedDate))).orderBy(desc(closingChecklists.createdAt)),
    db.select().from(endOfDayReports).where(and(eq(endOfDayReports.storeId, storeId), eq(endOfDayReports.businessDate, normalizedDate))).orderBy(desc(endOfDayReports.createdAt)),
    db.select().from(readyMadeGelatoWeights).where(and(eq(readyMadeGelatoWeights.storeId, storeId), eq(readyMadeGelatoWeights.businessDate, normalizedDate))).orderBy(readyMadeGelatoWeights.flavor, readyMadeGelatoWeights.shiftType),
    db.select().from(inventoryItems).where(eq(inventoryItems.storeId, storeId)),
  ]);

  const frigateCounts = await getFrigateCupCountForDate(normalizedDate, "handoff", storeId);
  return {
    ...buildDailySnapshot(openingEntries, closingEntries, reports, gelatoRows, inventoryRows, normalizedDate),
    frigateCounts,
  };
}

export async function getSalesTrend(days = 28, storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const reports = await db.select().from(endOfDayReports).where(eq(endOfDayReports.storeId, storeId)).orderBy(endOfDayReports.businessDate, endOfDayReports.createdAt);
  const perDay = new Map<string, { businessDate: string; totalSales: number }>();

  for (const report of reports) {
    const totalSales = toNumber(report.cashTotal) + toNumber(report.cardTotal) + toNumber(report.zelleTotal) + toNumber(report.venmoTotal);
    const current = perDay.get(report.businessDate) ?? { businessDate: report.businessDate, totalSales: 0 };
    current.totalSales += totalSales;
    perDay.set(report.businessDate, current);
  }

  return Array.from(perDay.values()).slice(-days);
}

export async function getWeekOverWeekSales(storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const reports = await db.select().from(endOfDayReports).where(eq(endOfDayReports.storeId, storeId)).orderBy(endOfDayReports.businessDate);
  return buildWeekOverWeekSeries(reports);
}

export async function getInventoryAlerts(storeId = 1) {
  const items = await listInventoryItems(storeId);
  return items
    .filter(item => item.reorderNeeded)
    .map(item => ({
      id: item.id,
      department: item.department,
      category: item.category,
      itemName: item.itemName,
      unitType: item.unitType,
      packSize: item.packSize,
      currentQuantity: item.currentQuantity,
      parLevel: item.parLevel,
      reorderQuantity: item.reorderQuantity,
      reorderAmount: Math.max(item.reorderQuantity || item.parLevel - item.currentQuantity, 0),
      supplier: item.supplier,
      supplierContact: item.supplierContact,
      notes: item.notes ?? "",
    }));
}

export async function getRecentNotes(limit = 12, storeId = 1) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const [reports, closings] = await Promise.all([
    db.select().from(endOfDayReports).where(eq(endOfDayReports.storeId, storeId)).orderBy(desc(endOfDayReports.createdAt)).limit(50),
    db.select().from(closingChecklists).where(eq(closingChecklists.storeId, storeId)).orderBy(desc(closingChecklists.createdAt)).limit(50),
  ]);

  return buildRecentNotesFeed(reports, closings, limit);
}
export async function upsertFrigateCupCount(input: {
  businessDate: string;
  cameraName: string;
  cupsDetected: number;
  peopleEntries: number;
  sourceDetail?: string;
  sourceEventId: string;
  sourceEventAt: Date;
  storeId: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const businessDate = input.businessDate;

  const existing = await getFrigateCupCountForDate(businessDate, input.cameraName, input.storeId);
  const disposition = compareFrigateEventOrder(
    existing ? { sourceEventId: existing.sourceEventId, sourceEventAt: existing.sourceEventAt } : null,
    { sourceEventId: input.sourceEventId, sourceEventAt: input.sourceEventAt },
  );
  if (disposition === "stale") return { success: true, disposition };

  const incomingIsNewer = sql`VALUES(\`sourceEventAt\`) > \`sourceEventAt\``;

  // Contract: payloads are absolute snapshots, not deltas. A correction may
  // lower a count, so source time (not MAX(cupsDetected)) decides ordering.
  // The scoped unique index makes an exact retry update the same tuple.
  await db
    .insert(frigateCupCounts)
    .values({
      storeId: input.storeId,
      businessDate,
      cameraName: input.cameraName,
      cupsDetected: input.cupsDetected,
      peopleEntries: input.peopleEntries,
      sourceDetail: input.sourceDetail ?? "",
      sourceEventId: input.sourceEventId,
      sourceEventAt: input.sourceEventAt,
    })
    .onDuplicateKeyUpdate({
      set: {
        cupsDetected: sql`IF(${incomingIsNewer}, VALUES(\`cupsDetected\`), \`cupsDetected\`)`,
        peopleEntries: sql`IF(${incomingIsNewer}, VALUES(\`peopleEntries\`), \`peopleEntries\`)`,
        sourceDetail: sql`IF(${incomingIsNewer}, VALUES(\`sourceDetail\`), \`sourceDetail\`)`,
        sourceEventId: sql`IF(${incomingIsNewer}, VALUES(\`sourceEventId\`), \`sourceEventId\`)`,
        sourceEventAt: sql`IF(${incomingIsNewer}, VALUES(\`sourceEventAt\`), \`sourceEventAt\`)`,
        receivedAt: sql`IF(${incomingIsNewer}, VALUES(\`receivedAt\`), \`receivedAt\`)`,
      },
    });

  const current = await getFrigateCupCountForDate(businessDate, input.cameraName, input.storeId);
  return {
    success: true,
    disposition: current?.sourceEventId === input.sourceEventId ? disposition : "stale",
  };
}

/** Admin recovery is insert-or-verify only: it cannot overwrite an existing
 * daily count, including during a concurrent automatic push. */
export async function importReviewedFrigateCupCount(input: Parameters<typeof upsertFrigateCupCount>[0]) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  requireStoreId(input.storeId);
  await db.insert(frigateCupCounts).values(input).onDuplicateKeyUpdate({ set: { id: sql`\`id\`` } });
  const current = await getFrigateCupCountForDate(input.businessDate, input.cameraName, input.storeId);
  if (!current || current.sourceEventId !== input.sourceEventId
    || current.cupsDetected !== input.cupsDetected
    || current.sourceEventAt?.getTime() !== input.sourceEventAt.getTime()) {
    return null;
  }
  return current;
}

export async function getFrigateCupCountForDate(businessDate: string, cameraName = "handoff", storeId = 1) {
  const db = await getDb();
  if (!db) return null;

  const rows = await db.select()
    .from(frigateCupCounts)
    .where(
      and(
        eq(frigateCupCounts.storeId, storeId),
        eq(frigateCupCounts.businessDate, businessDate),
        eq(frigateCupCounts.cameraName, cameraName)
      )
    )
    .limit(1);

  return rows[0] ?? null;
}

/** Read-only helper for the dashboard's automatic landing-date fallback. */
export async function getLatestHandoffCameraEvidenceDate(storeId: number) {
  const db = await getDb();
  if (!db) return null;
  requireStoreId(storeId);

  const rows = await db.select({ businessDate: frigateCupCounts.businessDate })
    .from(frigateCupCounts)
    .where(and(eq(frigateCupCounts.storeId, storeId), eq(frigateCupCounts.cameraName, "handoff")))
    .orderBy(desc(frigateCupCounts.businessDate), desc(frigateCupCounts.id))
    .limit(1);

  return rows[0]?.businessDate ?? null;
}

export async function getActiveHandoffCameraZone(input: { storeId: number; cameraName: string }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const [zone] = await db
    .select()
    .from(frigateCameraZones)
    .where(and(
      eq(frigateCameraZones.storeId, requireStoreId(input.storeId)),
      eq(frigateCameraZones.cameraName, input.cameraName),
      eq(frigateCameraZones.zoneName, "handoff_zone"),
      eq(frigateCameraZones.isActive, 1),
    ))
    .limit(1);
  return zone ?? null;
}

type HandoffVisualStoredStatus = HandoffVisualStatus;

function handoffVisualPublicRow(row: typeof frigateHandoffVisualEvents.$inferSelect) {
  const parsed = parseCupReviewNotes(row.reviewNotes);
  return {
    ...row,
    reviewNotes: parsed.notes,
    cupDescriptions: parseCupReviewNotes(row.reviewNotes).annotation ? describeCameraCups(row) : parseAutoCupSizes(row.analysisEvidenceJson)?.status === "completed" && parseAutoCupSizes(row.analysisEvidenceJson)?.imageSha256 === row.imageSha256 ? automaticDescriptionView(parseAutoCupSizes(row.analysisEvidenceJson)!) : describeCameraCups(row),
    autoCupSizeAssessment: parseAutoCupSizes(row.analysisEvidenceJson),
    cupDescriptionRevision: cupDescriptionRevision(row.reviewNotes),
    cupDescriptionsUpdatedAt: parsed.annotation?.updatedAt ?? null,
    cupDescriptionsMalformed: parsed.malformed,
    imageUrl: row.imageKey ? `/manus-storage/${row.imageKey}` : null,
    automaticValidation: nativeAutomaticValidationView(row),
    inboxProcessing: nativeInboxProcessingView(row),
  };
}

/** Read-only native receipt lookup; tenant and original capture identity are mandatory. */
export async function getHandoffVisualEventByCapture(input:{storeId:number;businessDate:string;cameraName:string;cupEventId:string}){
 const db=await getDb();if(!db)throw Error("Database not available");
 const rows=await db.select().from(frigateHandoffVisualEvents).where(and(
  eq(frigateHandoffVisualEvents.storeId,requireStoreId(input.storeId)),eq(frigateHandoffVisualEvents.businessDate,input.businessDate),
  eq(frigateHandoffVisualEvents.cameraName,input.cameraName),eq(frigateHandoffVisualEvents.cupEventId,input.cupEventId))).limit(1);
 return rows[0]??null;
}

export async function getHandoffVisualEventById(input: { id: number; storeId: number }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const rows = await db
    .select()
    .from(frigateHandoffVisualEvents)
    .where(and(
      eq(frigateHandoffVisualEvents.id, input.id),
      eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
    ))
    .limit(1);

  return rows[0] ?? null;
}

/**
 * Creates the durable queue record before image storage or vision processing.
 * The scoped unique key prevents a replay from creating a second review item.
 */
export async function reserveHandoffVisualEvent(input: {
  storeId: number;
  businessDate: string;
  cameraName: string;
  cupEventId: string;
  capturedAt: Date;
  imageSha256: string;
  captureMetadataJson: string;
  zoneId?: number;
  zoneGeometryVersion?: number;
  zoneGeometryJson?: string;
  evidenceOrigin?: "verified_snapshot" | "recording_extracted_frame";
  sourceDetail?: string;
  requiredSourceDetail?: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const storeId = requireStoreId(input.storeId);
  if (isNativeLocalEvidenceSource(input.sourceDetail) && input.requiredSourceDetail !== input.sourceDetail) throw Error("native_evidence_source_conflict");
  if(input.requiredSourceDetail!==undefined && input.requiredSourceDetail!==input.sourceDetail)throw Error("native_evidence_source_conflict");

  const where = and(
    eq(frigateHandoffVisualEvents.storeId, storeId),
    eq(frigateHandoffVisualEvents.cameraName, input.cameraName),
    eq(frigateHandoffVisualEvents.cupEventId, input.cupEventId),
  );
  const existing = await db.select().from(frigateHandoffVisualEvents).where(where).limit(1);
  if (existing[0]) {
    if (isNativeLocalEvidenceSource(existing[0].sourceDetail) && input.requiredSourceDetail !== existing[0].sourceDetail) throw Error("native evidence requires the native evidence route");
    if(input.requiredSourceDetail!==undefined && existing[0].sourceDetail!==input.requiredSourceDetail)throw Error("native_evidence_source_conflict");
    if (existing[0].evidenceOrigin !== (input.evidenceOrigin ?? "verified_snapshot")) {
      throw new Error("cup_event_id is already reserved for a different evidence origin");
    }
    return { event: existing[0], created: false };
  }

  try {
    await db.insert(frigateHandoffVisualEvents).values({
      storeId,
      businessDate: input.businessDate,
      cameraName: input.cameraName,
      cupEventId: input.cupEventId,
      capturedAt: input.capturedAt,
      imageSha256: input.imageSha256,
      captureMetadataJson: input.captureMetadataJson,
      zoneId: input.zoneId ?? null,
      zoneGeometryVersion: input.zoneGeometryVersion ?? null,
      zoneGeometryJson: input.zoneGeometryJson ?? null,
      evidenceOrigin: input.evidenceOrigin ?? "verified_snapshot",
      sourceDetail: input.sourceDetail ?? "",
      analysisStatus: "pending_review",
      imageMimeType: "application/octet-stream",
    });
  } catch (error) {
    // The unique key is the concurrency boundary when two sender retries race.
    const concurrent = await db.select().from(frigateHandoffVisualEvents).where(where).limit(1);
    if (concurrent[0]) {
      if (isNativeLocalEvidenceSource(concurrent[0].sourceDetail) && input.requiredSourceDetail !== concurrent[0].sourceDetail) throw Error("native evidence requires the native evidence route");
      if(input.requiredSourceDetail!==undefined && concurrent[0].sourceDetail!==input.requiredSourceDetail)throw Error("native_evidence_source_conflict");
      if (concurrent[0].evidenceOrigin !== (input.evidenceOrigin ?? "verified_snapshot")) {
        throw new Error("cup_event_id is already reserved for a different evidence origin");
      }
      return { event: concurrent[0], created: false };
    }
    throw error;
  }

  const created = await db.select().from(frigateHandoffVisualEvents).where(where).limit(1);
  if (!created[0]) throw new Error("Unable to reserve handoff visual event");
  return { event: created[0], created: true };
}

/**
 * Persists only a server-built local proof. This is deliberately separate from
 * the generic visual-analysis finalizer: no caller can manufacture an
 * native approved_by_ai row, and manager review fields are never part of this
 * CAS. Legacy cloud finalization remains on its existing path unchanged.
 */
export async function finalizeLocalCupEvidence(input: {
  id: number;
  storeId: number;
  sourceDetail: string;
  imageSha256: string;
  proof: NativeAutomaticValidationProof;
  expectedRow: typeof frigateHandoffVisualEvents.$inferSelect;
  timeZone: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const storeId = requireStoreId(input.storeId);
  if (!isNativeLocalEvidenceSource(input.sourceDetail)) throw new Error("native_evidence_source_conflict");
  const proof = parseNativeAutomaticValidationProof(input.proof);
  if (proof.sourceDetail !== input.sourceDetail || proof.imageSha256 !== input.imageSha256 || proof.analysisModel !== NATIVE_LOCAL_PROOF_MODEL) {
    throw new Error("native_evidence_proof_binding_mismatch");
  }
  const expectedFingerprint = nativeRebindRowFingerprint(input.expectedRow);
  function validatePinnedProof(observation: LocalObservation) {
    const reconstructed = buildNativeAutomaticValidationProof(observation, input.expectedRow,
      input.timeZone, new Date(proof.validatedAt));
    const { ledgerVersionBinding: _priorBinding, historicalZoneRebindAudit: priorAudit, ...semanticProof } = proof;
    const { historicalZoneRebindAudit: reconstructedAudit, ...reconstructedSemanticProof } = reconstructed;
    // Legacy internal proofs may omit the optional server-owned SQL audit. Its
    // omission cannot reject an otherwise exact CV proof, but a present divergent
    // audit is never accepted. The locked row below remains the audit authority.
    if (JSON.stringify(reconstructedSemanticProof) !== JSON.stringify(semanticProof)) throw Error("native_evidence_stale_ledger_proof");
    if (priorAudit && JSON.stringify(priorAudit) !== JSON.stringify(reconstructedAudit)) throw Error("native_evidence_audit_conflict");
    return reconstructed;
  }
  // A known ineligible or stale SQL row must not create a permanent object hold.
  // This read is a preflight only; the locked transaction below repeats every
  // guard because a manager/worker can still win a race after this read.
  const [ready] = await db.select().from(frigateHandoffVisualEvents).where(and(
    eq(frigateHandoffVisualEvents.id, input.id), eq(frigateHandoffVisualEvents.storeId, storeId))).limit(1);
  if (!ready) throw Error("native_evidence_stale_sql_row");
  const durableReplay = ready.analysisAttempts === 1 && ready.analysisModel === NATIVE_LOCAL_PROOF_MODEL
    && ["approved_by_ai", "approved_by_manager", "discarded_by_manager"].includes(ready.analysisStatus);
  if (!durableReplay && nativeRebindRowFingerprint(ready) !== expectedFingerprint) throw Error("native_evidence_stale_sql_row");
  if (ready.sourceDetail !== input.sourceDetail || ready.imageSha256 !== input.imageSha256
      || ready.businessDate !== proof.businessDate || ready.cupEventId !== proof.sourceEventId
      || !ready.imageKey || ready.imageKey !== proof.imageKey) throw Error("native_evidence_proof_binding_mismatch");
  if (!durableReplay && (ready.analysisStatus !== "pending_review" || ready.analysisAttempts !== 0
      || ready.reviewedAt !== null || ready.reviewedByUserId !== null
      || (ready.analysisLeaseToken !== null && ready.analysisLeaseToken !== "")
      || (ready.analysisLeaseUntil && ready.analysisLeaseUntil > new Date()))) throw Error("native_evidence_finalization_not_ready");
  // Every native finalization entry point comes through this function. A proof
  // already read in JS is not authority: reserve the same object and reconstruct
  // it from the pinned observation before taking the SQL lock. No nested fence.
  const result = await runWithNativeLedgerObjectFence(new PlatformLocalLedgerStore(), {
    storeId, deviceId: proof.deviceId, businessDate: proof.businessDate,
    observationId: proof.observationId, eventId: input.id,
    purpose: "native_evidence_finalize", timeZone: input.timeZone,
    operationSha256: hashText(JSON.stringify([storeId, input.id, input.sourceDetail,
      input.imageSha256, expectedFingerprint, proof])),
  }, async handle => {
  const reconstructed = validatePinnedProof(handle.observation);
  const fencedProof = parseNativeAutomaticValidationProof({ ...reconstructed, ledgerVersionBinding: handle.auditBinding });
  const transactionRow = await db.transaction(async tx => {
    const where = and(eq(frigateHandoffVisualEvents.id, input.id), eq(frigateHandoffVisualEvents.storeId, storeId));
    const [current] = await tx.select().from(frigateHandoffVisualEvents).where(where).limit(1).for("update");
    if (!current) throw new Error("Handoff visual event was not found in this store");
    await assertNativeLedgerFenceStillOwned(handle);
    if (current.sourceDetail !== input.sourceDetail || current.imageSha256 !== input.imageSha256) throw Error("native_evidence_identity_mismatch");
    // Server-owned audit is reread and bound to the current immutable capture
    // and exact snapshot. Strict proof schema accepts this one optional field,
    // never arbitrary client metadata. Old proofs without audit remain valid.
    const audit = readNativeHistoricalZoneAudit(current);
    if (proof.historicalZoneRebindAudit && JSON.stringify(proof.historicalZoneRebindAudit) !== JSON.stringify(audit)) throw Error("native_evidence_audit_conflict");
    const persistedProof = parseNativeAutomaticValidationProof({ ...fencedProof, ...(audit ? { historicalZoneRebindAudit: audit } : {}) });
    const proofJson = JSON.stringify(persistedProof);
    if (current.analysisAttempts === 1 && current.analysisModel === NATIVE_LOCAL_PROOF_MODEL
        && ["approved_by_ai", "approved_by_manager", "discarded_by_manager"].includes(current.analysisStatus)) {
      // A fresh fence has a fresh UUID; it must never replace the binding that
      // authorized the already committed proof. Revalidate both the durable
      // proof and current immutable row against the newly pinned observation.
      const durable = parseNativeAutomaticValidationProof(JSON.parse(current.analysisEvidenceJson ?? "null"));
      const currentProof = buildNativeAutomaticValidationProof(handle.observation, current,
        input.timeZone, new Date(durable.validatedAt));
      const semanticJson = (value: NativeAutomaticValidationProof) => {
        const { ledgerVersionBinding: _binding, ...semantic } = value;
        return JSON.stringify(semantic);
      };
      if (semanticJson(durable) === semanticJson(currentProof)
          && semanticJson(durable) === semanticJson({ ...persistedProof, validatedAt: durable.validatedAt })) return current;
      return null;
    }
    if (current.analysisStatus !== "pending_review" || current.analysisAttempts !== 0 || current.reviewedAt !== null || current.reviewedByUserId !== null) return null;
    if ((current.analysisLeaseToken !== null && current.analysisLeaseToken !== "") || (current.analysisLeaseUntil && current.analysisLeaseUntil > new Date())) return null;
    // Includes original capture/image identity, snapshot, audit, descriptions,
    // both review markers, all analysis/retry/lease state and timestamps. A
    // rebind/review/attach change after proof construction rejects finalization.
    if (nativeRebindRowFingerprint(current) !== expectedFingerprint) return null;
    if (!current.imageKey || current.imageKey !== proof.imageKey || current.businessDate !== proof.businessDate
        || current.cupEventId !== proof.sourceEventId || current.storeId !== input.expectedRow.storeId
        || current.id !== input.expectedRow.id) throw Error("native_evidence_proof_binding_mismatch");
    const [changed] = await tx.update(frigateHandoffVisualEvents).set({
      analysisStatus: "approved_by_ai", analysisModel: NATIVE_LOCAL_PROOF_MODEL, analysisEvidenceJson: proofJson,
      analysisAttempts: 1, nextRetryAt: null, analysisLeaseUntil: null, analysisLeaseToken: null, lastAnalysisError: null,
    }).where(and(where, eq(frigateHandoffVisualEvents.analysisStatus, "pending_review"),
      eq(frigateHandoffVisualEvents.analysisAttempts, 0), isNull(frigateHandoffVisualEvents.reviewedAt),
      isNull(frigateHandoffVisualEvents.reviewedByUserId), isNotNull(frigateHandoffVisualEvents.imageKey)));
    if (changed.affectedRows !== 1) throw Error("native_evidence_finalization_conflict");
    const [saved] = await tx.select().from(frigateHandoffVisualEvents).where(where).limit(1);
    if (!saved || saved.analysisEvidenceJson !== proofJson || saved.analysisAttempts !== 1 || saved.analysisModel !== NATIVE_LOCAL_PROOF_MODEL
        || JSON.stringify(readNativeHistoricalZoneAudit(saved)) !== JSON.stringify(audit)) throw Error("native_evidence_finalization_readback_conflict");
    return saved;
  });
  // Keep the object fenced through COMMIT acknowledgement and an independent
  // SQL read. A rejected/uncertain SQL promise never releases the object.
  const [committed] = await db.select().from(frigateHandoffVisualEvents).where(and(
    eq(frigateHandoffVisualEvents.id, input.id), eq(frigateHandoffVisualEvents.storeId, storeId))).limit(1);
  if (!committed || (transactionRow && nativeRebindRowFingerprint(committed) !== nativeRebindRowFingerprint(transactionRow)))
    throw Error("native_evidence_post_commit_readback_conflict");
  return { rowFingerprint: nativeRebindRowFingerprint(committed), row: transactionRow };
  }, validatePinnedProof);
  // A concurrent review/lease can make the transaction intentionally return
  // null. Never lose a retained fence just because no approval was written.
  if (!result.row && result.objectFence.state === "committed_but_fenced")
    throw new NativeLedgerFenceHoldError("native_rebind_fence_release_deferred", result.objectFence.fenceToken);
  return result.row ? { ...result.row, nativeObjectFence: result.objectFence, nativeSqlOutcome: result.sqlOutcome } : null;
}

/** Binds an unconfigured pending event to a real zone exactly once. */
export async function bindHandoffVisualEventZone(input: {
  id: number;
  storeId: number;
  zoneId: number;
  zoneGeometryVersion: number;
  zoneGeometryJson: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(frigateHandoffVisualEvents)
    .set({
      zoneId: input.zoneId,
      zoneGeometryVersion: input.zoneGeometryVersion,
      zoneGeometryJson: input.zoneGeometryJson,
    })
    .where(and(
      eq(frigateHandoffVisualEvents.id, input.id),
      eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
      eq(frigateHandoffVisualEvents.analysisStatus, "pending_review"),
      isNull(frigateHandoffVisualEvents.zoneId),
    ));
  return getHandoffVisualEventById(input);
}

/** Keeps a verified capture visible when its store/camera geometry is absent. */
export async function queueHandoffVisualForZoneConfiguration(input: { id: number; storeId: number }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(frigateHandoffVisualEvents)
    .set({
      nextRetryAt: new Date(Date.now() + 60 * 60 * 1_000),
      lastAnalysisError: "Handoff zone geometry is not configured for this store and camera. The verified capture remains pending review.",
    })
    .where(and(
      eq(frigateHandoffVisualEvents.id, input.id),
      eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
      eq(frigateHandoffVisualEvents.analysisStatus, "pending_review"),
      isNull(frigateHandoffVisualEvents.zoneId),
    ));
  return getHandoffVisualEventById(input);
}

/**
 * A capture's v3 sidecar may record geometry for auditing, but that geometry
 * cannot override the authenticated store/camera configuration. Keep a
 * mismatch reviewable and terminal to automatic retries until a manager
 * resolves it.
 */
export async function queueHandoffVisualForZoneMismatch(input: { id: number; storeId: number }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  await db
    .update(frigateHandoffVisualEvents)
    .set({
      nextRetryAt: null,
      lastAnalysisError: "Capture-side zone metadata does not match the configured store/camera handoff zone. The verified capture requires manager review.",
    })
    .where(and(
      eq(frigateHandoffVisualEvents.id, input.id),
      eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
      eq(frigateHandoffVisualEvents.analysisStatus, "pending_review"),
    ));
  return getHandoffVisualEventById(input);
}

/** Audited, admin-requested correction of a pending verified capture only.
 * Preserves row identity, image, source, review decision, zone and every count.
 * CAS + lease checks prevent racing a review or an active analysis.
 */
export async function normalizePendingVerifiedCaptureMetadata(input: {
  id: number;
  storeId: number;
  expectedMetadataJson: string;
  correctedMetadataJson: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const now = new Date();
  const result = await db.update(frigateHandoffVisualEvents).set({
    captureMetadataJson: input.correctedMetadataJson,
    nextRetryAt: now,
  }).where(and(
    eq(frigateHandoffVisualEvents.id, input.id),
    eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
    eq(frigateHandoffVisualEvents.evidenceOrigin, "verified_snapshot"),
    sql`LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX.length}) <> ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX}`,
    eq(frigateHandoffVisualEvents.analysisStatus, "pending_review"),
    eq(frigateHandoffVisualEvents.captureMetadataJson, input.expectedMetadataJson),
    or(isNull(frigateHandoffVisualEvents.analysisLeaseUntil), lte(frigateHandoffVisualEvents.analysisLeaseUntil, now)),
  ));
  const header = Array.isArray(result) ? result[0] : result;
  if (Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0) !== 1) return null;
  return getHandoffVisualEventById(input);
}

export async function attachHandoffVisualImage(input: {
  id: number;
  storeId: number;
  imageKey: string;
  imageMimeType: string;
  expectedIdentity?: {imageSha256:string;captureMetadataJson:string;sourceDetail:string;businessDate:string;cameraName:string;cupEventId:string};
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  const inboxIdentity = input.expectedIdentity?.sourceDetail.startsWith(NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX)
    ? input.expectedIdentity : null;
  const receivedAt = new Date();
  const task = inboxIdentity ? createNativeInboxTask({ storeId: requireStoreId(input.storeId), eventId: input.id,
    imageSha256: inboxIdentity.imageSha256, sourceDetail: inboxIdentity.sourceDetail,
    captureMetadataJson: inboxIdentity.captureMetadataJson }, receivedAt) : null;
  await db
    .update(frigateHandoffVisualEvents)
    .set({
      imageKey: input.imageKey,
      imageMimeType: input.imageMimeType,
      nextRetryAt: task ? receivedAt : null,
      lastAnalysisError: null,
      ...(task ? { analysisEvidenceJson: JSON.stringify({ nativeInboxTask: task }) } : {}),
    })
    .where(and(
      eq(frigateHandoffVisualEvents.id, input.id),
      eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
      or(isNull(frigateHandoffVisualEvents.imageKey),eq(frigateHandoffVisualEvents.imageKey,"")),
      eq(frigateHandoffVisualEvents.analysisStatus,"pending_review"),
      eq(frigateHandoffVisualEvents.analysisAttempts,0),
      isNull(frigateHandoffVisualEvents.reviewedAt),
      isNull(frigateHandoffVisualEvents.reviewedByUserId),
      or(isNull(frigateHandoffVisualEvents.analysisLeaseToken),eq(frigateHandoffVisualEvents.analysisLeaseToken,"")),
      or(isNull(frigateHandoffVisualEvents.analysisLeaseUntil),lte(frigateHandoffVisualEvents.analysisLeaseUntil,new Date())),
      ...(task ? [isNull(frigateHandoffVisualEvents.analysisEvidenceJson)] : []),
      ...(input.expectedIdentity ? [
        eq(frigateHandoffVisualEvents.imageSha256,input.expectedIdentity.imageSha256),
        eq(frigateHandoffVisualEvents.captureMetadataJson,input.expectedIdentity.captureMetadataJson),
        eq(frigateHandoffVisualEvents.sourceDetail,input.expectedIdentity.sourceDetail),
        eq(frigateHandoffVisualEvents.businessDate,input.expectedIdentity.businessDate),
        eq(frigateHandoffVisualEvents.cameraName,input.expectedIdentity.cameraName),
        eq(frigateHandoffVisualEvents.cupEventId,input.expectedIdentity.cupEventId),
      ] : []),
    ));

  const event = await getHandoffVisualEventById(input);
  if (!event) throw new Error("Handoff visual event was not found in this store");
  if(event.imageKey!==input.imageKey || event.imageMimeType!==input.imageMimeType)throw Error("handoff_image_attach_conflict");
  if(input.expectedIdentity && Object.entries(input.expectedIdentity).some(([key,value])=>(event as Record<string,unknown>)[key]!==value))throw Error("handoff_image_identity_changed");
  return event;
}

/**
 * Claims one due queue item with an atomic time-bound lease. A replay can
 * retrieve an existing event but cannot execute the vision model twice.
 */
export async function claimHandoffVisualAnalysis(input: { id: number; storeId: number; maxAttempts?: number }) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const now = new Date();
  const leaseUntil = new Date(now.getTime() + 5 * 60 * 1_000);
  const analysisLeaseToken = randomUUID();

  const result = await db
    .update(frigateHandoffVisualEvents)
    .set({
      analysisAttempts: sql`${frigateHandoffVisualEvents.analysisAttempts} + 1`,
      analysisLeaseUntil: leaseUntil,
      analysisLeaseToken,
      nextRetryAt: null,
      lastAnalysisError: null,
    })
    .where(and(
      eq(frigateHandoffVisualEvents.id, input.id),
      eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
      eq(frigateHandoffVisualEvents.analysisStatus, "pending_review"),
      sql`LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX.length}) <> ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX}`,
      sql`LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX.length}) <> ${NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX}`,
      ...(input.maxAttempts ? [sql`${frigateHandoffVisualEvents.analysisAttempts} < ${input.maxAttempts}`, isNull(frigateHandoffVisualEvents.reviewedAt), sql`LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${DEFERRED_SOURCE_PREFIX.length}) = ${DEFERRED_SOURCE_PREFIX}`] : []),
      isNotNull(frigateHandoffVisualEvents.imageKey),
      or(isNull(frigateHandoffVisualEvents.analysisLeaseUntil), lte(frigateHandoffVisualEvents.analysisLeaseUntil, now)),
      or(
        eq(frigateHandoffVisualEvents.analysisAttempts, 0),
        lte(frigateHandoffVisualEvents.nextRetryAt, now),
        lte(frigateHandoffVisualEvents.analysisLeaseUntil, now),
      ),
    ));

  const header = Array.isArray(result) ? result[0] : result;
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0) === 1 ? analysisLeaseToken : null;
}

export async function finalizeHandoffVisualAnalysis(input: {
  id: number;
  storeId: number;
  analysisLeaseToken: string;
  analysis: NormalizedHandoffVisualAnalysis;
  aiSuggestedStatus?: "pending_review" | "approved_by_ai" | "discarded";
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await db
    .update(frigateHandoffVisualEvents)
    .set({
      analysisStatus: input.analysis.status,
      aiSuggestedStatus: input.aiSuggestedStatus ?? input.analysis.status,
      personPresent: input.analysis.personPresent ? 1 : 0,
      gelatoCupPresent: input.analysis.gelatoCupPresent ? 1 : 0,
      cupInHandoffZone: input.analysis.cupInHandoffZone ? 1 : 0,
      visibleCupCount: input.analysis.visibleCupCount,
      confidence: input.analysis.confidence,
      analysisModel: input.analysis.model ?? "platform-default-vision",
      analysisReason: input.analysis.reason,
      analysisEvidenceJson: JSON.stringify(input.analysis.evidence),
      analysisLeaseUntil: null,
      analysisLeaseToken: null,
      nextRetryAt: null,
      lastAnalysisError: null,
    })
    .where(and(
      eq(frigateHandoffVisualEvents.id, input.id),
      eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
      eq(frigateHandoffVisualEvents.analysisStatus, "pending_review"),
      sql`LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX.length}) <> ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX}`,
      sql`LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX.length}) <> ${NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX}`,
      eq(frigateHandoffVisualEvents.analysisLeaseToken, input.analysisLeaseToken),
    ));

  const event = await getHandoffVisualEventById(input);
  if (!event) throw new Error("Handoff visual event was not found in this store");
  return event;
}

/** Keeps an analysis outage visible and retryable without storing the thrown error or any image data. */
export async function deferHandoffVisualAnalysis(input: {
  id: number;
  storeId: number;
  analysisLeaseToken: string;
  nextRetryAt: Date;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");

  await db
    .update(frigateHandoffVisualEvents)
    .set({
      analysisStatus: "pending_review",
      analysisLeaseUntil: null,
      analysisLeaseToken: null,
      nextRetryAt: input.nextRetryAt,
      lastAnalysisError: "Image analysis is temporarily unavailable. This case remains queued for retry or manager review.",
    })
    .where(and(
      eq(frigateHandoffVisualEvents.id, input.id),
      eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
      eq(frigateHandoffVisualEvents.analysisStatus, "pending_review"),
      sql`LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX.length}) <> ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX}`,
      sql`LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX.length}) <> ${NATIVE_EVIDENCE_INBOX_SOURCE_PREFIX}`,
      eq(frigateHandoffVisualEvents.analysisLeaseToken, input.analysisLeaseToken),
    ));

  const event = await getHandoffVisualEventById(input);
  if (!event) throw new Error("Handoff visual event was not found in this store");
  return event;
}

export async function listHandoffVisualEvents(input: {
  storeId: number;
  businessDate?: string;
  status?: HandoffVisualStoredStatus | "all";
  limit?: number;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const where = [eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId))];
  if (input.businessDate) where.push(eq(frigateHandoffVisualEvents.businessDate, input.businessDate));
  if (input.status && input.status !== "all") where.push(eq(frigateHandoffVisualEvents.analysisStatus, input.status));

  const rows = await db
    .select()
    .from(frigateHandoffVisualEvents)
    .where(and(...where))
    .orderBy(desc(frigateHandoffVisualEvents.capturedAt), desc(frigateHandoffVisualEvents.id))
    .limit(Math.min(Math.max(input.limit ?? 60, 1), 200));

  return rows.map(handoffVisualPublicRow);
}

/**
 * Overview-only visual-evidence summary. This is intentionally separate from
 * frigateCupCounts: a verified image or an AI evidence label never supplies a
 * physical daily cup count. The aggregate has no pagination and is scoped to
 * the authenticated store, selected business date, and handoff camera.
 */
export async function getHandoffVisualEvidenceOverview(input: {
  storeId: number;
  businessDate: string;
  cameraName?: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const storeId = requireStoreId(input.storeId);
  const cameraName = input.cameraName ?? "handoff";
  const where = and(
    eq(frigateHandoffVisualEvents.storeId, storeId),
    eq(frigateHandoffVisualEvents.businessDate, input.businessDate),
    eq(frigateHandoffVisualEvents.cameraName, cameraName),
  );

  const [aggregate] = await db
    .select({
      total: count(),
      pendingReview: sql<number>`SUM(CASE WHEN ${frigateHandoffVisualEvents.analysisStatus} = 'pending_review' THEN 1 ELSE 0 END)`,
      nativeLocalPending: sql<number>`SUM(CASE WHEN ${frigateHandoffVisualEvents.analysisStatus} = 'pending_review' AND LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX.length}) = ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX} THEN 1 ELSE 0 END)`,
      nativeLocalVerified: sql<number>`SUM(CASE WHEN ${frigateHandoffVisualEvents.analysisAttempts} = 1 AND ${frigateHandoffVisualEvents.analysisModel} = ${NATIVE_LOCAL_PROOF_MODEL} AND LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX.length}) = ${NATIVE_LOCAL_EVIDENCE_SOURCE_PREFIX} THEN 1 ELSE 0 END)`,
      approvedByAi: sql<number>`SUM(CASE WHEN ${frigateHandoffVisualEvents.analysisStatus} = 'approved_by_ai' THEN 1 ELSE 0 END)`,
      approvedByManager: sql<number>`SUM(CASE WHEN ${frigateHandoffVisualEvents.analysisStatus} = 'approved_by_manager' THEN 1 ELSE 0 END)`,
      discardedByAi: sql<number>`SUM(CASE WHEN ${frigateHandoffVisualEvents.analysisStatus} = 'discarded' THEN 1 ELSE 0 END)`,
      discardedByManager: sql<number>`SUM(CASE WHEN ${frigateHandoffVisualEvents.analysisStatus} = 'discarded_by_manager' THEN 1 ELSE 0 END)`,
      // Convert MAX(receivedAt) to an epoch before it crosses the SQL driver,
      // then return a Date so tRPC/SuperJSON preserve one unambiguous UTC instant.
      latestReceivedAtEpoch: sql<number | null>`UNIX_TIMESTAMP(MAX(${frigateHandoffVisualEvents.receivedAt}))`,
    })
    .from(frigateHandoffVisualEvents)
    .where(where);

  const thumbnails = await db
    .select()
    .from(frigateHandoffVisualEvents)
    .where(where)
    .orderBy(desc(frigateHandoffVisualEvents.receivedAt), desc(frigateHandoffVisualEvents.id))
    .limit(4);

  return {
    total: Number(aggregate?.total ?? 0),
    statusCounts: {
      pendingReview: Number(aggregate?.pendingReview ?? 0),
      nativeLocalPending: Number(aggregate?.nativeLocalPending ?? 0),
      nativeLocalVerified: Number(aggregate?.nativeLocalVerified ?? 0),
      approvedByAi: Number(aggregate?.approvedByAi ?? 0),
      approvedByManager: Number(aggregate?.approvedByManager ?? 0),
      discardedByAi: Number(aggregate?.discardedByAi ?? 0),
      discardedByManager: Number(aggregate?.discardedByManager ?? 0),
    },
    latestReceivedAt: aggregate?.latestReceivedAtEpoch == null
      ? null
      : new Date(Number(aggregate.latestReceivedAtEpoch) * 1000),
    thumbnails: thumbnails.map(event => {
      const row = handoffVisualPublicRow(event);
      return {
        id: row.id,
        cupEventId: row.cupEventId,
        sourceDetail: row.sourceDetail,
        imageSha256: row.imageSha256,
        analysisStatus: row.analysisStatus,
        evidenceOrigin: row.evidenceOrigin,
        receivedAt: row.receivedAt,
        imageUrl: row.imageUrl,
        cupDescriptions: row.cupDescriptions,
        automaticValidation: row.automaticValidation,
      };
    }),
  };
}

export async function reviewHandoffVisualEvent(input: {
  id: number;
  storeId: number;
  reviewedByUserId: number;
  decision: "approved_by_manager" | "discarded_by_manager";
  reviewNotes?: string;
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const current = await getHandoffVisualEventById(input);
  if (!current) throw new Error("Handoff visual event was not found in this store");
  const notes = preserveDescriptionsWithNote(current.reviewNotes, (input.reviewNotes ?? "").trim().slice(0, 2_000));

  const changed = await db
    .update(frigateHandoffVisualEvents)
    .set({
      analysisStatus: input.decision,
      reviewedAt: new Date(),
      reviewedByUserId: input.reviewedByUserId,
      reviewNotes: notes,
      nextRetryAt: null,
      analysisLeaseUntil: null,
      analysisLeaseToken: null,
    })
    .where(and(
      eq(frigateHandoffVisualEvents.id, input.id),
      eq(frigateHandoffVisualEvents.storeId, requireStoreId(input.storeId)),
      current.reviewNotes === null ? isNull(frigateHandoffVisualEvents.reviewNotes) : sql`BINARY ${frigateHandoffVisualEvents.reviewNotes} = BINARY ${current.reviewNotes}`,
    ));

  if (changed[0].affectedRows !== 1) throw new Error("Cup descriptions changed; reload before saving");
  const event = await getHandoffVisualEventById(input);
  if (!event) throw new Error("Handoff visual event was not found in this store");
  return handoffVisualPublicRow(event);
}


/** Only the explicitly opted-in, server-marked queue is scanned. Legacy evidence is untouched. */
export async function listDueDeferredHandoffVisualEvents(limit = 5, now = new Date()) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const bounded = Math.min(Math.max(Math.floor(limit), 1), 10);
  const rows = await db.select({ event: frigateHandoffVisualEvents })
    .from(frigateHandoffVisualEvents)
    .innerJoin(stores, and(eq(stores.id, frigateHandoffVisualEvents.storeId), eq(stores.isActive, 1)))
    .where(and(
      eq(frigateHandoffVisualEvents.analysisStatus, "pending_review"),
      eq(frigateHandoffVisualEvents.evidenceOrigin, "verified_snapshot"),
      sql`LEFT(${frigateHandoffVisualEvents.sourceDetail}, ${DEFERRED_SOURCE_PREFIX.length}) = ${DEFERRED_SOURCE_PREFIX}`,
      sql`${frigateHandoffVisualEvents.analysisAttempts} < ${MAX_DEFERRED_ANALYSIS_ATTEMPTS}`,
      isNotNull(frigateHandoffVisualEvents.imageKey),
      isNotNull(frigateHandoffVisualEvents.zoneId),
      isNotNull(frigateHandoffVisualEvents.zoneGeometryJson),
      isNull(frigateHandoffVisualEvents.reviewedAt),
      or(isNull(frigateHandoffVisualEvents.nextRetryAt), lte(frigateHandoffVisualEvents.nextRetryAt, now)),
      or(isNull(frigateHandoffVisualEvents.lastAnalysisError),
        lte(frigateHandoffVisualEvents.nextRetryAt, now), lte(frigateHandoffVisualEvents.analysisLeaseUntil, now)),
      or(isNull(frigateHandoffVisualEvents.analysisLeaseUntil), lte(frigateHandoffVisualEvents.analysisLeaseUntil, now)),
      or(eq(frigateHandoffVisualEvents.analysisAttempts, 0),
        lte(frigateHandoffVisualEvents.nextRetryAt, now), lte(frigateHandoffVisualEvents.analysisLeaseUntil, now)),
    ))
    .orderBy(frigateHandoffVisualEvents.receivedAt, frigateHandoffVisualEvents.id)
    .limit(bounded);
  return rows.map(row => row.event);
}

/** Description edits never change capture provenance, AI status or any count. */
export function cupDescriptionRevision(raw: string | null | undefined) {
  return createHash("sha256").update(raw ?? "").digest("hex");
}
export async function saveHandoffCupDescriptions(input: {
  id: number; storeId: number; userId: number; expectedRevision: string; items: CupDescription[];
}) {
  const db = await getDb();
  if (!db) throw new Error("Database not available");
  const storeId = requireStoreId(input.storeId);
  const current = await getHandoffVisualEventById({ id: input.id, storeId });
  if (!current) throw new Error("Handoff visual event was not found in this store");
  if (cupDescriptionRevision(current.reviewNotes) !== input.expectedRevision) throw new Error("Cup descriptions changed; reload before saving");
  const parsed = parseCupReviewNotes(current.reviewNotes);
  if (parsed.malformed) throw new Error("Stored cup descriptions need review");
  const items = validateCupDescriptions(input.items);
  const reviewNotes = encodeCupReviewNotes(parsed.notes, items, input.userId, new Date().toISOString());
  const changed = await db.update(frigateHandoffVisualEvents).set({ reviewNotes }).where(and(
    eq(frigateHandoffVisualEvents.id, input.id), eq(frigateHandoffVisualEvents.storeId, storeId),
    current.reviewNotes === null ? isNull(frigateHandoffVisualEvents.reviewNotes) : sql`BINARY ${frigateHandoffVisualEvents.reviewNotes} = BINARY ${current.reviewNotes}`,
  ));
  if (changed[0].affectedRows !== 1) throw new Error("Cup descriptions changed; reload before saving");
  const saved = await getHandoffVisualEventById({ id: input.id, storeId });
  if (!saved || saved.reviewNotes !== reviewNotes) throw new Error("Cup description readback did not match");
  return handoffVisualPublicRow(saved);
}

/** Photo-observation breakdown only; never a daily unique-cup total. */
export async function getHandoffCameraSizeBreakdown(input:{storeId:number;businessDate:string}) {
 const db=await getDb();if(!db)throw Error("Database not available");
 const rows=await db.select().from(frigateHandoffVisualEvents).where(and(eq(frigateHandoffVisualEvents.storeId,requireStoreId(input.storeId)),eq(frigateHandoffVisualEvents.businessDate,input.businessDate),eq(frigateHandoffVisualEvents.cameraName,"handoff"))).orderBy(frigateHandoffVisualEvents.id).limit(2001);
 if(rows.length>2000)throw Error("Size breakdown exceeds safe row limit; no partial aggregate returned");
 return {...summarizeCameraSizes(rows),businessDate:input.businessDate,storeId:input.storeId};
}
