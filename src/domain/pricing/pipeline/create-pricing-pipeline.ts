/**
 * `createPricingPipeline`.
 *
 * Runs the base stage, then each stage in array order. Quotes are frozen so no
 * consumer can mutate a price another consumer reads.
 */

import type { ModelProfile } from '../../types/index.js';
import type {
  PriceContext,
  PriceQuote,
  PricingBaseStage,
  PricingPipeline,
  PricingStage,
} from './types.js';

/**
 * Fixed stage order. Stages not wired are simply absent; the ones that
 * are wired must appear in this relative order.
 */
export const PRICING_STAGE_ORDER = [
  'tiered-rate',
  'subscription-quota',
  'force-exemption',
] as const;

export interface CreatePricingPipelineOptions {
  /** Called when `quoteFleet` sees a duplicate model id (first profile wins). */
  readonly onDuplicateModelId?: ((modelId: string) => void) | undefined;
}

export function assertStageOrder(stages: readonly PricingStage[]): void {
  let last = -1;
  for (const stage of stages) {
    const idx = (PRICING_STAGE_ORDER as readonly string[]).indexOf(stage.id);
    if (idx === -1) {
      throw new Error(`Unknown pricing stage id "${stage.id}"`);
    }
    if (idx <= last) {
      throw new Error(
        `Pricing stage "${stage.id}" is out of order; expected order: ${PRICING_STAGE_ORDER.join(' → ')}`,
      );
    }
    last = idx;
  }
}

function freezeQuote(quote: PriceQuote): PriceQuote {
  if (Object.isFrozen(quote)) return quote;
  for (const adj of quote.adjustments) {
    if (adj.detail) Object.freeze(adj.detail);
    Object.freeze(adj);
  }
  Object.freeze(quote.adjustments);
  return Object.freeze(quote);
}

export function createPricingPipeline(
  base: PricingBaseStage,
  stages: readonly PricingStage[],
  options: CreatePricingPipelineOptions = {},
): PricingPipeline {
  assertStageOrder(stages);
  const ordered = [...stages];

  const quote = (model: ModelProfile, ctx: PriceContext): PriceQuote => {
    let q = base.base(model, ctx);
    for (const stage of ordered) {
      q = stage.apply(q, model, ctx);
    }
    return freezeQuote(q);
  };

  return {
    quote,
    quoteFleet(fleet, ctx) {
      const out = new Map<string, PriceQuote>();
      for (const model of fleet) {
        if (out.has(model.id)) {
          options.onDuplicateModelId?.(model.id);
          continue;
        }
        out.set(model.id, quote(model, ctx));
      }
      return out;
    },
  };
}
