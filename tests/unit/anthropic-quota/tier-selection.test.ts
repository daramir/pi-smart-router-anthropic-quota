/**
 * Tier selection: eligibility policies, strategies and the sites that use them.
 * Expected winners come from the score formula worked out by hand, with λ = 0.5
 * and a 15 USD/1M cost reference.
 */
import { describe, expect, it } from 'vitest';

import { SessionPinner } from '../../../src/domain/pinning/session-pinner.js';
import { selectLowestCostModel } from '../../../src/domain/pinning/sub-route-policy.js';
import {
  constrainFleetToTierHint,
  enrichRequestWithSaarCandidate,
} from '../../../src/domain/pipeline/stage-helpers.js';
import { quotaMultiplierOf } from '../../../src/domain/pricing/pipeline/index.js';
import type { PriceQuote } from '../../../src/domain/pricing/pipeline/index.js';
import { CatalogPriceResolver } from '../../../src/domain/pricing/resolver/catalog-price-resolver.js';
import { QuotedPriceResolver } from '../../../src/domain/pricing/resolver/quoted-price-resolver.js';
import {
  needsContextOverflowFallback,
  resolveContextOverflowFallback,
} from '../../../src/domain/routing/context-fit.js';
import { resolveTierCostPer1M } from '../../../src/domain/routing/expected-cost.js';
import {
  CheapestStrategy,
  NativeTierEligibility,
  QualityCostStrategy,
  RuleBasedTierEligibility,
  TierSelector,
  type QualityCostOptions,
  type SelectionContext,
} from '../../../src/domain/routing/selection/index.js';
import type { ModelProfile, RoutingRequest, Tier, TurnType } from '../../../src/domain/types/index.js';
import { DEFAULT_SAAR_CONFIG } from '../../../src/domain/types/schemas.js';

import { profile, rng } from './fixtures.js';

// ─── Models and prices ───────────────────────────────────────────────────────

const model = (
  provider: string,
  id: string,
  tier: Tier,
  apiPrice: number,
  capabilities: ModelProfile['capabilities'],
  extra: Partial<ModelProfile> = {},
): ModelProfile => ({ ...profile(provider, id, tier, apiPrice), capabilities, ...extra });

const OPUS_CAPS = { reasoning: 0.97, code_gen: 0.95, tool_use: 0.95 };
const SONNET_CAPS = { reasoning: 0.9, code_gen: 0.92, tool_use: 0.93 };
const HAIKU_CAPS = { reasoning: 0.45, code_gen: 0.7, tool_use: 0.85 };
const ALSO_ECONOMICAL = {
  routing: { also_eligible: [{ tier: 'economical-cloud' as const, when: { max_quota_multiplier: 0.25 } }] },
};

const OPUS = model('anthropic', 'opus-sub', 'frontier-cloud', 12, OPUS_CAPS);
const SONNET = model('anthropic', 'sonnet-sub', 'frontier-cloud', 6, SONNET_CAPS, ALSO_ECONOMICAL);
const HAIKU = model('anthropic', 'haiku-sub', 'economical-cloud', 0.3, HAIKU_CAPS);
const OPUS_OR = model('openrouter', 'opus-or', 'frontier-cloud', 12, OPUS_CAPS);
const SONNET_OR = model('openrouter', 'sonnet-or', 'frontier-cloud', 6, SONNET_CAPS, ALSO_ECONOMICAL);

/** Prices with multiplier `m` on the anthropic subscription; `null` = quota pricing off. */
function prices(fleet: readonly ModelProfile[], m: number | null) {
  const quotes = new Map<string, PriceQuote>(
    fleet.map((p) => {
      const api = p.pricing.fallback_cost_per_1m;
      const onQuota = m !== null && p.provider === 'anthropic';
      return [
        p.id,
        {
          model_id: p.id,
          api_per_1m: api,
          effective_per_1m: onQuota ? api * m : api,
          source: 'yaml_fallback',
          excluded: false,
          adjustments: onQuota
            ? [{ stage: 'subscription-quota', kind: 'multiply', value: m, reason_code: 'quota_multiplier' }]
            : [],
        },
      ];
    }),
  );
  return new QuotedPriceResolver(quotes, new CatalogPriceResolver(null));
}

const OPTIONS: QualityCostOptions = {
  lambdaCost: { planning: 0.5, tool_result: 0.5, subagent: 0.5, default: 0.5 },
  qualityCapability: { planning: 'reasoning', tool_result: 'tool_use', subagent: 'tool_use', default: 'reasoning' },
  costRefPer1M: 15,
  tieBreak: 'prefer_subscription',
};

function selector(
  fleet: readonly ModelProfile[],
  m: number | null,
  turnType: TurnType,
  options: Partial<QualityCostOptions> = {},
) {
  return new TierSelector(
    {
      tierSelection: new QualityCostStrategy({ ...OPTIONS, ...options }),
      tierEligibility: new RuleBasedTierEligibility(),
    },
    prices(fleet, m),
    turnType,
  );
}

const request = (patch: Partial<RoutingRequest> = {}): RoutingRequest => ({
  request_id: 'r',
  session_id: 's',
  prompt_text: 'x',
  estimated_input_tokens: 1_000,
  ...patch,
});

// ─── Default behaviour ───────────────────────────────────────────────────────

describe('CheapestStrategy', () => {
  it('equals selectLowestCostModel on 1,000 random fleets with ties and unhealthy models', () => {
    const random = rng(42);
    const strategy = new CheapestStrategy();
    for (let i = 0; i < 1_000; i++) {
      const fleet = Array.from({ length: Math.floor(random() * 8) }, (_, n) =>
        // Few distinct prices, so ties are common.
        profile('p', `m${n}`, 'economical-cloud', Math.floor(random() * 4), {
          ...(random() < 0.3 ? { healthy: false } : {}),
        }),
      );
      expect(strategy.select(fleet)).toBe(selectLowestCostModel(fleet));
    }
  });
});

it('the test quotes carry a multiplier exactly like the pricing pipeline', () => {
  expect(quotaMultiplierOf(prices([OPUS], 0.25).quoteFor(OPUS.id))).toBe(0.25);
  expect(quotaMultiplierOf(prices([OPUS_OR], 0.25).quoteFor(OPUS_OR.id))).toBeUndefined();
});

// ─── QualityCostStrategy ─────────────────────────────────────────────────────

describe('QualityCostStrategy', () => {
  const FRONTIER = [SONNET, OPUS, SONNET_OR, OPUS_OR];

  it.each([
    // m, Opus score, Sonnet score, winner
    [0.1, 0.93, 0.88, OPUS.id],
    [0.25, 0.87, 0.85, OPUS.id],
    [0.5, 0.77, 0.8, SONNET.id],
    [1, 0.57, 0.7, SONNET.id],
  ])('planning at m = %s: Opus %s, Sonnet %s → %s', (m, opus, sonnet, winner) => {
    const strategy = new QualityCostStrategy(OPTIONS);
    const ctx: SelectionContext = { turnType: 'planning', tier: 'frontier-cloud', prices: prices(FRONTIER, m) };
    expect(strategy.score(OPUS, ctx)).toBeCloseTo(opus, 10);
    expect(strategy.score(SONNET, ctx)).toBeCloseTo(sonnet, 10);
    expect(strategy.select(FRONTIER, ctx)?.id).toBe(winner);
    // The result does not depend on fleet order.
    expect(strategy.select([...FRONTIER].reverse(), ctx)?.id).toBe(winner);
  });

  it('tool_result at m = 0.1: Sonnet beats Haiku; from m = 0.5 only Haiku is eligible', () => {
    const fleet = [HAIKU, SONNET];
    expect(selector(fleet, 0.1, 'tool_result').pick(fleet, 'economical-cloud')?.id).toBe(SONNET.id);
    expect(selector(fleet, 0.25, 'tool_result').pick(fleet, 'economical-cloud')?.id).toBe(SONNET.id);
    expect(selector(fleet, 0.5, 'tool_result').pick(fleet, 'economical-cloud')?.id).toBe(HAIKU.id);
  });

  it('tool_result at m = 0.1: the λ break-even between Haiku and Sonnet is 0.08 / 0.038 ≈ 2.105', () => {
    const fleet = [HAIKU, SONNET];
    const at = (lambda: number) =>
      selector(fleet, 0.1, 'tool_result', {
        lambdaCost: { ...OPTIONS.lambdaCost, tool_result: lambda },
      }).pick(fleet, 'economical-cloud')?.id;
    expect(at(2.1)).toBe(SONNET.id);
    expect(at(2.11)).toBe(HAIKU.id);
  });

  it.each([
    ['prefer_subscription', SONNET.id],
    ['prefer_pay_per_token', SONNET_OR.id],
  ] as const)('equal scores at m = 1, %s → %s', (tieBreak, winner) => {
    const fleet = [SONNET_OR, SONNET];
    for (const f of [fleet, [...fleet].reverse()]) {
      expect(selector(f, 1, 'planning', { tieBreak }).pick(f, 'frontier-cloud')?.id).toBe(winner);
    }
  });

  it('ties without a billing difference: lower rate, then id', () => {
    // Both prices are past the cap, so the scores are equal.
    const a = model('p', 'b-cheaper', 'frontier-cloud', 20, OPUS_CAPS);
    const b = model('p', 'a-dearer', 'frontier-cloud', 30, OPUS_CAPS);
    const c = model('p', 'c-same', 'frontier-cloud', 20, OPUS_CAPS);
    expect(selector([b, c, a], null, 'planning').pick([b, c, a], 'frontier-cloud')?.id).toBe('b-cheaper');
  });

  it('quality_bias moves the result', () => {
    const biased = { ...SONNET, routing: { quality_bias: 0.06 } };
    const fleet = [OPUS, biased];
    expect(selector(fleet, 0.1, 'planning').pick(fleet, 'frontier-cloud')?.id).toBe(SONNET.id);
  });

  it('turn types without a setting use the default one', () => {
    const fleet = [OPUS, SONNET];
    const pick = (turnType: TurnType) =>
      selector(fleet, 1, turnType, {
        lambdaCost: { ...OPTIONS.lambdaCost, default: 0 },
      }).pick(fleet, 'frontier-cloud')?.id;
    expect(pick('main_loop')).toBe(OPUS.id);
    expect(pick('unknown')).toBe(OPUS.id);
    expect(pick('planning')).toBe(SONNET.id);
  });

  it('never selects an unhealthy model', () => {
    const down = { ...OPUS, healthy: false };
    const strategy = new QualityCostStrategy(OPTIONS);
    const ctx: SelectionContext = { turnType: 'planning', tier: 'frontier-cloud', prices: prices([down, SONNET], 0.1) };
    expect(strategy.select([down, SONNET], ctx)?.id).toBe(SONNET.id);
    expect(strategy.select([down], ctx)).toBeUndefined();
    expect(strategy.select([], ctx)).toBeUndefined();
  });
});

// ─── Eligibility ─────────────────────────────────────────────────────────────

describe('tier eligibility', () => {
  const eligible = (policy: NativeTierEligibility | RuleBasedTierEligibility, m: number | null, p = SONNET) =>
    policy.isEligible(p, 'economical-cloud', {
      turnType: 'tool_result',
      tier: 'economical-cloud',
      prices: prices([p], m),
    });

  it('native: the own tier only, whatever the rules say', () => {
    expect(eligible(new NativeTierEligibility(), 0.1)).toBe(false);
    expect(eligible(new NativeTierEligibility(), 0.1, HAIKU)).toBe(true);
  });

  it.each([
    [0.1, true],
    [0.25, true],
    [0.5, false],
    [1, false],
    // No quota pricing counts as the full price.
    [null, false],
  ])('rule-based, limit 0.25: m = %s → %s', (m, expected) => {
    expect(eligible(new RuleBasedTierEligibility(), m)).toBe(expected);
  });

  it('a pay-per-token model has no multiplier, so it counts as 1', () => {
    expect(eligible(new RuleBasedTierEligibility(), 0.1, SONNET_OR)).toBe(false);
    const always = {
      ...SONNET_OR,
      routing: { also_eligible: [{ tier: 'economical-cloud' as const, when: { max_quota_multiplier: 1 } }] },
    };
    expect(eligible(new RuleBasedTierEligibility(), null, always)).toBe(true);
  });

  it('a resolver without quotes works', () => {
    const ctx = { turnType: 'tool_result' as const, tier: 'economical-cloud' as const, prices: new CatalogPriceResolver(null) };
    expect(new RuleBasedTierEligibility().isEligible(SONNET, 'economical-cloud', ctx)).toBe(false);
  });
});

// ─── Call sites ──────────────────────────────────────────────────────────────

describe('tier-hint narrowing', () => {
  it.each([
    [0.25, [HAIKU.id, SONNET.id]],
    [0.5, [HAIKU.id]],
  ])('economical hint at m = %s → %s', (m, ids) => {
    const fleet = [HAIKU, OPUS, SONNET];
    const out = constrainFleetToTierHint(fleet, 'economical-cloud', selector(fleet, m, 'main_loop'));
    expect(out.map((p) => p.id)).toEqual(ids);
  });
});

describe('SAAR candidate', () => {
  it.each([
    ['planning', 0.1, OPUS.id],
    ['planning', 0.5, SONNET.id],
    ['tool_result', 0.1, SONNET.id],
    ['tool_result', 0.5, HAIKU.id],
  ] as const)('%s at m = %s is what the Turn Envelope picks: %s', (turn_type, m, id) => {
    const fleet = [HAIKU, SONNET, OPUS];
    const s = selector(fleet, m, turn_type);
    expect(enrichRequestWithSaarCandidate(request({ turn_type }), fleet, s).candidate_model_id).toBe(id);
  });
});

describe('tool_result sub-route', () => {
  const lookup = (pinned: ModelProfile, fleet: readonly ModelProfile[], s?: TierSelector) => {
    const pinner = new SessionPinner();
    pinner.recordPin('s', pinned.id, 'initial');
    return pinner.lookupPin(request({ turn_type: 'tool_result', estimated_input_tokens: 500 }), fleet, s && { selector: s });
  };
  /** Two economical models of the pinned provider; the first is not the cheapest. */
  const DEARER = model('anthropic', 'econ-first', 'economical-cloud', 0.9, HAIKU_CAPS);

  it('without a selector: the first economical model of the provider, as upstream', () => {
    const result = lookup(OPUS, [OPUS, DEARER, HAIKU]);
    expect(result.action).toBe('sub_route');
    expect(result.subRouteModel?.id).toBe(DEARER.id);
  });

  it('with a selector: the best eligible model, same provider only', () => {
    const fleet = [OPUS, HAIKU, SONNET, { ...SONNET_OR, capabilities: { ...SONNET_CAPS, tool_use: 1 } }];
    const at = (m: number) => {
      // The fleet the pinner sees carries effective prices.
      const priced = fleet.map((p) =>
        p.provider === 'anthropic'
          ? { ...p, pricing: { ...p.pricing, fallback_cost_per_1m: p.pricing.fallback_cost_per_1m * m } }
          : p,
      );
      return lookup(priced[0]!, priced, selector(fleet, m, 'tool_result')).subRouteModel?.id;
    };
    expect(at(0.1)).toBe(SONNET.id);
    expect(at(0.5)).toBe(HAIKU.id);
  });

  it('keeps the pin when the pinned model itself is the best economical choice', () => {
    const fleet = [SONNET, HAIKU];
    const result = lookup(SONNET, fleet, selector(fleet, 0.1, 'tool_result'));
    expect(result.action).toBe('use_pin');
    expect(result.pinnedModel?.id).toBe(SONNET.id);
  });
});

describe('SAAR and an also-eligible candidate', () => {
  /** A session pinned to a cheap model; the turn's candidate is Sonnet. */
  function lookupTwice(candidateTier?: Tier) {
    const pinner = new SessionPinner({ saarConfig: DEFAULT_SAAR_CONFIG });
    const fleet = [HAIKU, SONNET];
    pinner.recordPin('s', HAIKU.id, 'initial');
    const s = selector(fleet, 0.1, 'tool_result');
    const turn = request({
      turn_type: 'tool_result',
      candidate_model_id: SONNET.id,
      // Past the sub-route size, so only the SAAR rules apply.
      estimated_input_tokens: 5_000,
    });
    const results = [];
    for (let i = 0; i < 6; i++) {
      results.push(pinner.lookupPin(turn, fleet, { selector: s, ...(candidateTier ? { candidateTier } : {}) }));
      pinner.recordSaarTurn('s');
    }
    return { results, pinned: pinner.getPin('s')?.pinned_model_id };
  }

  it('serving the economical tier is not a tier upgrade: the pin stays', () => {
    const { results, pinned } = lookupTwice('economical-cloud');
    expect(results.map((r) => r.pinnedModel?.id)).toEqual(Array(6).fill(HAIKU.id));
    expect(results.some((r) => r.action === 'saar_route' || r.saarReason === 'saar_tier_upgrade')).toBe(false);
    expect(pinned).toBe(HAIKU.id);
  });

  it('serving its own tier still is one', () => {
    const { results } = lookupTwice('frontier-cloud');
    expect(results.some((r) => r.action === 'saar_route' || r.saarReason === 'saar_tier_upgrade')).toBe(true);
    // Without a served tier the model's own tier counts, as upstream.
    expect(lookupTwice().results).toEqual(results);
  });
});

describe('expected cost', () => {
  it('prices a tier by the model that would serve it', () => {
    const fleet = [HAIKU, SONNET, OPUS];
    const s = selector(fleet, 0.1, 'tool_result');
    const catalog = new CatalogPriceResolver(null);
    expect(resolveTierCostPer1M('economical-cloud', fleet, catalog)).toBe(0.3);
    expect(resolveTierCostPer1M('economical-cloud', fleet, catalog, s)).toBe(6);
  });
});

describe('context overflow', () => {
  const small = (p: ModelProfile): ModelProfile => ({ ...p, limits: { max_input_tokens: 10_000 } });
  const big = request({ turn_type: 'planning', estimated_input_tokens: 50_000 });

  it('the frontier fallback uses the strategy among the models that fit', () => {
    const fleet = [SONNET, OPUS];
    expect(resolveContextOverflowFallback(fleet, big, null).model?.id).toBe(SONNET.id);
    const s = selector(fleet, 0.1, 'planning');
    expect(resolveContextOverflowFallback(fleet, big, null, undefined, s).model?.id).toBe(OPUS.id);
    const opusSmall = [SONNET, small(OPUS)];
    expect(
      resolveContextOverflowFallback(opusSmall, big, null, undefined, selector(opusSmall, 0.1, 'planning')).model?.id,
    ).toBe(SONNET.id);
  });

  it('no escalation while an also-eligible model can serve the economical tier', () => {
    const full = [small(HAIKU), SONNET];
    const rejected = [{ model_id: HAIKU.id, score: 0, shortfall: 1, rejected_reason: 'context_fit_exceeded' }];
    expect(needsContextOverflowFallback([SONNET], rejected, full)).toBe(true);
    expect(needsContextOverflowFallback([SONNET], rejected, full, selector(full, 0.1, 'tool_result'))).toBe(false);
    expect(needsContextOverflowFallback([SONNET], rejected, full, selector(full, 0.5, 'tool_result'))).toBe(true);
  });
});
