/**
 * Excluding a model is only useful when another one can take the turn.
 *
 * Without an alternative the exclusions are lifted, so the turn reaches the
 * provider as it would without quota pricing: either some quota is left, or
 * the provider's own error says when it returns. Models that are merely close
 * to their limit (`quota_excluded`) come first; a locked provider is tried
 * only when nothing else is left.
 */

import type { ModelProfile } from '../../types/index.js';
import { withAdjustment, type PriceQuote } from './types.js';

export const NO_ALTERNATIVE_REASON = 'quota_excluded_no_alternative';

/** The reason a quote is excluded, or `undefined` when it is not. */
export function exclusionReasonOf(quote: PriceQuote | undefined): string | undefined {
  if (!quote?.excluded) return undefined;
  return [...quote.adjustments].reverse().find((a) => a.kind === 'exclude')?.reason_code;
}

export function liftExclusionsWithoutAlternative(
  fleet: readonly ModelProfile[],
  quotes: ReadonlyMap<string, PriceQuote>,
  /** Whether a model could take this turn, quota aside. */
  canServe: (model: ModelProfile) => boolean,
): ReadonlyMap<string, PriceQuote> {
  const able = fleet.filter((model) => model.healthy !== false && canServe(model));
  const excluded = able.filter((model) => quotes.get(model.id)?.excluded);
  if (excluded.length === 0 || excluded.length < able.length) return quotes;

  const unlocked = excluded.filter(
    (model) => exclusionReasonOf(quotes.get(model.id)) !== 'quota_locked',
  );
  const out = new Map(quotes);
  for (const model of unlocked.length > 0 ? unlocked : excluded) {
    const quote = out.get(model.id)!;
    if (!quote.excluded) continue; // a second provider with the same id
    const lifted = withAdjustment(quote, { excluded: false }, {
      stage: 'no-alternative',
      kind: 'unexclude',
      reason_code: NO_ALTERNATIVE_REASON,
    });
    out.set(model.id, Object.freeze({ ...lifted, adjustments: Object.freeze(lifted.adjustments) }));
  }
  return out;
}
