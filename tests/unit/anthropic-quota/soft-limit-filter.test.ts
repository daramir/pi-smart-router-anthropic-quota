/**
 * SoftLimitFilter.
 */
import { describe, expect, it } from 'vitest';

import { SoftLimitFilter } from '../../../src/domain/routing/fleet-filters/soft-limit-filter.js';
import type { FleetFilterContext } from '../../../src/domain/routing/fleet-filters/fleet-filter.js';
import type { ModelProfile, RoutingRequest } from '../../../src/domain/types/index.js';

const request = (tokens: number): RoutingRequest => ({
  request_id: 'r1',
  session_id: 's1',
  prompt_text: 'x'.repeat(tokens * 4),
  turn_type: 'main_loop',
  estimated_input_tokens: tokens,
});

const ctx = (tokens: number): FleetFilterContext => ({
  request: request(tokens),
  now: new Date(),
  quotes: new Map(),
});

function model(
  id: string,
  tier: ModelProfile['tier'],
  costTiers: { input_tokens_above: number; avg_per_1m: number }[] | undefined,
  healthy = true,
): ModelProfile {
  return {
    id,
    provider: 'openrouter',
    tier,
    capabilities: { reasoning: 0.8, code_gen: 0.8, tool_use: 0.8 },
    pricing: {
      fallback_cost_per_1m: 1,
      ...(costTiers ? { cost_tiers: costTiers } : {}),
    } as ModelProfile['pricing'],
    ...(healthy ? {} : { healthy: false }),
  };
}

const HAiku = model('haiku', 'economical-cloud', [{ input_tokens_above: 100_000, avg_per_1m: 1.5 }]);
const DEEPSEEK = model('deepseek', 'economical-cloud', undefined);
const SONNET = model('sonnet', 'frontier-cloud', [{ input_tokens_above: 200_000, avg_per_1m: 14.25 }]);
const OPUS = model('opus', 'frontier-cloud', undefined);

const filter = new SoftLimitFilter({ margin: 0.9, fromPriceTiers: true });
const noDerived = new SoftLimitFilter({ margin: 0.9, fromPriceTiers: false });

describe('SoftLimitFilter', () => {
  it('passes every model when fromPriceTiers is false', () => {
    const fleet = [HAiku, DEEPSEEK, SONNET, OPUS];
    expect(noDerived.filter(fleet, ctx(150_000))).toEqual(fleet);
  });

  it('passes every model when estimated tokens are within all soft limits', () => {
    const fleet = [HAiku, DEEPSEEK, SONNET, OPUS];
    expect(filter.filter(fleet, ctx(50_000))).toEqual(fleet);
  });

  it('drops Haiku at 120k (soft limit 90k) but keeps DeepSeek (no tiers)', () => {
    const result = filter.filter([HAiku, DEEPSEEK], ctx(120_000));
    expect(result.map((m) => m.id)).toEqual(['deepseek']);
  });

  it('keeps Sonnet at 150k (soft limit 180k)', () => {
    expect(filter.filter([SONNET], ctx(150_000)).map((m) => m.id)).toEqual(['sonnet']);
  });

  it('drops Sonnet at 250k when another frontier model has no limit', () => {
    expect(filter.filter([SONNET, OPUS], ctx(250_000)).map((m) => m.id)).toEqual(['opus']);
  });

  it('keeps Sonnet at 250k as last resort when it is the only frontier model', () => {
    expect(filter.filter([SONNET], ctx(250_000)).map((m) => m.id)).toEqual(['sonnet']);
  });

  it('keeps the last healthy model of a tier as last resort', () => {
    // Only Haiku in economical-cloud; no DeepSeek. At 120k Haiku exceeds 90k
    // but it's the only healthy economical model, so it stays.
    const result = filter.filter([HAiku], ctx(120_000));
    expect(result.map((m) => m.id)).toEqual(['haiku']);
  });

  it('does not keep a last resort when another model in the same tier has no limit', () => {
    // DeepSeek has no derived soft limit, so it's the viable economical model.
    // Haiku is dropped because DeepSeek keeps the tier alive.
    const result = filter.filter([HAiku, DEEPSEEK], ctx(120_000));
    expect(result.map((m) => m.id)).toEqual(['deepseek']);
  });

  it('first failing model becomes last resort when all in tier fail', () => {
    const haiku2 = model('haiku2', 'economical-cloud', [{ input_tokens_above: 80_000, avg_per_1m: 2 }]);
    // Both Haiku (soft limit 90k) and haiku2 (soft limit 72k) fail at 95k.
    // The first in fleet order (Haiku) is kept as last resort.
    const result = filter.filter([HAiku, haiku2], ctx(95_000));
    expect(result.map((m) => m.id)).toEqual(['haiku']);
  });

  it('ignores unhealthy models for last-resort counting', () => {
    const sickDeepSeek = model('deepseek', 'economical-cloud', undefined, false);
    // DeepSeek is unhealthy, so Haiku is the only healthy economical model → last resort.
    // Unhealthy DeepSeek still passes through the filter (routing drops it later).
    const result = filter.filter([HAiku, sickDeepSeek], ctx(120_000));
    expect(result.map((m) => m.id)).toEqual(['haiku', 'deepseek']);
  });

  it('does not rescue unhealthy models that exceed the limit', () => {
    const sickHaiku = model('haiku', 'economical-cloud', [{ input_tokens_above: 100_000, avg_per_1m: 1.5 }], false);
    const result = filter.filter([sickHaiku, DEEPSEEK], ctx(120_000));
    // sickHaiku is unhealthy → passes through filter, then routing ignores it.
    // DeepSeek is healthy and has no limit → stays.
    expect(result.map((m) => m.id)).toEqual(['haiku', 'deepseek']);
  });

  it('models without cost tiers have no derived soft limit and always pass', () => {
    const result = filter.filter([OPUS], ctx(999_999));
    expect(result.map((m) => m.id)).toEqual(['opus']);
  });

  it('falls back to prompt_text / 4 when estimated_input_tokens is absent', () => {
    const r: RoutingRequest = {
      request_id: 'r1',
      session_id: 's1',
      prompt_text: 'x'.repeat(400_000),
      turn_type: 'main_loop',
    };
    const c: FleetFilterContext = { request: r, now: new Date(), quotes: new Map() };
    // estimated = 400_000 / 4 = 100_000. Haiku soft limit = 90k, so Haiku is dropped.
    const result = filter.filter([HAiku, DEEPSEEK], c);
    expect(result.map((m) => m.id)).toEqual(['deepseek']);
  });

  it('floor(margin × min threshold) — 0.9 × 100_000 = 90_000', () => {
    // At exactly 90k: passes (90_000 <= 90_000)
    expect(filter.filter([HAiku], ctx(90_000)).map((m) => m.id)).toEqual(['haiku']);
    // At 90_001: exceeds (90_001 > 90_000) and Haiku is last resort → kept
    expect(filter.filter([HAiku], ctx(90_001)).map((m) => m.id)).toEqual(['haiku']);
  });

  it('margin 1.0 → no floor reduction', () => {
    const f = new SoftLimitFilter({ margin: 1.0, fromPriceTiers: true });
    expect(f.filter([HAiku], ctx(99_999)).map((m) => m.id)).toEqual(['haiku']);
    expect(f.filter([HAiku], ctx(100_000)).map((m) => m.id)).toEqual(['haiku']);
    expect(f.filter([HAiku], ctx(100_001)).map((m) => m.id)).toEqual(['haiku']);
  });

  it('skips invalid tiers (zero or negative avg_per_1m)', () => {
    const badTier = model('bad', 'economical-cloud', [
      { input_tokens_above: 50_000, avg_per_1m: 0 },
      { input_tokens_above: 100_000, avg_per_1m: -1 },
    ]);
    // No valid tiers → no derived soft limit → always passes.
    expect(filter.filter([badTier], ctx(200_000)).map((m) => m.id)).toEqual(['bad']);
  });

  it('uses the smallest input_tokens_above among valid tiers', () => {
    const multi = model('multi', 'economical-cloud', [
      { input_tokens_above: 200_000, avg_per_1m: 3 },
      { input_tokens_above: 100_000, avg_per_1m: 1.5 },
      { input_tokens_above: 50_000, avg_per_1m: 0.8 },
    ]);
    // soft limit = floor(0.9 * 50_000) = 45_000
    expect(filter.filter([multi], ctx(44_999)).map((m) => m.id)).toEqual(['multi']);
    expect(filter.filter([multi], ctx(45_001)).map((m) => m.id)).toEqual(['multi']); // last resort
  });
});

describe('forced and duplicated models', () => {
  it('never drops anything on a turn that forces a model', () => {
    const fleet = [HAiku, DEEPSEEK];
    const forced = { ...ctx(120_000), request: { ...request(120_000), force_model_id: HAiku.id } };
    expect(filter.filter(fleet, forced)).toEqual(fleet);
  });

  it('the first provider of a duplicated id decides, because calls go to it', () => {
    const flat: ModelProfile = { ...model('haiku', 'economical-cloud', undefined), provider: 'other' };
    expect(filter.filter([HAiku, flat, DEEPSEEK], ctx(120_000))).toEqual([DEEPSEEK]);
    expect(filter.filter([flat, HAiku, DEEPSEEK], ctx(120_000))).toEqual([flat, HAiku, DEEPSEEK]);
    // Nothing else in the tier: the copy that gets the call is kept.
    expect(filter.filter([HAiku, flat], ctx(120_000))).toEqual([HAiku]);
  });
});

describe('soft limit from a user override', () => {
  const limited = (m: ModelProfile, soft_max_input_tokens: number): ModelProfile => ({
    ...m,
    routing: { soft_max_input_tokens },
  });
  const kept = (f: SoftLimitFilter, m: ModelProfile, tokens: number) =>
    f.filter([m, m.tier === 'economical-cloud' ? DEEPSEEK : OPUS], ctx(tokens)).includes(m);

  it('beats the derived limit in both directions', () => {
    expect(kept(filter, limited(HAiku, 40_000), 50_000)).toBe(false);
    expect(kept(filter, limited(HAiku, 150_000), 120_000)).toBe(true);
  });

  it('applies to a model without price tiers, and with from_price_tiers off', () => {
    const limitedSonnet = limited(model('flat', 'frontier-cloud', undefined), 40_000);
    expect(kept(filter, limitedSonnet, 40_000)).toBe(true);
    expect(kept(filter, limitedSonnet, 40_001)).toBe(false);
    expect(kept(noDerived, limitedSonnet, 40_001)).toBe(false);
  });
});
