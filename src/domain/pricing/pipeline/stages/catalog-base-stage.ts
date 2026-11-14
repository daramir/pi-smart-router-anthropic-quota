/**
 * `CatalogBaseStage`: the existing `resolvePrice` cascade
 * (override → registry → YAML fallback). Always first when a pipeline exists.
 * `api_per_1m === effective_per_1m === resolvePrice(model, catalog)`.
 */

import type { ModelProfile, PriceCatalog } from '../../../types/index.js';
import { resolvePrice } from '../../price-resolution.js';
import type { PriceQuote, PricingBaseStage } from '../types.js';

export class CatalogBaseStage implements PricingBaseStage {
  readonly id = 'catalog-base';

  constructor(private readonly catalog: PriceCatalog | null) {}

  base(model: ModelProfile): PriceQuote {
    const resolved = resolvePrice(model, this.catalog);
    const rate = resolved.cost_per_1m_tokens;
    return {
      model_id: model.id,
      api_per_1m: rate,
      effective_per_1m: rate,
      source: resolved.source,
      excluded: false,
      adjustments: [
        { stage: this.id, kind: 'base', value: rate, reason_code: `price_${resolved.source}` },
      ],
    };
  }
}
