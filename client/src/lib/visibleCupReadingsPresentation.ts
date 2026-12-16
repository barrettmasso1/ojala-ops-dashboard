/** Display-only helpers for ojala_visible_cup_readings_v1; never counts physical cups. */
export const VISIBLE_CUP_SIZES = [
  { key: "chico", label: "Chico" },
  { key: "mediano", label: "Mediano" },
  { key: "pint", label: "Pint" },
  { key: "litro", label: "Litro" },
  { key: "unknown", label: "Sin clasificar" },
] as const;

export type VisibleCupSize = (typeof VISIBLE_CUP_SIZES)[number]["key"];
export type VisibleCupScene = {
  visibleCups: number | null;
  labels: readonly string[];
};

/** Null/invalid totals are not zero and must not be reconstructed from labels. */
export function visibleCupTotal(
  value: number | null | undefined
): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : null;
}

export function visibleCupSize(value: string): VisibleCupSize {
  // Only explicit size names are accepted. Do not infer a size from other text.
  switch (value.trim().toLowerCase()) {
    case "chico":
      return "chico";
    case "mediano":
      return "mediano";
    case "pint":
      return "pint";
    case "litro":
      return "litro";
    default:
      return "unknown";
  }
}

export function visibleCupSizeLabel(value: string): string {
  const size = visibleCupSize(value);
  return VISIBLE_CUP_SIZES.find(category => category.key === size)!.label;
}

export function visibleCupSizeBreakdown(scene: VisibleCupScene) {
  const counts: Record<VisibleCupSize, number | null> = {
    chico: 0,
    mediano: 0,
    pint: 0,
    litro: 0,
    unknown: 0,
  };
  const total = visibleCupTotal(scene.visibleCups);
  // Without a count or labels there is no evidence for numeric category zeros.
  if (total === null && scene.labels.length === 0) {
    for (const category of VISIBLE_CUP_SIZES) counts[category.key] = null;
    return counts;
  }
  for (const label of scene.labels) {
    const size = visibleCupSize(label);
    counts[size] = (counts[size] ?? 0) + 1;
  }
  // A visible cup without a size label remains unclassified, never excluded.
  if (total !== null && total > scene.labels.length) {
    counts.unknown = (counts.unknown ?? 0) + total - scene.labels.length;
  }
  return counts;
}

export function formatVisibleCupTimestamp(
  value: string | null | undefined,
  timeZone: string
) {
  if (!value || !Number.isFinite(Date.parse(value))) return "No informada";
  return new Date(value).toLocaleString("es-MX", {
    timeZone,
    hourCycle: "h23",
  });
}
