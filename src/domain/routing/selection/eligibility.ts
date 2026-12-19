/** Tier eligibility policies. */

import { quotaMultiplierOf } from '../../pricing/pipeline/types.js';
import type { ModelProfile, Tier } from '../../types/index.js';
import type { SelectionContext, TierEligibilityPolicy } from './types.js';

/** Upstream behaviour: a model serves exactly its own tier. */
export class NativeTierEligibility implements TierEligibilityPolicy {
  isEligible(model: ModelProfile, tier: Tier): boolean {
    return model.tier === tier;
  }
}

/**
 * Own tier, or an `also_eligible` rule for the tier whose condition holds.
 *
 * The condition compares the model's quota multiplier on this request. A model
 * without one (quota pricing off, no quota data, pay-per-token) counts as 1,
 * the full price.
 */
export class RuleBasedTierEligibility implements TierEligibilityPolicy {
  isEligible(model: ModelProfile, tier: Tier, ctx: SelectionContext): boolean {
    if (model.tier === tier) return true;
    const rules = model.routing?.also_eligible;
    if (!rules || rules.length === 0) return false;
    const multiplier = quotaMultiplierOf(ctx.prices.quoteFor?.(model.id)) ?? 1;
    return rules.some(
      (rule) => rule.tier === tier && multiplier <= rule.when.max_quota_multiplier,
    );
  }
}
