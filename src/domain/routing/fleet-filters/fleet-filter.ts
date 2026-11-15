/**
 * Fleet filters: drop candidates from the priced fleet before routing (for
 * example a soft context limit). They run after pricing, on the projected
 * fleet, and never change prices.
 */

import type { PriceQuote } from '../../pricing/pipeline/types.js';
import type { ModelProfile, RoutingRequest } from '../../types/index.js';

export interface FleetFilterContext {
  readonly request: RoutingRequest;
  readonly now: Date;
  readonly quotes: ReadonlyMap<string, PriceQuote>;
}

export interface FleetFilter {
  readonly id: string;
  filter(fleet: readonly ModelProfile[], ctx: FleetFilterContext): readonly ModelProfile[];
}
