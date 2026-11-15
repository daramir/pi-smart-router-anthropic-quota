/**
 * Pricing pipeline: core, base stage and resolvers, tiered rates,
 * subscription quota, force exemption, projection and the
 * one-producer/two-channels invariant.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  CatalogBaseStage,
  CatalogPriceResolver,
  FORCE_HONORED_REASON,
  ForceExemptionStage,
  PRICING_STAGE_ORDER,
  SubscriptionQuotaStage,
  TieredRateStage,
  buildPricedRequestView,
  createPricingPipeline,
  projectPricedFleet,
  quotaMultiplierOf,
  type PriceContext,
  type PricingStage,
} from '../../../src/domain/pricing/pipeline/index.js';
import { resolvePrice } from '../../../src/domain/pricing/price-resolution.js';
import {
  DEFAULT_QUOTA_MULTIPLIER_CONFIG,
  type QuotaMultiplierConfig,
} from '../../../src/domain/pricing/quota-multiplier.js';
import { selectLowestCostModel } from '../../../src/domain/pinning/sub-route-policy.js';
import type { ModelProfile, PriceCatalog } from '../../../src/domain/types/index.js';
import type { QuotaSnapshot } from '../../../src/domain/types/quota-snapshot.js';
import { UserConfigSchema } from '../../../src/domain/types/user-config.js';
import {
  AGO_1H,
  DEEPSEEK,
  EMPTY_CATALOG,
  FLEET,
  HAIKU_OR,
  HAIKU_SUB,
  IN_1H,
  NOW,
  OPUS_OR,
  OPUS_SUB,
  SONNET45_OR,
  SONNET_OR,
  SONNET_SUB,
  entry,
  profile,
  quotaPort,
  rng,
  snapshot,
  win,
} from './fixtures.js';

const ctx = (patch: Partial<PriceContext> = {}): PriceContext => ({
  now: NOW,
  estimatedInputTokens: 20_000,
  ...patch,
});

function quotaPipeline(snap: QuotaSnapshot | null, hints: Record<string, Date> = {}, extra: {
  stale_after_s?: number | null;
  collisions?: ReadonlyMap<string, readonly string[]>;
  catalog?: PriceCatalog | null;
  multiplier?: QuotaMultiplierConfig;
} = {}) {
  return createPricingPipeline(new CatalogBaseStage(extra.catalog ?? null), [
    new TieredRateStage(),
    new SubscriptionQuotaStage(quotaPort(snap, hints), {
      multiplier: extra.multiplier ?? DEFAULT_QUOTA_MULTIPLIER_CONFIG,
      stale_after_s: extra.stale_after_s ?? null,
      collisions: extra.collisions,
    }),
    new ForceExemptionStage(),
  ]);
}

const reasons = (q: { adjustments: readonly { reason_code: string }[] }) =>
  q.adjustments.map((a) => a.reason_code);

// ─── Pipeline core ──────────────────────────────────────────────────────────

describe('pipeline core', () => {
  const catalog: PriceCatalog = {
    ...EMPTY_CATALOG,
    user_overrides: { 'claude-sonnet-5': 4 },
    registry_snapshot: { 'claude-opus-5-5': 15 },
  };

  it('base-only pipeline: api === effective === resolvePrice for every model', () => {
    const p = createPricingPipeline(new CatalogBaseStage(catalog), []);
    for (const m of FLEET) {
      const q = p.quote(m, ctx());
      const r = resolvePrice(m, catalog);
      expect(q.api_per_1m).toBe(r.cost_per_1m_tokens);
      expect(q.effective_per_1m).toBe(r.cost_per_1m_tokens);
      expect(q.source).toBe(r.source);
      expect(q.excluded).toBe(false);
    }
  });

  it('CatalogPriceResolver deep-equals resolvePrice plus api_cost_per_1m', () => {
    const res = new CatalogPriceResolver(catalog);
    for (const m of FLEET) {
      const r = resolvePrice(m, catalog);
      expect(res.rate(m)).toEqual({ ...r, api_cost_per_1m: r.cost_per_1m_tokens });
    }
  });

  it('quotes are frozen', () => {
    const q = quotaPipeline(snapshot({ anthropic: entry() })).quote(SONNET_SUB, ctx());
    expect(Object.isFrozen(q)).toBe(true);
    expect(Object.isFrozen(q.adjustments)).toBe(true);
    expect(Object.isFrozen(q.adjustments[0])).toBe(true);
  });

  it('quoteFleet keys by id; duplicate id → first wins and the hook fires', () => {
    const onDup = vi.fn();
    const p = createPricingPipeline(new CatalogBaseStage(null), [], { onDuplicateModelId: onDup });
    const dup = profile('anthropic-2', SONNET_SUB.id, 'frontier-cloud', 99);
    const quotes = p.quoteFleet([SONNET_SUB, dup], ctx());
    expect(quotes.size).toBe(1);
    expect(quotes.get(SONNET_SUB.id)!.api_per_1m).toBe(6);
    expect(onDup).toHaveBeenCalledWith(SONNET_SUB.id);
  });

  it('enforces the fixed stage order', () => {
    expect(PRICING_STAGE_ORDER).toEqual(['tiered-rate', 'subscription-quota', 'force-exemption']);
    const q = new SubscriptionQuotaStage(quotaPort(null), { multiplier: DEFAULT_QUOTA_MULTIPLIER_CONFIG });
    expect(() =>
      createPricingPipeline(new CatalogBaseStage(null), [q, new TieredRateStage()]),
    ).toThrow(/out of order/);
    const bogus: PricingStage = { id: 'bogus', apply: (x) => x };
    expect(() => createPricingPipeline(new CatalogBaseStage(null), [bogus])).toThrow(/Unknown/);
  });
});

// ─── Tiered rates ───────────────────────────────────────────────────────────

describe('TieredRateStage', () => {
  const p = createPricingPipeline(new CatalogBaseStage(null), [new TieredRateStage()]);

  it('Haiku 5.5: 99,999 → 0.30; 100,000 → 0.30 (strict); 100,001 → 1.50', () => {
    expect(p.quote(HAIKU_SUB, ctx({ estimatedInputTokens: 99_999 })).api_per_1m).toBe(0.3);
    expect(p.quote(HAIKU_SUB, ctx({ estimatedInputTokens: 100_000 })).api_per_1m).toBe(0.3);
    const q = p.quote(HAIKU_SUB, ctx({ estimatedInputTokens: 100_001 }));
    expect(q.api_per_1m).toBe(1.5);
    expect(q.effective_per_1m).toBe(1.5);
    expect(reasons(q)).toContain('tiered_rate');
  });

  it('Sonnet 4.5 above 200k → 14.25', () => {
    expect(p.quote(SONNET45_OR, ctx({ estimatedInputTokens: 200_001 })).api_per_1m).toBe(14.25);
  });

  it('no tiers → unchanged; picks the highest matching tier; skips invalid tiers', () => {
    expect(p.quote(OPUS_SUB, ctx({ estimatedInputTokens: 900_000 })).api_per_1m).toBe(12);
    const multi = profile('x', 'm', 'frontier-cloud', 1, {
      cost_tiers: [
        { input_tokens_above: 100, avg_per_1m: 2 },
        { input_tokens_above: 1000, avg_per_1m: 3 },
        { input_tokens_above: 500, avg_per_1m: 0 },
      ],
    });
    expect(p.quote(multi, ctx({ estimatedInputTokens: 2000 })).api_per_1m).toBe(3);
    expect(p.quote(multi, ctx({ estimatedInputTokens: 600 })).api_per_1m).toBe(2);
  });
});

// ─── Subscription quota ─────────────────────────────────────────────────────

describe('SubscriptionQuotaStage', () => {
  it('example: u5 = 0.46, u7 = 0.10 → m = 0.10 on anthropic; openrouter unchanged', () => {
    const p = quotaPipeline(snapshot({ anthropic: entry() }));
    const expected: [ModelProfile, number, number][] = [
      [HAIKU_SUB, 0.3, 0.03],
      [SONNET_SUB, 6, 0.6],
      [OPUS_SUB, 12, 1.2],
      [HAIKU_OR, 0.3, 0.3],
      [SONNET_OR, 6, 6],
      [OPUS_OR, 12, 12],
    ];
    for (const [m, api, eff] of expected) {
      const q = p.quote(m, ctx());
      expect(q.api_per_1m).toBeCloseTo(api, 10);
      expect(q.effective_per_1m).toBeCloseTo(eff, 10);
    }
    const q = p.quote(SONNET_SUB, ctx());
    expect(quotaMultiplierOf(q)).toBe(0.1);
    expect(q.adjustments.at(-1)!.detail).toEqual({ provider: 'anthropic', x: 0.46, m: 0.1 });
    expect(quotaMultiplierOf(p.quote(SONNET_OR, ctx()))).toBeUndefined();
  });

  it('provider with subscription:false → unchanged, no adjustment', () => {
    const p = quotaPipeline(snapshot({ anthropic: entry({ subscription: false }) }));
    const q = p.quote(SONNET_SUB, ctx());
    expect(q.effective_per_1m).toBe(6);
    expect(reasons(q)).toEqual(['price_yaml_fallback']);
  });

  it.each([
    ['snapshot null', null],
    ['provider absent', snapshot({})],
    ['both windows null', snapshot({ anthropic: entry({ five_hour: null, seven_day: null }) })],
  ])('%s → m = 1, quota_no_data (fail-open)', (_label, snap) => {
    const q = quotaPipeline(snap).quote(SONNET_SUB, ctx());
    expect(q.effective_per_1m).toBe(6);
    expect(q.excluded).toBe(false);
    expect(reasons(q)).toContain('quota_no_data');
    expect(quotaMultiplierOf(q)).toBeUndefined();
  });

  it('non-candidate provider with no snapshot entry → untouched', () => {
    const q = quotaPipeline(null).quote(DEEPSEEK, ctx());
    expect(reasons(q)).toEqual(['price_yaml_fallback']);
  });

  it('locked window → excluded, quota_locked', () => {
    const p = quotaPipeline(snapshot({ anthropic: entry({ five_hour: win(1, IN_1H, true) }) }));
    const q = p.quote(SONNET_SUB, ctx());
    expect(q.excluded).toBe(true);
    expect(reasons(q)).toContain('quota_locked');
  });

  it('in-process lock hint → excluded even with no snapshot', () => {
    const q = quotaPipeline(null, { anthropic: new Date(IN_1H) }).quote(SONNET_SUB, ctx());
    expect(q.excluded).toBe(true);
    expect(reasons(q)).toContain('quota_locked');
  });

  it('expired lock hint is ignored', () => {
    const q = quotaPipeline(snapshot({ anthropic: entry() }), { anthropic: new Date(AGO_1H) })
      .quote(SONNET_SUB, ctx());
    expect(q.excluded).toBe(false);
  });

  it('x ≥ exclude_at → excluded; x just below → parity', () => {
    const at = quotaPipeline(snapshot({ anthropic: entry({ five_hour: win(0.95) }) })).quote(SONNET_SUB, ctx());
    expect(at.excluded).toBe(true);
    expect(reasons(at)).toContain('quota_excluded');
    const below = quotaPipeline(snapshot({ anthropic: entry({ five_hour: win(0.9499) }) })).quote(SONNET_SUB, ctx());
    expect(below.excluded).toBe(false);
    expect(below.effective_per_1m).toBe(6);
  });

  it('family cap affects only that family', () => {
    const snap = snapshot({ anthropic: entry({ families: { opus: win(0.85), sonnet: null } }) });
    const p = quotaPipeline(snap);
    expect(quotaMultiplierOf(p.quote(OPUS_SUB, ctx()))).toBe(0.5);
    expect(quotaMultiplierOf(p.quote(SONNET_SUB, ctx()))).toBe(0.1);
  });

  describe('pace', () => {
    const PACED = UserConfigSchema.parse({
      anthropic_quota: { multiplier: { pace: { five_hour: { enabled: true }, seven_day: { enabled: true } } } },
    }).anthropic_quota.multiplier;
    // fetched AGO_1H (11:00); five_hour resets at 15:00 → 1h of 5h elapsed
    const fast = (u: number) =>
      snapshot({ anthropic: entry({ five_hour: win(u, '2026-11-14T15:00:00Z') }) });

    it('fast 5h burn raises m; detail names the pacing window', () => {
      const q = quotaPipeline(fast(0.49), {}, { multiplier: PACED }).quote(SONNET_SUB, ctx());
      expect(quotaMultiplierOf(q)).toBe(1);
      expect(q.adjustments.at(-1)!.detail).toEqual({
        provider: 'anthropic', x: 0.49, m: 1, pace_window: 'five_hour', pace: 2.45, pace_y: 1,
      });
    });

    it('exclusion stays on raw u: 80% at a fast pace → m = 1, not excluded', () => {
      const q = quotaPipeline(fast(0.8), {}, { multiplier: PACED }).quote(SONNET_SUB, ctx());
      expect(q.excluded).toBe(false);
      expect(quotaMultiplierOf(q)).toBe(1);
    });

    it('pace config present but disabled → same quote and detail as no pace', () => {
      const off = UserConfigSchema.parse({}).anthropic_quota.multiplier;
      const a = quotaPipeline(fast(0.49), {}, { multiplier: off }).quote(SONNET_SUB, ctx());
      const b = quotaPipeline(fast(0.49)).quote(SONNET_SUB, ctx());
      expect(a).toEqual(b);
      expect(a.adjustments.at(-1)!.detail).toEqual({ provider: 'anthropic', x: 0.49, m: 0.1 });
    });
  });

  it('api_per_1m is never changed by the quota stage', () => {
    const q = quotaPipeline(snapshot({ anthropic: entry({ five_hour: win(0.85) }) })).quote(OPUS_SUB, ctx());
    expect(q.api_per_1m).toBe(12);
    expect(q.effective_per_1m).toBe(6);
  });

  it('composes with tiered pricing: Haiku-sub above 100k → api 1.5, effective 0.15', () => {
    const q = quotaPipeline(snapshot({ anthropic: entry() })).quote(HAIKU_SUB, ctx({ estimatedInputTokens: 150_000 }));
    expect(q.api_per_1m).toBe(1.5);
    expect(q.effective_per_1m).toBeCloseTo(0.15, 10);
    expect(reasons(q)).toEqual(['price_yaml_fallback', 'tiered_rate', 'quota_multiplier']);
  });

  describe('stale_after_s', () => {
    const snap = snapshot({ anthropic: entry({ five_hour: win(0.85) }) }); // fetched 1h ago
    it('fresh within the limit → priced', () => {
      expect(quotaMultiplierOf(quotaPipeline(snap, {}, { stale_after_s: 7200 }).quote(SONNET_SUB, ctx()))).toBe(0.5);
    });
    it('stale → no data (m = 1)', () => {
      const q = quotaPipeline(snap, {}, { stale_after_s: 60 }).quote(SONNET_SUB, ctx());
      expect(reasons(q)).toContain('quota_no_data');
      expect(q.effective_per_1m).toBe(6);
    });
    it('stale + locked window → not locked (stale data ignored)', () => {
      const locked = snapshot({ anthropic: entry({ five_hour: win(1, IN_1H, true) }) });
      expect(quotaPipeline(locked, {}, { stale_after_s: 60 }).quote(SONNET_SUB, ctx()).excluded).toBe(false);
    });
    it('stale + active lock hint → still excluded', () => {
      const q = quotaPipeline(snap, { anthropic: new Date(IN_1H) }, { stale_after_s: 60 }).quote(SONNET_SUB, ctx());
      expect(q.excluded).toBe(true);
    });
  });

  it('collision: same id on two subscription providers → higher x, detail.collision', () => {
    const snap = snapshot({
      anthropic: entry({ five_hour: win(0.3) }),
      'anthropic-2': entry({ five_hour: win(0.85) }),
    });
    const collisions = new Map([[SONNET_SUB.id, ['anthropic', 'anthropic-2']]]);
    const q = quotaPipeline(snap, {}, { collisions }).quote(SONNET_SUB, ctx());
    expect(quotaMultiplierOf(q)).toBe(0.5);
    expect(q.adjustments.at(-1)!.detail).toMatchObject({ collision: true, x: 0.85 });
  });
});

// ─── Force exemption ────────────────────────────────────────────────────────

describe('ForceExemptionStage', () => {
  const snap = snapshot({ anthropic: entry({ five_hour: win(0.97) }) });

  it('forced excluded model → un-excluded with provenance', () => {
    const q = quotaPipeline(snap).quote(OPUS_SUB, ctx({ forceModelId: OPUS_SUB.id }));
    expect(q.excluded).toBe(false);
    expect(reasons(q)).toEqual(['price_yaml_fallback', 'quota_excluded', FORCE_HONORED_REASON]);
  });

  it('a non-forced excluded model stays excluded', () => {
    expect(quotaPipeline(snap).quote(SONNET_SUB, ctx({ forceModelId: OPUS_SUB.id })).excluded).toBe(true);
  });

  it('a forced non-excluded model is untouched', () => {
    const q = quotaPipeline(snapshot({ anthropic: entry() })).quote(OPUS_SUB, ctx({ forceModelId: OPUS_SUB.id }));
    expect(reasons(q)).not.toContain(FORCE_HONORED_REASON);
  });
});

// ─── Projection ─────────────────────────────────────────────────────────────

describe('projectPricedFleet + QuotedPriceResolver', () => {
  function deepFreeze<T>(o: T): T {
    if (o && typeof o === 'object') {
      Object.values(o).forEach(deepFreeze);
      Object.freeze(o);
    }
    return o;
  }

  it('returns new profiles with effective price and healthy:false on exclusion; inputs untouched', () => {
    const fleet = deepFreeze(FLEET.map((m) => structuredClone(m)));
    const snap = snapshot({ anthropic: entry({ families: { opus: win(0.96), sonnet: null } }) });
    const quotes = quotaPipeline(snap).quoteFleet(fleet, ctx());
    const projected = projectPricedFleet(fleet, quotes);

    const byId = new Map(projected.map((m) => [m.id, m]));
    expect(byId.get(OPUS_SUB.id)!.healthy).toBe(false);
    expect(byId.get(SONNET_SUB.id)!.pricing.fallback_cost_per_1m).toBeCloseTo(0.6, 10);
    expect(byId.get(SONNET_OR.id)).toBe(fleet.find((m) => m.id === SONNET_OR.id)); // untouched → same ref
    expect(fleet.find((m) => m.id === SONNET_SUB.id)!.pricing.fallback_cost_per_1m).toBe(6);
  });

  it('existing raw readers (selectLowestCostModel) see effective prices with no edits', () => {
    const frontier = [SONNET_OR, OPUS_SUB, SONNET_SUB];
    expect(selectLowestCostModel(frontier)!.id).toBe(SONNET_OR.id); // upstream: fleet-order tie → openrouter
    const view = buildPricedRequestView(
      frontier,
      quotaPipeline(snapshot({ anthropic: entry() })),
      ctx(),
      new CatalogPriceResolver(null),
    );
    expect(selectLowestCostModel(view.fleet)!.id).toBe(SONNET_SUB.id); // 0.6 < 1.2 < 6
  });

  it('resolver falls back to the catalog for unquoted models', () => {
    const view = buildPricedRequestView([SONNET_SUB], quotaPipeline(null), ctx(), new CatalogPriceResolver(null));
    expect(view.priceResolver.rate(DEEPSEEK)).toEqual({
      model_id: DEEPSEEK.id,
      cost_per_1m_tokens: 0.5,
      source: 'yaml_fallback',
      api_cost_per_1m: 0.5,
    });
  });
});

// ─── Invariant ──────────────────────────────────────────────────────────────

describe('invariant: one producer, two channels agree', () => {
  const PACE_ON: QuotaMultiplierConfig = UserConfigSchema.parse({
    anthropic_quota: { multiplier: { pace: { five_hour: { enabled: true }, seven_day: { enabled: true } } } },
  }).anthropic_quota.multiplier;

  it.each([
    ['pace off', DEFAULT_QUOTA_MULTIPLIER_CONFIG],
    ['pace on', PACE_ON],
  ])('holds across random fleets, snapshots, catalogs, token counts and forces (%s)', (_label, multiplier) => {
    const rand = rng(0x5eed);
    // resets from already-passed to 7d after fetch, so pace sees every elapsed share
    const resetAt = () =>
      rand() < 0.15 ? AGO_1H : new Date(Date.parse(AGO_1H) + rand() * 7 * 86_400_000).toISOString();
    let pacedUp = 0;
    const providers = ['anthropic', 'anthropic-2', 'openrouter', 'deepseek'];
    const tiers = ['economical-cloud', 'frontier-cloud', 'zero-tier'] as const;
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const maybeWin = () => (rand() < 0.2 ? null : win(rand() * 1.1, resetAt(), rand() < 0.08));

    for (let iter = 0; iter < 500; iter++) {
      const n = 1 + Math.floor(rand() * 10);
      const fleet: ModelProfile[] = [];
      for (let i = 0; i < n; i++) {
        const fam = pick(['opus', 'sonnet', 'haiku', 'gpt']);
        fleet.push(
          profile(pick(providers), `m-${fam}-${i}`, pick(tiers), Math.round(rand() * 2000) / 100, {
            ...(rand() < 0.4
              ? { cost_tiers: [{ input_tokens_above: Math.floor(rand() * 300_000), avg_per_1m: rand() * 30 }] }
              : {}),
            ...(rand() < 0.1 ? { healthy: false } : {}),
          }),
        );
      }
      const snapProviders: Record<string, ReturnType<typeof entry>> = {};
      for (const p of providers) {
        if (rand() < 0.6) {
          snapProviders[p] = entry({
            subscription: rand() < 0.7,
            five_hour: maybeWin(),
            seven_day: maybeWin(),
            families: { opus: maybeWin(), sonnet: maybeWin() },
          });
        }
      }
      const catalog: PriceCatalog | null =
        rand() < 0.5
          ? null
          : { ...EMPTY_CATALOG, user_overrides: rand() < 0.5 ? { [fleet[0]!.id]: rand() * 10 } : {} };
      const hints = rand() < 0.1 ? { anthropic: new Date(IN_1H) } : {};
      const force = rand() < 0.2 ? pick(fleet).id : undefined;
      const c = ctx({ estimatedInputTokens: Math.floor(rand() * 400_000), forceModelId: force });

      const view = buildPricedRequestView(
        fleet,
        quotaPipeline(rand() < 0.15 ? null : snapshot(snapProviders), hints, { catalog, multiplier }),
        c,
        new CatalogPriceResolver(catalog),
      );

      for (const p of view.fleet) {
        const r = view.priceResolver.rate(p);
        const q = view.quotes.get(p.id)!;
        expect(r.cost_per_1m_tokens).toBe(p.pricing.fallback_cost_per_1m);
        expect(r.api_cost_per_1m).toBe(q.api_per_1m);
        expect(r.cost_per_1m_tokens).toBeLessThanOrEqual(q.api_per_1m + 1e-12); // m ≤ 1
        if (q.excluded) expect(p.healthy).toBe(false);
        if (force === p.id) expect(q.excluded).toBe(false); // a force always wins
        const d = q.adjustments.find((a) => a.reason_code === 'quota_multiplier')?.detail;
        if (d && 'pace_y' in d && (d['pace_y'] as number) > 0) pacedUp++;
      }
    }
    // not vacuous: with pace on, the pace term raised pressure in some quotes
    if (multiplier.pace?.seven_day.enabled) expect(pacedUp).toBeGreaterThan(0);
    else expect(pacedUp).toBe(0);
  });
});
