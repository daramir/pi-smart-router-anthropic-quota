/**
 * `ForceExemptionStage`. Wired with the quota stage.
 *
 * A `/model` force always wins: if the forced model's quote is excluded, the
 * stage un-excludes it and records `quota_excluded_force_honored`, so an explicit
 * force keeps working. The router is expected to log a warning.
 */

import type { ModelProfile } from '../../../types/index.js';
import { withAdjustment, type PriceContext, type PriceQuote, type PricingStage } from '../types.js';

export const FORCE_HONORED_REASON = 'quota_excluded_force_honored';

export class ForceExemptionStage implements PricingStage {
  readonly id = 'force-exemption';

  apply(quote: PriceQuote, model: ModelProfile, ctx: PriceContext): PriceQuote {
    if (!quote.excluded || ctx.forceModelId === undefined || ctx.forceModelId !== model.id) {
      return quote;
    }
    return withAdjustment(quote, { excluded: false }, {
      stage: this.id,
      kind: 'unexclude',
      reason_code: FORCE_HONORED_REASON,
    });
  }
}
