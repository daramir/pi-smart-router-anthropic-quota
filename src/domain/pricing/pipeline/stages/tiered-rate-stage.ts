/**
 * `TieredRateStage`.
 *
 * Picks the highest tier with `input_tokens_above < estimatedInputTokens` and
 * replaces BOTH `api_per_1m` and `effective_per_1m` with its `avg_per_1m`.
 * Mirrors pi's request-wide tier rule. Correct only because the input
 * estimate includes cached prefix tokens (SP-302, F19).
 */

import type { ModelProfile } from '../../../types/index.js';
import {
  costTiersOf,
  withAdjustment,
  type CostTier,
  type PriceContext,
  type PriceQuote,
  type PricingStage,
} from '../types.js';

export function selectCostTier(
  tiers: readonly CostTier[] | undefined,
  estimatedInputTokens: number,
): CostTier | undefined {
  if (!tiers) return undefined;
  let best: CostTier | undefined;
  for (const tier of tiers) {
    if (!(tier.avg_per_1m > 0) || !(tier.input_tokens_above >= 0)) continue; // skip invalid, like the base rate
    if (tier.input_tokens_above < estimatedInputTokens) {
      if (!best || tier.input_tokens_above > best.input_tokens_above) best = tier;
    }
  }
  return best;
}

export class TieredRateStage implements PricingStage {
  readonly id = 'tiered-rate';

  apply(quote: PriceQuote, model: ModelProfile, ctx: PriceContext): PriceQuote {
    const tier = selectCostTier(costTiersOf(model), ctx.estimatedInputTokens);
    if (!tier) return quote;
    return withAdjustment(
      quote,
      { api_per_1m: tier.avg_per_1m, effective_per_1m: tier.avg_per_1m },
      {
        stage: this.id,
        kind: 'replace',
        value: tier.avg_per_1m,
        reason_code: 'tiered_rate',
        detail: {
          input_tokens_above: tier.input_tokens_above,
          estimated_input_tokens: ctx.estimatedInputTokens,
        },
      },
    );
  }
}
