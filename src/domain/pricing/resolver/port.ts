/**
 * `PriceResolverPort`: what domain code calls instead of
 * `resolvePrice(model, catalog)`. Channel B of the priced request view.
 */

import type { ModelProfile } from '../../types/index.js';
import type { ResolvedPrice } from '../price-resolution.js';

export interface ResolvedRate extends ResolvedPrice {
  /** Real API-equivalent rate; equals `cost_per_1m_tokens` for the catalog resolver. */
  readonly api_cost_per_1m: number;
}

export interface PriceResolverPort {
  rate(model: ModelProfile): ResolvedRate;
}
