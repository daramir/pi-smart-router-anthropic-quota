/**
 * A pin the pinner dropped as `pinned_model_unhealthy` is attributed to the
 * subscription quota only when the dropped model's quote was excluded by the
 * quota stage. Everything else keeps its reason.
 */
import { describe, expect, it } from 'vitest';

import {
  attributePinBreak,
  type PriceAdjustment,
  type PriceQuote,
} from '../../../src/domain/pricing/pipeline/index.js';

const base: PriceAdjustment = { stage: 'catalog-base', kind: 'base', value: 6, reason_code: 'catalog' };
const exclude = (reason_code: string): PriceAdjustment => ({ stage: 'subscription-quota', kind: 'exclude', reason_code });

function quote(excluded: boolean, ...adjustments: PriceAdjustment[]): PriceQuote {
  return {
    model_id: 'claude-sonnet-5-5',
    api_per_1m: 6,
    effective_per_1m: 6,
    source: 'registry',
    excluded,
    adjustments: [base, ...adjustments],
  };
}

describe('attributePinBreak', () => {
  it('an excluded quote over quota → quota_excluded', () => {
    expect(attributePinBreak('pinned_model_unhealthy', quote(true, exclude('quota_excluded')))).toBe('quota_excluded');
  });

  it('a locked quote → quota_locked', () => {
    expect(attributePinBreak('pinned_model_unhealthy', quote(true, exclude('quota_locked')))).toBe('quota_locked');
  });

  it('no quote (no view, or a model the view does not price) keeps the generic reason', () => {
    expect(attributePinBreak('pinned_model_unhealthy', undefined)).toBe('pinned_model_unhealthy');
  });

  it('a quote that is not excluded keeps the generic reason (unhealthy for another cause)', () => {
    expect(attributePinBreak('pinned_model_unhealthy', quote(false))).toBe('pinned_model_unhealthy');
  });

  it('a force-honoured quote is not excluded, so it keeps the generic reason', () => {
    const forced = quote(false, exclude('quota_excluded'), {
      stage: 'force-exemption',
      kind: 'unexclude',
      reason_code: 'quota_excluded_force_honored',
    });
    expect(attributePinBreak('pinned_model_unhealthy', forced)).toBe('pinned_model_unhealthy');
  });

  it('an exclusion by a non-quota stage keeps the generic reason', () => {
    expect(attributePinBreak('pinned_model_unhealthy', quote(true, exclude('soft_limit')))).toBe(
      'pinned_model_unhealthy',
    );
  });

  it('other break reasons are never re-attributed', () => {
    expect(attributePinBreak('compaction', quote(true, exclude('quota_excluded')))).toBe('compaction');
  });
});
