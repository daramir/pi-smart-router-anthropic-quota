/** Composition root: config → pricing stages, filters and the request view. */
import { describe, expect, it, vi } from 'vitest';

import { composeRoutingFeatures } from '../../../src/composition/routing-features.js';
import { PRICING_STAGE_ORDER } from '../../../src/domain/pricing/pipeline/index.js';
import { UserConfigSchema, type UserConfigInput } from '../../../src/domain/types/user-config.js';
import type { PriceCatalog, RoutingRequest } from '../../../src/domain/types/index.js';
import {
  EMPTY_CATALOG,
  FLEET,
  HAIKU_SUB,
  NOW,
  OPUS_SUB,
  SONNET_OR,
  SONNET_SUB,
  entry,
  quotaPort,
  snapshot,
  win,
} from './fixtures.js';

const cfg = (raw: UserConfigInput) => UserConfigSchema.parse(raw);
const QUOTA = quotaPort(snapshot({ anthropic: entry() })); // x = 0.46 → m = 0.1
const request = (patch: Partial<RoutingRequest> = {}): RoutingRequest => ({
  request_id: 'r1',
  session_id: 's1',
  prompt_text: 'Plan the auth migration',
  turn_type: 'planning',
  estimated_input_tokens: 10_000,
  ...patch,
});
const ids = (stages: readonly { id: string }[]) => stages.map((s) => s.id);

describe('composeRoutingFeatures', () => {
  it.each([
    ['null config', null],
    ['{}', cfg({})],
    ['{version:1}', cfg({ version: 1 })],
    ['quota section present but disabled', cfg({ anthropic_quota: { enabled: false, multiplier: { pace: { seven_day: { enabled: true } } } } })],
  ])('%s → nothing wired, requestView null', (_label, config) => {
    const f = composeRoutingFeatures(config, { quotaSnapshot: QUOTA });
    expect(f.pricingStages).toEqual([]);
    expect(f.fleetFilters).toEqual([]);
    expect(f.requestView).toBeNull();
    expect(f.turnEnvelopeContextFit).toBe(false);
    expect(f.warnings).toEqual([]);
  });

  it('tiered pricing only → TieredRateStage', () => {
    const f = composeRoutingFeatures(cfg({ pricing: { tiered_pricing: { enabled: true } } }));
    expect(ids(f.pricingStages)).toEqual(['tiered-rate']);
    expect(f.requestView).not.toBeNull();
  });

  it('quota only → subscription-quota + force-exemption', () => {
    const f = composeRoutingFeatures(cfg({ anthropic_quota: { enabled: true } }), { quotaSnapshot: QUOTA });
    expect(ids(f.pricingStages)).toEqual(['subscription-quota', 'force-exemption']);
  });

  it('all pricing features → stages in the fixed pipeline order', () => {
    const f = composeRoutingFeatures(
      cfg({ pricing: { tiered_pricing: { enabled: true } }, anthropic_quota: { enabled: true } }),
      { quotaSnapshot: QUOTA },
    );
    expect(ids(f.pricingStages)).toEqual([...PRICING_STAGE_ORDER]);
  });

  it('quota enabled without a snapshot port → not wired, with a warning', () => {
    const f = composeRoutingFeatures(cfg({ anthropic_quota: { enabled: true } }));
    expect(f.pricingStages).toEqual([]);
    expect(f.requestView).toBeNull();
    expect(f.warnings).toEqual([expect.stringContaining('no quota snapshot')]);
  });

  it('calibration_log, which nothing reads yet, gives a warning', () => {
    const f = composeRoutingFeatures(cfg({ calibration_log: { enabled: true } }));
    expect(f.warnings).toEqual([expect.stringContaining('calibration_log is not implemented yet')]);
  });

  it('tier selection: ports only for what the config turns on', () => {
    const rule = { match: 'a/b', also_eligible: [{ tier: 'economical-cloud', when: { max_quota_multiplier: 0.25 } }] };
    const portsOf = (patch: Record<string, unknown>) => composeRoutingFeatures(cfg(patch)).tierSelectionPorts;

    expect(portsOf({})).toEqual({});
    expect(portsOf({ model_overrides: [{ match: 'a/b', quality_bias: 0.1 }] })).toEqual({});
    expect(Object.keys(portsOf({ model_overrides: [rule] }))).toEqual(['tierEligibility']);
    expect(portsOf({ tier_selection: { mode: 'quality_cost' } }).tierSelection?.id).toBe('quality_cost');
    expect(portsOf({ tier_selection: { mode: 'quality_cost' } }).tierEligibility).toBeUndefined();
  });

  it('tier selection alone needs no priced view and gives no warning', () => {
    const f = composeRoutingFeatures(cfg({ tier_selection: { mode: 'quality_cost' } }));
    expect(f.requestView).toBeNull();
    expect(f.warnings).toEqual([]);
  });

  it('soft limit enabled → SoftLimitFilter wired, requestView active', () => {
    const f = composeRoutingFeatures(cfg({ pricing: { soft_limit: { enabled: true } } }));
    expect(f.fleetFilters).toHaveLength(1);
    expect(f.fleetFilters[0]!.id).toBe('soft-limit');
    expect(f.requestView).not.toBeNull();
    expect(f.warnings).toEqual([]);
    expect(f.turnEnvelopeContextFit).toBe(true);
  });

  it.each([
    [{}, false],
    [{ pricing: { soft_limit: { enabled: true } } }, true],
    [{ tier_selection: { mode: 'quality_cost' } }, true],
    [{ tier_selection: { mode: 'cheapest' } }, false],
    [{ pricing: { tiered_pricing: { enabled: true } } }, false],
  ] as [UserConfigInput, boolean][])('turnEnvelopeContextFit for %j → %s', (raw, expected) => {
    expect(composeRoutingFeatures(cfg(raw)).turnEnvelopeContextFit).toBe(expected);
  });
});

describe('requestView', () => {
  const quotaOn = composeRoutingFeatures(cfg({ anthropic_quota: { enabled: true } }), {
    quotaSnapshot: QUOTA,
    catalog: () => EMPTY_CATALOG,
  });

  it('projects effective prices and pairs them with a matching resolver', () => {
    const view = quotaOn.requestView!(FLEET, request(), NOW);
    const sonnet = view.fleet.find((p) => p.id === SONNET_SUB.id)!;
    expect(sonnet.pricing.fallback_cost_per_1m).toBeCloseTo(0.6, 10);
    expect(view.priceResolver.rate(sonnet)).toMatchObject({ cost_per_1m_tokens: sonnet.pricing.fallback_cost_per_1m, api_cost_per_1m: 6 });
    expect(view.fleet.find((p) => p.id === SONNET_OR.id)!.pricing.fallback_cost_per_1m).toBe(6);
    expect(FLEET.find((p) => p.id === SONNET_SUB.id)!.pricing.fallback_cost_per_1m).toBe(6); // input untouched
  });

  it('passes the force target and token estimate into pricing', () => {
    const excluded = composeRoutingFeatures(cfg({ anthropic_quota: { enabled: true } }), {
      quotaSnapshot: quotaPort(snapshot({ anthropic: entry({ five_hour: win(0.97) }) })),
    });
    const plain = excluded.requestView!(FLEET, request(), NOW);
    expect(plain.fleet.find((p) => p.id === OPUS_SUB.id)!.healthy).toBe(false);
    const forced = excluded.requestView!(FLEET, request({ force_model_id: OPUS_SUB.id }), NOW);
    expect(forced.fleet.find((p) => p.id === OPUS_SUB.id)!.healthy).not.toBe(false);

    const tiered = composeRoutingFeatures(cfg({ pricing: { tiered_pricing: { enabled: true } } }));
    const big = tiered.requestView!(FLEET, request({ estimated_input_tokens: 150_000 }), NOW);
    expect(big.priceResolver.rate(HAIKU_SUB).api_cost_per_1m).toBe(1.5);
    const noEstimate: RoutingRequest = { ...request({ prompt_text: 'x'.repeat(600_000) }) };
    delete (noEstimate as { estimated_input_tokens?: number }).estimated_input_tokens;
    const fallback = tiered.requestView!(FLEET, noEstimate, NOW); // chars/4 = 150k tokens
    expect(fallback.priceResolver.rate(HAIKU_SUB).api_cost_per_1m).toBe(1.5);
  });

  it('reads the catalog on every request, so a refreshed catalog applies', () => {
    let catalog: PriceCatalog | null = EMPTY_CATALOG;
    const f = composeRoutingFeatures(cfg({ pricing: { tiered_pricing: { enabled: true } } }), { catalog: () => catalog });
    expect(f.requestView!(FLEET, request(), NOW).priceResolver.rate(SONNET_OR).api_cost_per_1m).toBe(6);
    catalog = { ...EMPTY_CATALOG, source: 'override', user_overrides: { [SONNET_OR.id]: 4 } };
    expect(f.requestView!(FLEET, request(), NOW).priceResolver.rate(SONNET_OR).api_cost_per_1m).toBe(4);
  });

  it('reports duplicate model ids through the port', () => {
    const onDuplicateModelId = vi.fn();
    const f = composeRoutingFeatures(cfg({ pricing: { tiered_pricing: { enabled: true } } }), { onDuplicateModelId });
    f.requestView!([SONNET_OR, SONNET_OR], request(), NOW);
    expect(onDuplicateModelId).toHaveBeenCalledWith(SONNET_OR.id);
  });
});
