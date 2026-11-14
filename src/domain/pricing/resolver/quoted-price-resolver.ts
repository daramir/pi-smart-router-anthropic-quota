/**
 * Channel B: rates from the same quotes that produced the
 * projected fleet. Falls back to the injected resolver for models that were
 * not quoted (e.g. a profile looked up outside the request fleet).
 */

import type { ModelProfile } from '../../types/index.js';
import type { PriceQuote } from '../pipeline/types.js';
import type { PriceResolverPort, ResolvedRate } from './port.js';

export class QuotedPriceResolver implements PriceResolverPort {
  constructor(
    private readonly quotes: ReadonlyMap<string, PriceQuote>,
    private readonly fallback: PriceResolverPort,
  ) {}

  rate(model: ModelProfile): ResolvedRate {
    const q = this.quotes.get(model.id);
    if (!q) return this.fallback.rate(model);
    return {
      model_id: q.model_id,
      cost_per_1m_tokens: q.effective_per_1m,
      source: q.source,
      api_cost_per_1m: q.api_per_1m,
    };
  }

  quoteFor(modelId: string): PriceQuote | undefined {
    return this.quotes.get(modelId);
  }
}
