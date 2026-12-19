/**
 * `TierSelector`: an eligibility policy and a strategy bound to one request's
 * prices and turn type. Every site that asks "which model serves this tier?"
 * goes through it, so they all give the same answer.
 */

import { CatalogPriceResolver } from '../../pricing/resolver/catalog-price-resolver.js';
import type { PriceResolverPort } from '../../pricing/resolver/port.js';
import type { ModelProfile, Tier, TurnType } from '../../types/index.js';
import { NativeTierEligibility } from './eligibility.js';
import { CheapestStrategy } from './strategies.js';
import type { TierEligibilityPolicy, TierSelectionStrategy } from './types.js';

const NATIVE = new NativeTierEligibility();
const CHEAPEST = new CheapestStrategy();

export interface TierSelectionPorts {
  /** Omitted → the cheapest model wins (upstream behaviour). */
  readonly tierSelection?: TierSelectionStrategy;
  /** Omitted → a model serves its own tier only (upstream behaviour). */
  readonly tierEligibility?: TierEligibilityPolicy;
}

export class TierSelector {
  constructor(
    private readonly ports: TierSelectionPorts,
    private readonly prices: PriceResolverPort,
    private readonly turnType: TurnType,
  ) {}

  isEligible(model: ModelProfile, tier: Tier): boolean {
    return (this.ports.tierEligibility ?? NATIVE).isEligible(model, tier, this.context(tier));
  }

  /** Healthy models that may serve `tier`, in fleet order. */
  candidates(fleet: readonly ModelProfile[], tier: Tier): readonly ModelProfile[] {
    return fleet.filter((m) => m.healthy !== false && this.isEligible(m, tier));
  }

  /** The winner among models already narrowed to `tier`. */
  select(candidates: readonly ModelProfile[], tier: Tier): ModelProfile | undefined {
    return (this.ports.tierSelection ?? CHEAPEST).select(candidates, this.context(tier));
  }

  pick(fleet: readonly ModelProfile[], tier: Tier): ModelProfile | undefined {
    return this.select(this.candidates(fleet, tier), tier);
  }

  private context(tier: Tier) {
    return { turnType: this.turnType, tier, prices: this.prices };
  }
}

/** Native tiers, cheapest model: what every caller gets unless one is passed. */
export const UPSTREAM_TIER_SELECTOR = new TierSelector(
  {},
  new CatalogPriceResolver(null),
  'unknown',
);
