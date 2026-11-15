/** Quota pressure and multiplier boundaries. */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_QUOTA_MULTIPLIER_CONFIG as CFG,
  elapsedShare,
  familyOf,
  paceOf,
  pacePressure,
  quotaEntryHasData,
  quotaLocked,
  quotaPace,
  quotaPressure,
  stepMultiplier,
  windowLengthS,
  type QuotaMultiplierConfig,
} from '../../../src/domain/pricing/quota-multiplier.js';
import type { QuotaProviderEntry } from '../../../src/domain/types/quota-snapshot.js';
import { DEFAULT_USER_CONFIG, UserConfigSchema } from '../../../src/domain/types/user-config.js';
import { AGO_1H, IN_1H, NOW, entry, rng, win } from './fixtures.js';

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

// ─── Pace ───────────────────────────────────────────────────────────────────

describe('pace', () => {
  const FETCHED = '2026-11-14T11:00:00Z';
  const fetchedMs = Date.parse(FETCHED);
  const at = (leftS: number) => new Date(fetchedMs + leftS * 1000).toISOString();
  const H = 3600;
  const D = 86400;
  const ON: QuotaMultiplierConfig = UserConfigSchema.parse({
    anthropic_quota: { multiplier: { pace: { five_hour: { enabled: true }, seven_day: { enabled: true } } } },
  }).anthropic_quota.multiplier;
  const PACE = ON.pace!;
  const mOf = (e: QuotaProviderEntry, now = NOW, cfg = ON) =>
    stepMultiplier(quotaPressure(e, undefined, now), cfg, quotaPace(e, undefined, now, cfg.pace)?.y ?? 0);
  const fiveH = (u: number, leftS: number) =>
    entry({ fetched_at: FETCHED, five_hour: win(u, at(leftS)), seven_day: null });
  const week = (u: number, dayElapsed: number) =>
    entry({ fetched_at: FETCHED, five_hour: null, seven_day: win(u, at((7 - dayElapsed) * D)) });

  it('window lengths: 5h, and 7d for weekly and family windows', () => {
    expect(windowLengthS('five_hour')).toBe(18_000);
    expect(windowLengthS('seven_day')).toBe(604_800);
    expect(windowLengthS('opus')).toBe(604_800);
  });

  it('elapsed share is measured at fetched_at and clamped', () => {
    expect(elapsedShare(win(0.5, at(3 * H)), FETCHED, 5 * H)).toBeCloseTo(0.4);
    expect(elapsedShare(win(0.5, at(6 * H)), FETCHED, 5 * H)).toBe(0);
    expect(elapsedShare(win(0.5, null), FETCHED, 5 * H)).toBeNull();
    expect(elapsedShare(win(0.5, at(H)), null, 5 * H)).toBeNull();
  });

  // worked examples, 5h window
  it.each([
    [0.49, 1 * H + 51 * 60, 0.1],
    [0.49, 3 * H, 0.1],
    [0.49, 4 * H, 1],
    [0.49, 4 * H + 45 * 60, 1],
    [0.8, 2.5 * H, 0.5],
    [0.8, 20 * 60, 0.25],
    [0.3, 2 * H + 57 * 60, 0.1],
  ])('5h: u = %s with %ss left → m = %s', (u, left, m) => {
    expect(mOf(fiveH(u, left), new Date(fetchedMs))).toBe(m);
  });

  // worked examples, weekly window
  it.each([
    [0.1, 0.5, 0.1],
    [0.2, 1, 0.25],
    [0.35, 2, 0.1],
    [0.45, 2, 0.5],
    [0.6, 3, 0.25],
    [0.7, 4, 0.1],
    [0.8, 4, 0.25],
    [0.85, 6, 0.5],
    [0.06, 7 - 38 / 24, 0.1],
  ])('7d: u = %s at day %s → m = %s', (u, day, m) => {
    expect(mOf(week(u, day), new Date(fetchedMs))).toBe(m);
  });

  it('no pace config, or both windows disabled → identical to raw', () => {
    const e = fiveH(0.49, 4.75 * H);
    expect(quotaPace(e, undefined, NOW, undefined)).toBeNull();
    expect(quotaPace(e, undefined, NOW, DEFAULT_USER_CONFIG.anthropic_quota.multiplier.pace)).toBeNull();
    expect(mOf(e, NOW, CFG)).toBe(stepMultiplier(0.49, CFG));
  });

  it('gain 0 ≡ raw for 1,000 seeded inputs', () => {
    const next = rng(13);
    const zero = { ...ON, pace: { five_hour: { ...PACE.five_hour, gain: 0 }, seven_day: { ...PACE.seven_day, gain: 0 } } };
    for (let i = 0; i < 1000; i++) {
      const e = entry({
        fetched_at: FETCHED,
        five_hour: win(next() * 0.95, at(next() * 5 * H)),
        seven_day: win(next() * 0.95, at(next() * 7 * D)),
      });
      const now = new Date(fetchedMs);
      expect(mOf(e, now, zero)).toBe(stepMultiplier(quotaPressure(e, undefined, now), CFG));
    }
  });

  it('only raises m, and is monotone in u at fixed e and non-increasing in e at fixed u', () => {
    const next = rng(7);
    const cfg = PACE.seven_day;
    for (let i = 0; i < 1000; i++) {
      const u = next();
      const e = next();
      const y = pacePressure(paceOf(u, e, cfg), cfg);
      expect(y).toBeGreaterThanOrEqual(0);
      expect(y).toBeLessThanOrEqual(1);
      expect(pacePressure(paceOf(Math.min(1, u + 0.01), e, cfg), cfg)).toBeGreaterThanOrEqual(y);
      expect(pacePressure(paceOf(u, Math.min(1, e + 0.01), cfg), cfg)).toBeLessThanOrEqual(y);
    }
    for (const [u, left] of [[0.1, 4 * H], [0.49, H], [0.9, 10 * 60]] as const) {
      expect(mOf(fiveH(u, left), new Date(fetchedMs))).toBeGreaterThanOrEqual(stepMultiplier(u, CFG));
    }
  });

  it('min_elapsed damps the start of a window', () => {
    const cfg = PACE.five_hour;
    expect(paceOf(0.05, 0, cfg)).toBeCloseTo(0.5);
    expect(paceOf(0.05, 0.01, { ...cfg, min_elapsed: 0.01 })).toBeCloseTo(5);
    // weekly: 10% in the first half day is within the one-day floor
    expect(quotaPace(week(0.1, 0.5), undefined, NOW, PACE)!.y).toBe(0);
  });

  it('e is measured at fetched_at: a later now gives the same reading', () => {
    const e = fiveH(0.49, 4 * H);
    expect(quotaPace(e, undefined, new Date(fetchedMs), PACE)).toEqual(
      quotaPace(e, undefined, new Date(fetchedMs + 3 * H), PACE),
    );
  });

  it('a window that already reset, or has no resets_at, is skipped', () => {
    expect(quotaPace(fiveH(0.49, 60), undefined, new Date(fetchedMs + 120_000), PACE)).toBeNull();
    const noReset = entry({ fetched_at: FETCHED, five_hour: win(0.49, null), seven_day: null });
    expect(quotaPace(noReset, undefined, NOW, PACE)).toBeNull();
  });

  it('per window: the fastest-filling window wins; family windows use the 7d clock', () => {
    const e = entry({
      fetched_at: FETCHED,
      five_hour: win(0.2, at(2.5 * H)),
      seven_day: win(0.45, at(5 * D)),
      families: { opus: win(0.6, at(5 * D)), sonnet: null },
    });
    expect(quotaPace(e, undefined, NOW, PACE)).toMatchObject({ window: 'seven_day' });
    expect(quotaPace(e, 'opus', NOW, PACE)).toMatchObject({ window: 'opus' });
    const fiveOnly = { ...PACE, seven_day: { ...PACE.seven_day, enabled: false } };
    expect(quotaPace(e, 'opus', NOW, fiveOnly)).toMatchObject({ window: 'five_hour', y: 0 });
  });
});
