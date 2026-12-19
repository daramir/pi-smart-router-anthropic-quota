/**
 * Soft limit fleet filter.
 *
 * Drops models whose soft input-token limit is exceeded by the request's
 * estimated input tokens, unless the model is the last healthy model of its
 * native tier (`soft_limit_kept_last_resort`). A forced model is never dropped.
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
    // An explicit choice wins, as in the context-fit and tool-history guards.
    if (ctx.request.force_model_id) return fleet;

    // When two providers offer the same id, calls go to the first one, so its
    // limit decides for the id.
    const tokens = estimatedInputTokens(ctx.request);
    const exceeds = new Map<string, boolean>();
    for (const model of fleet) {
      if (exceeds.has(model.id)) continue;
      const softMax = computeSoftMax(model, this.options);
      exceeds.set(model.id, softMax !== undefined && tokens > softMax);
    }

    // Unhealthy models pass through and never count as the last one of a tier.
    const dropped = new Set(
      fleet.filter((m) => m.healthy !== false && exceeds.get(m.id)),
    );
    // Keep the first model of each tier that would otherwise lose all of them.
    for (const tier of new Set([...dropped].map((m) => m.tier))) {
      const healthy = fleet.filter((m) => m.tier === tier && m.healthy !== false);
      if (healthy.every((m) => dropped.has(m))) dropped.delete(healthy[0]!);
    }
    return dropped.size === 0 ? fleet : fleet.filter((m) => !dropped.has(m));
  }
}
