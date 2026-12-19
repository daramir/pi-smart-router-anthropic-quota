/**
 * Soft limit fleet filter.
 *
 * Drops models whose soft input-token limit is exceeded by the request's
 * estimated input tokens, unless the model is the last healthy model of its
 * native tier (`soft_limit_kept_last_resort`).
 *
 * The limit is `routing.soft_max_input_tokens` (a user override) or, without
 * one, `floor(margin × min(cost_tiers.input_tokens_above))`.
 */

import { costTiersOf } from '../../pricing/pipeline/types.js';
import type { ModelProfile, RoutingRequest } from '../../types/index.js';
import type { FleetFilter, FleetFilterContext } from './fleet-filter.js';

export interface SoftLimitFilterOptions {
  /** Multiplier applied to the smallest tier threshold; default 0.9 in config. */
  readonly margin: number;
  /** When true, derive the limit from `pricing.cost_tiers`. */
  readonly fromPriceTiers: boolean;
}

function estimatedInputTokens(request: RoutingRequest): number {
  return request.estimated_input_tokens ?? Math.ceil(request.prompt_text.length / 4);
}

function computeSoftMax(model: ModelProfile, options: SoftLimitFilterOptions): number | undefined {
  const override = model.routing?.soft_max_input_tokens;
  if (override !== undefined) return override;
  if (!options.fromPriceTiers) return undefined;
  const tiers = costTiersOf(model);
  if (!tiers || tiers.length === 0) return undefined;

  let minAbove = Infinity;
  for (const tier of tiers) {
    if (!(tier.avg_per_1m > 0) || !(tier.input_tokens_above >= 0)) continue;
    if (tier.input_tokens_above < minAbove) {
      minAbove = tier.input_tokens_above;
    }
  }

  if (!isFinite(minAbove)) return undefined;
  return Math.floor(options.margin * minAbove);
}

export class SoftLimitFilter implements FleetFilter {
  readonly id = 'soft-limit';

  constructor(private readonly options: SoftLimitFilterOptions) {}

  filter(fleet: readonly ModelProfile[], ctx: FleetFilterContext): readonly ModelProfile[] {
    const tokens = estimatedInputTokens(ctx.request);

    // Compute soft-max for every model.
    const softMaxes = new Map<string, number | undefined>();
    for (const model of fleet) {
      softMaxes.set(model.id, computeSoftMax(model, this.options));
    }

    const exceeds = (model: ModelProfile): boolean => {
      const sm = softMaxes.get(model.id);
      return sm !== undefined && tokens > sm;
    };

    // Only healthy models matter for last-resort logic.
    const healthy = (model: ModelProfile): boolean => model.healthy !== false;

    // Group healthy models by tier.
    const byTier = new Map<string, ModelProfile[]>();
    for (const model of fleet) {
      if (!healthy(model)) continue;
      const arr = byTier.get(model.tier) ?? [];
      arr.push(model);
      byTier.set(model.tier, arr);
    }

    // For each tier, if no healthy model passes the soft limit, keep the
    // first healthy model that exceeds it as last resort.
    const lastResortIds = new Set<string>();
    for (const [, models] of byTier) {
      const hasPassing = models.some((m) => !exceeds(m));
      if (!hasPassing) {
        const first = models.find((m) => exceeds(m));
        if (first) lastResortIds.add(first.id);
      }
    }

    return fleet.filter((model) => {
      if (!healthy(model)) return true;
      if (!exceeds(model)) return true;
      return lastResortIds.has(model.id);
    });
  }
}
