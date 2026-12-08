export const shiftCupSizes = ["chico", "mediano", "pint", "litro"] as const;
export type ShiftCupSize = (typeof shiftCupSizes)[number];
export type ShiftCupCounts = Record<ShiftCupSize, number>;

export function parseShiftCupCounts(value: unknown): ShiftCupCounts {
  if (!value || typeof value !== "object" || Object.keys(value).length !== shiftCupSizes.length) {
    throw new Error("invalid_shift_cup_counts");
  }
  const counts = value as Record<string, unknown>;
  for (const size of shiftCupSizes) {
    const count = counts[size];
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 || count > 10000) {
      throw new Error("invalid_shift_cup_counts");
    }
  }
  return { chico: counts.chico as number, mediano: counts.mediano as number, pint: counts.pint as number, litro: counts.litro as number };
}

export function totalShiftCupCounts(counts: ShiftCupCounts) {
  return shiftCupSizes.reduce((total, size) => total + counts[size], 0);
}
