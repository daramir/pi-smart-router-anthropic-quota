/**
 * Pricing pipeline ports.
 *
 * One `PricingPipeline` run per request produces a `PriceQuote` per model.
 * Those quotes are the single producer for both consumer channels:
 * the projected fleet (channel A) and the `QuotedPriceResolver` (channel B).
 */

import type { ModelPricing, ModelProfile, PriceSource } from '../../types/index.js';

export interface PriceContext {
  readonly now: Date;
  /** SP-302-corrected estimate (includes cached prefix tokens). */
  readonly estimatedInputTokens: number;
  /** `/model` force target for this request, if any. */
  readonly forceModelId?: string | undefined;
}

export type PriceAdjustmentKind = 'base' | 'replace' | 'multiply' | 'exclude' | 'unexclude';

/** Provenance record, one per stage that acted. */
export interface PriceAdjustment {
  readonly stage: string;
  readonly kind: PriceAdjustmentKind;
  /** Rate for base/replace, factor for multiply. */
  readonly value?: number | undefined;
  readonly reason_code: string;
  readonly detail?: Readonly<Record<string, number | string | boolean>> | undefined;
}

export interface PriceQuote {
  readonly model_id: string;
  /** Real API-equivalent rate (after base + tiered stages). */
  readonly api_per_1m: number;
  /** Rate the router optimizes (after all stages). */
  readonly effective_per_1m: number;
  /** From the catalog-base stage. */
  readonly source: PriceSource;
  readonly excluded: boolean;
  readonly adjustments: readonly PriceAdjustment[];
}

/** Pure stage; dependencies arrive through constructor-injected ports only. */
export interface PricingStage {
  readonly id: string;
  /** Return the input quote unchanged (same reference) when not applicable. */
  apply(quote: PriceQuote, model: ModelProfile, ctx: PriceContext): PriceQuote;
}

/** The base stage creates the first quote from nothing. */
export interface PricingBaseStage {
  readonly id: string;
  base(model: ModelProfile, ctx: PriceContext): PriceQuote;
}

export interface PricingPipeline {
  quote(model: ModelProfile, ctx: PriceContext): PriceQuote;
  quoteFleet(fleet: readonly ModelProfile[], ctx: PriceContext): ReadonlyMap<string, PriceQuote>;
}

// ─── Forward-compatible profile fields (not yet in the schema) ───────────────

/** One context-size price break, mirroring pi's `cost.tiers`. */
export interface CostTier {
  readonly input_tokens_above: number;
  readonly avg_per_1m: number;
}

/**
 * Optional pricing fields this plan adds to `ModelPricing`. Read structurally,
 * so the pipeline works whether or not `ModelPricing` declares them yet.
 */
export interface ModelPricingWithTiers extends ModelPricing {
  readonly cost_tiers?: readonly CostTier[] | undefined;
}

export function costTiersOf(model: ModelProfile): readonly CostTier[] | undefined {
  return (model.pricing as ModelPricingWithTiers).cost_tiers;
}

// ─── Helpers for stages ─────────────────────────────────────────────────────

export function withAdjustment(
  quote: PriceQuote,
  patch: Partial<Pick<PriceQuote, 'api_per_1m' | 'effective_per_1m' | 'excluded'>>,
  adjustment: PriceAdjustment,
): PriceQuote {
  return {
    ...quote,
    ...patch,
    adjustments: [...quote.adjustments, adjustment],
  };
}

/** The quota multiplier recorded on a quote, or `undefined` when none. */
export function quotaMultiplierOf(quote: PriceQuote | undefined): number | undefined {
  if (!quote) return undefined;
  for (let i = quote.adjustments.length - 1; i >= 0; i--) {
    const a = quote.adjustments[i]!;
    if (a.reason_code === 'quota_multiplier' && a.kind === 'multiply') return a.value;
  }
  return undefined;
}
