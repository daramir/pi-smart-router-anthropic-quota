/**
 * Tier selection ports: which models may serve a tier, and which of them wins.
 *
 * Implementations are chosen once by the composition root. Without any, the
 * upstream behaviour applies: a model serves its own tier, the cheapest wins.
 */

import type { PriceResolverPort } from '../../pricing/resolver/port.js';
import type { ModelProfile, Tier, TurnType } from '../../types/index.js';

export interface SelectionContext {
  readonly turnType: TurnType;
  /** The tier the turn is routed for. */
  readonly tier: Tier;
  readonly prices: PriceResolverPort;
}

export interface TierEligibilityPolicy {
  isEligible(model: ModelProfile, tier: Tier, ctx: SelectionContext): boolean;
}

export interface TierSelectionStrategy {
  readonly id: string;
  /** Never returns an unhealthy model; `undefined` when none is healthy. */
  select(
    candidates: readonly ModelProfile[],
    ctx: SelectionContext,
  ): ModelProfile | undefined;
}
