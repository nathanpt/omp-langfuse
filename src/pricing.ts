/**
 * Self-sourced per-token pricing + cost computation.
 *
 * OMP's host-reported `message.usage.cost` is zeroed for subscription / free-tier auth, so it is
 * never trusted: cost is always recomputed from the populated token counts
 * (`usage.{input,output,cacheRead,cacheWrite}`) times a resolved per-token price.
 *
 * Price resolution (first match wins), per message model id:
 *   1. user config override (exact id)        — state.config.pricing
 *   2. registry rate (ctx.model.cost)         — the OMP catalog entry, already $/Mtok;
 *                                              the maintained source of truth, used whenever
 *                                              it carries a paid rate
 *   3. bundled table (exact id)               — for what the registry does not price: zeroed
 *                                              subscription models, and generations that never
 *                                              receive the registry rate (the advisor's)
 *   4. bundled table (family prefix)          — estimate for an id the table does not list
 *   5. none -> omit cost, warn once per model
 *
 * The registry must win over the table: a table entry that outlives a provider price change
 * otherwise overrides the catalog's current rate for every request on that model.
 *
 * Rates are USD per 1_000_000 tokens (how providers publish them); divided by
 * PRICE_PER_MILLION at compute time.
 */

import { PRICE_PER_MILLION } from "./constants.js";

export interface TokenPrice {
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** USD per 1M cache-read (cached input) tokens. */
  cacheRead: number;
  /** USD per 1M cache-write tokens. */
  cacheWrite: number;
}

/** A partial price entry (any missing component is treated as 0). */
export type PriceOverride = Partial<TokenPrice>;

export interface CostBreakdown {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
}

export interface UsageTokens {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/**
 * Bundled price table. USD per 1M tokens.
 *
 * A snapshot of the OMP model catalog's first-party rates (@oh-my-pi/pi-catalog 19.0.0, dated
 * 2026-12), plus the DeepSeek V3 / R1 and GLM-4-32B rates it no longer lists. `cacheWrite` is
 * populated only where the provider publishes it (Anthropic); others use 0.
 *
 * The catalog is re-read on every request it prices, so this table only matters where it is
 * the sole source (see the resolution order above). Model pricing drifts — the one-time
 * "no price for model" warning and the per-model config overrides are the correction path.
 */
const BUNDLED_EXACT: Record<string, TokenPrice> = {
  // Zhipu GLM (zai) — zeroed in the catalog under subscription auth
  "glm-5.3-flash": f(0.15, 0.5, 0.03),
  "glm-4.5-air": f(0.2, 1.1, 0.03),
  "glm-4.5": f(0.6, 2.2, 0.11),
  "glm-4.5v": f(0.6, 1.8, 0.11),
  "glm-4.6": f(0.6, 2.2, 0.11),
  "glm-4.6v": f(0.3, 0.9, 0.05),
  "glm-4.7": f(0.6, 2.2, 0.11),
  "glm-4.7-flashx": f(0.07, 0.4, 0.01),
  "glm-5": f(1, 3.2, 0.2),
  "glm-5-turbo": f(1.2, 4, 0.24),
  "glm-5v-turbo": f(1.2, 4, 0.24),
  "glm-5.1": f(1.4, 4.4, 0.26),
  "glm-5.2": f(1.4, 4.4, 0.26),
  "glm-5.3": f(1.4, 4.4, 0.26),
  "glm-5.3-flashx": f(0.37, 1.25, 0.075),
  "glm-4-32b": f(0.43, 1.74, 0.08), // no longer listed in the catalog
  // DeepSeek — V4 at the 2026-12 catalog rates; V3 / R1 as last published
  "deepseek-v3": f(0.27, 1.1, 0.07),
  "deepseek-v3.1": f(0.27, 1.1, 0.07),
  "deepseek-chat": f(0.27, 1.1, 0.07),
  "deepseek-r1": f(0.55, 2.19, 0.14),
  "deepseek-v4-flash": f(0.3, 1.2, 0.006),
  "deepseek-v4-flash-vision-exp": f(0.3, 1.2, 0.006),
  "deepseek-v4-pro": f(1.32, 3.96, 0.044),
  "deepseek-flash": f(0.3, 1.2, 0.006),
  // Anthropic Claude
  "claude-3-5-haiku": f(1, 5, 0.1, 1.25),
  "claude-haiku-4": f(1, 5, 0.1, 1.25),
  "claude-haiku-4-5": f(1, 5, 0.1, 1.25),
  "claude-haiku-4-5-20251001": f(1, 5, 0.1, 1.25),
  "claude-haiku-5-5": f(0.1, 0.5, 0.01, 0.125),
  "claude-3-5-sonnet": f(3, 15, 0.3, 3.75),
  "claude-3-7-sonnet": f(3, 15, 0.3, 3.75),
  "claude-sonnet-4": f(3, 15, 0.3, 3.75),
  "claude-sonnet-4-5": f(3, 15, 0.3, 3.75),
  "claude-sonnet-4-5-20250929": f(3, 15, 0.3, 3.75),
  "claude-sonnet-4-6": f(3, 15, 0.3, 3.75),
  "claude-sonnet-5": f(2, 10, 0.2, 2.5),
  "claude-sonnet-5-5": f(2, 10, 0.1, 2.5),
  "claude-3-opus": f(15, 75, 1.5, 18.75),
  "claude-opus-4": f(15, 75, 1.5, 18.75),
  "claude-opus-4-5": f(5, 25, 0.5, 6.25),
  "claude-opus-4-5-20251101": f(5, 25, 0.5, 6.25),
  "claude-opus-4-6": f(5, 25, 0.5, 6.25),
  "claude-opus-4-7": f(5, 25, 0.5, 6.25),
  "claude-opus-4-8": f(5, 25, 0.5, 6.25),
  "claude-opus-5": f(5, 25, 0.5, 6.25),
  "claude-opus-5-5": f(4, 20, 0.2, 5),
  // OpenAI
  "gpt-4.1": f(2, 8, 0.5),
  "gpt-4.1-mini": f(0.4, 1.6, 0.1),
  "gpt-4.1-nano": f(0.1, 0.4, 0.025),
  "gpt-4o": f(2.5, 10, 1.25),
  "gpt-4o-mini": f(0.15, 0.6, 0.075),
  "o3-mini": f(1.1, 4.4, 0.55),
  "o4-mini": f(1.1, 4.4, 0.275),
};

/**
 * Family-prefix entries, checked longest-first after exact matches fail.
 * Used as *estimates* for ids the table does not list — override in config for accuracy.
 */
const BUNDLED_FAMILY: Array<{ prefix: string; price: TokenPrice }> = [
  // current flagship generation of each family
  { prefix: "glm-5.3-flash", price: f(0.15, 0.5, 0.03) },
  { prefix: "glm", price: f(1.4, 4.4, 0.26) },
  { prefix: "deepseek", price: f(0.3, 1.2, 0.006) },
  { prefix: "claude-sonnet", price: f(3, 15, 0.3, 3.75) },
  { prefix: "claude-haiku", price: f(1, 5, 0.1, 1.25) },
  { prefix: "claude-opus", price: f(5, 25, 0.5, 6.25) },
];

/** Construct a full TokenPrice from partial components (missing => 0). */
function f(input: number, output: number, cacheRead = 0, cacheWrite = 0): TokenPrice {
  return { input, output, cacheRead, cacheWrite };
}

/** gpt-5.x: deliberately unset (pricing uncertain). Listed for visibility only. */
export const UNSET_MODELS = ["gpt-5", "gpt-5.1", "gpt-5.2", "gpt-5.5"];

const warnedNoPrice = new Set<string>();

/** Lower-cased model id without its provider path (`openai/gpt-4.1`, `org/deepseek-ai/x` -> `x`). */
function normalizeModelId(modelId: string): string {
  const id = (modelId || "").trim().toLowerCase();
  return id.slice(id.lastIndexOf("/") + 1);
}

function isPaid(rate: PriceOverride | undefined): rate is PriceOverride {
  return (rate?.input ?? 0) > 0 && (rate?.output ?? 0) > 0;
}

/**
 * Resolve a per-token price for the given model id.
 *
 * @param modelId runtime model id (e.g. "glm-5.2")
 * @param overrides user config pricing map (exact id match, case-insensitive)
 * @param registryRate optional host `ctx.model.cost`; wins whenever input+output are non-zero
 */
export function resolvePrice(
  modelId: string,
  overrides?: Record<string, PriceOverride>,
  registryRate?: PriceOverride,
): TokenPrice | undefined {
  const id = normalizeModelId(modelId);
  if (!id) {
    return undefined;
  }

  // 1. user config override (exact)
  const override = overrides && pickOverride(overrides, id);
  if (override) {
    return f(override.input ?? 0, override.output ?? 0, override.cacheRead ?? 0, override.cacheWrite ?? 0);
  }

  // 2. registry rate — already $/Mtok (per the @oh-my-pi/pi-catalog Model.cost type def);
  //    no unit conversion
  if (isPaid(registryRate)) {
    return f(registryRate.input ?? 0, registryRate.output ?? 0, registryRate.cacheRead ?? 0, registryRate.cacheWrite ?? 0);
  }

  // 3. bundled exact
  const exact = BUNDLED_EXACT[id];
  if (exact) {
    return exact;
  }

  // 4. bundled family prefix (longest match first)
  const familyMatch = BUNDLED_FAMILY.filter((entry) => id.startsWith(entry.prefix)).sort(
    (a, b) => b.prefix.length - a.prefix.length,
  )[0];
  if (familyMatch) {
    return familyMatch.price;
  }

  return undefined;
}

function pickOverride(overrides: Record<string, PriceOverride>, id: string): PriceOverride | undefined {
  for (const [key, value] of Object.entries(overrides)) {
    if (normalizeModelId(key) === id) {
      return value;
    }
  }
  return undefined;
}

/**
 * Compute USD cost from token usage and a resolved price.
 * Missing token fields are treated as 0. cacheRead/cacheWrite are included.
 */
export function computeCost(usage: UsageTokens, price: TokenPrice): CostBreakdown {
  const input = Math.max(0, Number(usage.input ?? 0));
  const output = Math.max(0, Number(usage.output ?? 0));
  const cacheRead = Math.max(0, Number(usage.cacheRead ?? 0));
  const cacheWrite = Math.max(0, Number(usage.cacheWrite ?? 0));

  const inputCost = (input * price.input) / PRICE_PER_MILLION;
  const outputCost = (output * price.output) / PRICE_PER_MILLION;
  const cacheReadCost = (cacheRead * price.cacheRead) / PRICE_PER_MILLION;
  const cacheWriteCost = (cacheWrite * price.cacheWrite) / PRICE_PER_MILLION;

  return {
    input: round(inputCost),
    output: round(outputCost),
    cacheRead: round(cacheReadCost),
    cacheWrite: round(cacheWriteCost),
    total: round(inputCost + outputCost + cacheReadCost + cacheWriteCost),
  };
}

function round(value: number): number {
  // 8 decimal places is well below any meaningful token-cost granularity.
  return Math.round(value * 1e8) / 1e8;
}

/** Emit a one-time warning when a model has no resolvable price. Idempotent per model id. */
export function warnOnceNoPrice(modelId: string): void {
  const id = normalizeModelId(modelId);
  if (!id || warnedNoPrice.has(id)) {
    return;
  }
  warnedNoPrice.add(id);
  console.warn(
    `📊 Langfuse: no bundled price for model "${modelId}"; cost omitted. Add an override in ~/.omp/agent/omp-langfuse/config.json under "pricing".`,
  );
}

/** Reset the warned-models set (test helper). */
export function __resetPriceWarningsForTest(): void {
  warnedNoPrice.clear();
}
