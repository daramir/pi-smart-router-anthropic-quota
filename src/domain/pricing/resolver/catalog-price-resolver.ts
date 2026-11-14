/** Upstream behaviour: `resolvePrice` plus `api_cost_per_1m === cost_per_1m_tokens`. */

import type { ModelProfile, PriceCatalog } from '../../types/index.js';
import { resolvePrice } from '../price-resolution.js';
import type { PriceResolverPort, ResolvedRate } from './port.js';

export class CatalogPriceResolver implements PriceResolverPort {
  constructor(private readonly catalog: PriceCatalog | null) {}

  rate(model: ModelProfile): ResolvedRate {
    const resolved = resolvePrice(model, this.catalog);
    return { ...resolved, api_cost_per_1m: resolved.cost_per_1m_tokens };
  }
}
