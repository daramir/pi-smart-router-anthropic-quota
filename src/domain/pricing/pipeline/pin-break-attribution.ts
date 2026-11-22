/**
 * Attribute a dropped pin to the subscription quota.
 *
 * The pinner knows nothing about quotas: it drops a pin whose model is not in
 * the healthy fleet with the generic `pinned_model_unhealthy`. When the turn
 * had a priced view, the dropped model's quote tells why it was unhealthy:
 * an `exclude` adjustment from the quota stage. Anything else (no view, no
 * quote, not excluded, a non-quota exclusion) keeps the reason it came with.
 */

import type { PinBreakReason } from '../../types/index.js';
import type { PriceQuote } from './types.js';

export const QUOTA_PIN_BREAK_REASONS = ['quota_excluded', 'quota_locked'] as const;
export type QuotaPinBreakReason = (typeof QUOTA_PIN_BREAK_REASONS)[number];

export function isQuotaPinBreakReason(reason: string): reason is QuotaPinBreakReason {
  return (QUOTA_PIN_BREAK_REASONS as readonly string[]).includes(reason);
}

export function attributePinBreak(
  reason: PinBreakReason,
  droppedModelQuote: PriceQuote | undefined,
): PinBreakReason {
  if (reason !== 'pinned_model_unhealthy' || !droppedModelQuote?.excluded) {
    return reason;
  }
  const exclusion = [...droppedModelQuote.adjustments].reverse().find((a) => a.kind === 'exclude');
  return exclusion && isQuotaPinBreakReason(exclusion.reason_code) ? exclusion.reason_code : reason;
}
