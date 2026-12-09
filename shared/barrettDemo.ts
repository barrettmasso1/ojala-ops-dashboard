import { z } from "zod";

export const DEMO_EVENT_LIMIT = 100;
export const DEMO_VALUE_LIMIT = 10_000;
export const DEMO_STORAGE_MAX_CHARS = 24_000;
export const DEMO_SIZES = ["chico", "mediano", "pint", "litro"] as const;
export type DemoSize = (typeof DEMO_SIZES)[number];
export const DEMO_SIZE_LABELS: Record<DemoSize, string> = {
  chico: "Chico",
  mediano: "Mediano",
  pint: "Pint",
  litro: "Litro",
};

export function isDemoBusinessDate(value: string): boolean {
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T12:00:00.000Z`);
  return (
    Number.isFinite(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

const scopeSchema = z
  .object({
    storeId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    businessDate: z.string().refine(isDemoBusinessDate),
  })
  .strict();
const count = z.number().int().min(0).max(DEMO_VALUE_LIMIT);
const liters = z.number().finite().min(0).max(DEMO_VALUE_LIMIT);
const eventSchema = z
  .object({
    id: z.string().regex(/^demo-[a-zA-Z0-9-]{1,64}$/),
    size: z.enum(DEMO_SIZES).nullable(),
    simulatedAt: z.number().int().min(0).max(8_640_000_000_000_000),
  })
  .strict();
const stateSchema = z
  .object({
    version: z.literal(1),
    scope: scopeSchema,
    sales: z
      .object({ chico: count, mediano: count, pint: count, litro: count })
      .strict(),
    openingLiters: liters,
    outputLiters: liters,
    events: z.array(eventSchema).max(DEMO_EVENT_LIMIT),
  })
  .strict()
  .refine(state => state.outputLiters <= state.openingLiters)
  .refine(
    state =>
      new Set(state.events.map(event => event.id)).size === state.events.length
  );

export type DemoScope = z.infer<typeof scopeSchema>;
export type DemoEvent = z.infer<typeof eventSchema>;
export type BarrettDemoState = z.infer<typeof stateSchema>;

export function demoScopeKey(scope: DemoScope) {
  const valid = scopeSchema.parse(scope);
  return `ojala:barrett-demo:v1:store:${valid.storeId}:date:${valid.businessDate}`;
}

export function createBarrettDemo(scope: DemoScope): BarrettDemoState {
  return {
    version: 1,
    scope: scopeSchema.parse(scope),
    sales: { chico: 4, mediano: 8, pint: 3, litro: 1 },
    openingLiters: 24,
    outputLiters: 7.5,
    events: [],
  };
}

export function parseBarrettDemo(
  raw: string,
  scope: DemoScope
): BarrettDemoState | null {
  if (raw.length > DEMO_STORAGE_MAX_CHARS) return null;
  try {
    const result = stateSchema.safeParse(JSON.parse(raw));
    if (!result.success) return null;
    if (demoScopeKey(result.data.scope) !== demoScopeKey(scope)) return null;
    return result.data;
  } catch {
    return null;
  }
}

/** Whitelist only fictitious values. Real photo metadata and URLs have no place here. */
export function serializeBarrettDemo(state: BarrettDemoState): string {
  const safe = stateSchema.parse({
    version: 1,
    scope: {
      storeId: state.scope.storeId,
      businessDate: state.scope.businessDate,
    },
    sales: Object.fromEntries(
      DEMO_SIZES.map(size => [size, state.sales[size]])
    ),
    openingLiters: state.openingLiters,
    outputLiters: state.outputLiters,
    events: state.events.map(event => ({
      id: event.id,
      size: event.size,
      simulatedAt: event.simulatedAt,
    })),
  });
  const raw = JSON.stringify(safe);
  if (raw.length > DEMO_STORAGE_MAX_CHARS)
    throw new Error("Demo storage limit exceeded");
  return raw;
}

export function addDemoDelivery(
  state: BarrettDemoState,
  event: DemoEvent
): {
  state: BarrettDemoState;
  outcome: "added" | "duplicate" | "limit" | "invalid";
} {
  const parsed = eventSchema.safeParse(event);
  if (!parsed.success) return { state, outcome: "invalid" };
  if (state.events.some(existing => existing.id === event.id))
    return { state, outcome: "duplicate" };
  if (state.events.length >= DEMO_EVENT_LIMIT)
    return { state, outcome: "limit" };
  return {
    state: { ...state, events: [...state.events, parsed.data] },
    outcome: "added",
  };
}

export function demoSummary(state: BarrettDemoState) {
  const bySize: Record<DemoSize, number> = {
    chico: 0,
    mediano: 0,
    pint: 0,
    litro: 0,
  };
  let unknown = 0;
  for (const event of state.events) {
    if (event.size === null) unknown += 1;
    else bySize[event.size] += 1;
  }
  return {
    salesTotal: DEMO_SIZES.reduce(
      (total, size) => total + state.sales[size],
      0
    ),
    remainingLiters:
      Math.round((state.openingLiters - state.outputLiters) * 1000) / 1000,
    deliveries: state.events.length,
    bySize,
    unknown,
  };
}
