/** Quota pressure and multiplier boundaries. */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_QUOTA_MULTIPLIER_CONFIG as CFG,
  familyOf,
  quotaEntryHasData,
  quotaLocked,
  quotaPressure,
  stepMultiplier,
} from '../../../src/domain/pricing/quota-multiplier.js';
import { AGO_1H, IN_1H, NOW, entry, win } from './fixtures.js';

describe('stepMultiplier', () => {
  it.each([
    [0, 0.1],
    [0.5, 0.1],
    [0.7196, 0.1],
    [0.7198, 0.25],
    [0.8202, 0.25],
    [0.8204, 0.5],
    [0.9056, 0.5],
    [0.9058, 1],
    [0.9499, 1],
    [1.04, 1],
  ])('x = %s → m = %s', (x, m) => {
    expect(stepMultiplier(x, CFG)).toBe(m);
  });

  it('is monotone non-decreasing in x (no oscillation)', () => {
    let prev = 0;
    for (let x = 0; x <= 1.5; x += 0.0005) {
      const m = stepMultiplier(x, CFG);
      expect(m).toBeGreaterThanOrEqual(prev);
      prev = m;
    }
  });

  it('respects a custom floor and steps', () => {
    expect(stepMultiplier(0.1, { ...CFG, floor: 0.25, steps: [0.25, 1] })).toBe(0.25);
    expect(stepMultiplier(0.8, { ...CFG, exponent: 1, steps: [0.5, 1] })).toBe(1);
  });
});

describe('quotaPressure', () => {
  it('takes the max of 5h and 7d', () => {
    expect(quotaPressure(entry(), undefined, NOW)).toBe(0.46);
    expect(quotaPressure(entry({ seven_day: win(0.7) }), undefined, NOW)).toBe(0.7);
  });

  it('treats a window whose resets_at has passed as 0 (local reset inference)', () => {
    const e = entry({ five_hour: win(0.99, AGO_1H), seven_day: win(0.2) });
    expect(quotaPressure(e, undefined, NOW)).toBe(0.2);
  });

  it('a family cap wins for its family only', () => {
    const e = entry({ families: { opus: win(0.9), sonnet: null } });
    expect(quotaPressure(e, 'opus', NOW)).toBe(0.9);
    expect(quotaPressure(e, 'sonnet', NOW)).toBe(0.46);
    expect(quotaPressure(e, undefined, NOW)).toBe(0.46);
  });

  it('null windows count as 0', () => {
    expect(quotaPressure(entry({ five_hour: null, seven_day: null }), undefined, NOW)).toBe(0);
  });

  it('familyOf', () => {
    expect(familyOf('claude-opus-5-5')).toBe('opus');
    expect(familyOf('anthropic/claude-sonnet-5')).toBe('sonnet');
    expect(familyOf('claude-haiku-5-5')).toBeUndefined();
  });
});

describe('quotaLocked / quotaEntryHasData', () => {
  it('locked window before reset locks; after reset does not', () => {
    expect(quotaLocked(entry({ five_hour: win(1, IN_1H, true) }), undefined, NOW)).toBe(true);
    expect(quotaLocked(entry({ five_hour: win(1, AGO_1H, true) }), undefined, NOW)).toBe(false);
  });

  it('an active lock hint locks even without an entry; an expired one does not', () => {
    expect(quotaLocked(undefined, undefined, NOW, new Date(IN_1H))).toBe(true);
    expect(quotaLocked(undefined, undefined, NOW, new Date(AGO_1H))).toBe(false);
  });

  it('family lock applies only to that family', () => {
    const e = entry({ families: { opus: win(1, IN_1H, true), sonnet: null } });
    expect(quotaLocked(e, 'opus', NOW)).toBe(true);
    expect(quotaLocked(e, 'sonnet', NOW)).toBe(false);
  });

  it('family caps alone are not "data"', () => {
    expect(
      quotaEntryHasData(entry({ five_hour: null, seven_day: null, families: { opus: win(0.5), sonnet: null } })),
    ).toBe(false);
    expect(quotaEntryHasData(entry())).toBe(true);
    expect(quotaEntryHasData(undefined)).toBe(false);
  });
});
