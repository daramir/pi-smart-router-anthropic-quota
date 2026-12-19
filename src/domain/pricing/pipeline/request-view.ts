/**
 * Per-request priced view: ONE producer, TWO channels.
 *
 *   1. quotes   = pipeline.quoteFleet(fleet, ctx)            single producer,
 *                 with exclusions lifted when nothing else can take the turn
 *   2. fleet    = projectPricedFleet(fleet, quotes)           channel A
 *   3. resolver = new QuotedPriceResolver(quotes, fallback)   channel B
 *
 * Step 4 (fleet filters, e.g. the soft limit) is applied by the composition
 * root on `fleet` and is not part of this function.
 *
 * Invariant (property-tested in pricing-pipeline.test.ts): for every `p` in `fleet`,
 *   resolver.rate(p).cost_per_1m_tokens === p.pricing.fallback_cost_per_1m
 *   resolver.rate(p).api_cost_per_1m    === quotes.get(p.id).api_per_1m
 */

import type { ModelProfile } from '../../types/index.js';
import type { PriceResolverPort } from '../resolver/port.js';
import { QuotedPriceResolver } from '../resolver/quoted-price-resolver.js';
import { liftExclusionsWithoutAlternative } from './no-alternative.js';
import { projectPricedFleet } from './project-priced-fleet.js';
import type { PriceContext, PriceQuote, PricingPipeline } from './types.js';

export interface PricedRequestView {
  readonly fleet: readonly ModelProfile[];
  readonly priceResolver: QuotedPriceResolver;
  readonly quotes: ReadonlyMap<string, PriceQuote>;
}

export function buildPricedRequestView(
  fleet: readonly ModelProfile[],
  pipeline: PricingPipeline,
  ctx: PriceContext,
  fallback: PriceResolverPort,
  /** Whether a model could take this turn, quota aside; default: every model. */
  canServe: (model: ModelProfile) => boolean = () => true,
): PricedRequestView {
  const quotes = liftExclusionsWithoutAlternative(fleet, pipeline.quoteFleet(fleet, ctx), canServe);
  return {
    fleet: projectPricedFleet(fleet, quotes),
    priceResolver: new QuotedPriceResolver(quotes, fallback),
    quotes,
  };
}
