/**
 * `PriceResolverPort`: what domain code calls instead of
 * `resolvePrice(model, catalog)`. Channel B of the priced request view.
 */

import type { ModelProfile, PriceCatalog } from '../../types/index.js';
import type { PriceQuote } from '../pipeline/types.js';
import type { ResolvedPrice } from '../price-resolution.js';

export interface ResolvedRate extends ResolvedPrice {
  /** Real API-equivalent rate; equals `cost_per_1m_tokens` for the catalog resolver. */
  readonly api_cost_per_1m: number;
}

export interface PriceResolverPort {
  rate(model: ModelProfile): ResolvedRate;
  /** The full quote behind a rate, when the request was priced by a pipeline. */
  quoteFor?(modelId: string): PriceQuote | undefined;
}

/**
 * What price-reading domain functions accept: a
 * `PriceResolverPort` (the routing context passes `context.prices`) or,
 * for library API compatibility, a bare catalog / `null`, which behaves
 * exactly as `CatalogPriceResolver`.
 */
export type PriceInput = PriceResolverPort | PriceCatalog | null;

export function isPriceResolver(input: PriceInput | undefined): input is PriceResolverPort {
  return (
    input !== null &&
    input !== undefined &&
    typeof (input as Partial<PriceResolverPort>).rate === 'function'
  );
}
