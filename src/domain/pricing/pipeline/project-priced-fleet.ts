/**
 * Channel A: project quotes onto NEW profiles so the existing raw
 * readers of `pricing.fallback_cost_per_1m` see effective prices with no
 * edits, and excluded models become `healthy: false` (so session pins drop).
 *
 * Input profiles are never mutated. Unquoted profiles are passed through.
 */

import type { ModelProfile } from '../../types/index.js';
import type { PriceQuote } from './types.js';

export function projectPricedFleet(
  fleet: readonly ModelProfile[],
  quotes: ReadonlyMap<string, PriceQuote>,
): ModelProfile[] {
  return fleet.map((model) => {
    const q = quotes.get(model.id);
    if (!q) return model;
    const healthy = q.excluded ? false : model.healthy;
    if (
      q.effective_per_1m === model.pricing.fallback_cost_per_1m &&
      healthy === model.healthy
    ) {
      return model;
    }
    return {
      ...model,
      pricing: { ...model.pricing, fallback_cost_per_1m: q.effective_per_1m },
      ...(healthy === undefined ? {} : { healthy }),
    };
  });
}
