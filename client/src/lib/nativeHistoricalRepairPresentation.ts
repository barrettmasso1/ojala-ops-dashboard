export const MAX_NATIVE_HISTORICAL_REPAIR_IDS = 25;

/** Explicit persisted row IDs only; never infer a day-wide batch from photos. */
export function parseNativeHistoricalRepairIds(value: string): number[] {
  const tokens = value.trim().split(/[\s,;]+/).filter(Boolean);
  if (!tokens.length) throw new Error("Indica al menos un ID de fotografía persistida.");
  const ids: number[] = [];
  for (const token of tokens) {
    if (!/^[1-9]\d*$/.test(token)) throw new Error("Usa únicamente IDs enteros positivos, separados por coma o salto de línea.");
    const id = Number(token);
    if (!Number.isSafeInteger(id)) throw new Error("El ID de fotografía no es verificable.");
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > MAX_NATIVE_HISTORICAL_REPAIR_IDS) throw new Error(`Revisa como máximo ${MAX_NATIVE_HISTORICAL_REPAIR_IDS} IDs por operación.`);
  return ids;
}

/** Never continue a batch on a SQL success whose object release is uncertain. */
export function nativeHistoricalRepairMayContinue(result: {
  sqlOutcome?: string; objectFence?: { state?: string };
}): boolean {
  return result.sqlOutcome === "committed_readback_confirmed" && result.objectFence?.state === "released";
}
