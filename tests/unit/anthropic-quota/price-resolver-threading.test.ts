/**
 * The price resolver reaches every price-reading site.
 * Upstream parity (catalog default and an explicit CatalogPriceResolver) is pinned
 * by tests/golden; this file proves a non-default resolver is actually used.
 */
import { describe, expect, it } from 'vitest';

import { createRoutingContext } from '../../../src/domain/pipeline/router-pipeline.js';
import {
  asPriceResolver,
  resolveFrugalityCostPer1M,
} from '../../../src/domain/pricing/price-resolution.js';
import { CatalogPriceResolver } from '../../../src/domain/pricing/resolver/catalog-price-resolver.js';
import type { PriceResolverPort, ResolvedRate } from '../../../src/domain/pricing/resolver/port.js';
import { resolveTierCostPer1M } from '../../../src/domain/routing/expected-cost.js';
import type { ModelProfile, PriceCatalog, RoutingRequest } from '../../../src/domain/types/index.js';
import { GatewayDispatch } from '../../../src/infrastructure/gateway/gateway-dispatch.js';
import { estimateRoutingCost } from '../../../src/infrastructure/telemetry/routing-telemetry.js';

const model = (id: string, tier: ModelProfile['tier'], cost: number, extra: Partial<ModelProfile['pricing']> = {}): ModelProfile => ({
  id,
  tier,
  provider: 'anthropic',
  capabilities: { reasoning: 0.9, code_gen: 0.9, tool_use: 0.9 },
  pricing: { fallback_cost_per_1m: cost, ...extra },
});

const SONNET = model('claude-sonnet-5-5', 'frontier-cloud', 6);
const HAIKU = model('claude-haiku-5-5', 'economical-cloud', 0.6);
const CATALOG: PriceCatalog = {
  registry_snapshot: {},
  user_overrides: { 'claude-sonnet-5-5': 3 },
  last_updated: '2026-11-14T00:00:00.000Z',
  source: 'override',
};

/** Effective rate = 10% of api; records every model it was asked about. */
function spyResolver(api: Record<string, number>): PriceResolverPort & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    rate(m): ResolvedRate {
      asked.push(m.id);
      const a = api[m.id] ?? m.pricing.fallback_cost_per_1m;
      return { model_id: m.id, cost_per_1m_tokens: a * 0.1, source: 'override', api_cost_per_1m: a };
    },
  };
}

const request = (overrides: Partial<RoutingRequest> = {}): RoutingRequest => ({
  request_id: 'r1',
  session_id: 's1',
  prompt_text: 'Plan the migration of the auth module',
  turn_type: 'planning',
  estimated_input_tokens: 1_000_000,
  ...overrides,
});

describe('createRoutingContext price precedence', () => {
  it('default is a CatalogPriceResolver over options.priceCatalog', () => {
    const ctx = createRoutingContext({ request: request(), options: { priceCatalog: CATALOG }, fleet: [SONNET] });
    expect(ctx.prices).toBeInstanceOf(CatalogPriceResolver);
    expect(ctx.prices.rate(SONNET)).toMatchObject({ cost_per_1m_tokens: 3, api_cost_per_1m: 3, source: 'override' });
  });

  it('options.priceResolver beats the catalog; the per-request resolver beats both', () => {
    const fromOptions = spyResolver({});
    const perRequest = spyResolver({});
    const a = createRoutingContext({ request: request(), options: { priceCatalog: CATALOG, priceResolver: fromOptions }, fleet: [] });
    expect(a.prices).toBe(fromOptions);
    const b = createRoutingContext({
      request: request(),
      options: { priceCatalog: CATALOG, priceResolver: fromOptions },
      fleet: [],
      priceResolver: perRequest,
    });
    expect(b.prices).toBe(perRequest);
  });
});

describe('price-reading functions accept a resolver', () => {
  it('asPriceResolver(catalog) equals CatalogPriceResolver; a resolver passes through', () => {
    for (const m of [SONNET, HAIKU]) {
      expect(asPriceResolver(CATALOG).rate(m)).toEqual(new CatalogPriceResolver(CATALOG).rate(m));
      expect(asPriceResolver(null).rate(m)).toEqual(new CatalogPriceResolver(null).rate(m));
    }
    const r = spyResolver({});
    expect(asPriceResolver(r)).toBe(r);
  });

  it('frugality uses the effective rate; quota_cost_per_1m still wins', () => {
    const r = spyResolver({ 'claude-sonnet-5-5': 6 });
    expect(resolveFrugalityCostPer1M(SONNET, r)).toBeCloseTo(0.6);
    const quota = model('cursor-auto', 'frontier-cloud', 6, { quota_cost_per_1m: 2 });
    expect(resolveFrugalityCostPer1M(quota, r)).toBe(2);
  });

  it('tier cost (expected-cost) reads the resolver', () => {
    expect(resolveTierCostPer1M('frontier-cloud', [SONNET], spyResolver({}))).toBeCloseTo(0.6);
    expect(resolveTierCostPer1M('frontier-cloud', [SONNET], CATALOG)).toBe(3);
  });

  it('estimated cost reports the API-equivalent rate, not the effective one', () => {
    const r = spyResolver({ 'claude-sonnet-5-5': 6 });
    const peak = { now: new Date('2026-11-14T12:00:00Z') };
    expect(estimateRoutingCost(SONNET, request(), r, null, peak)).toBeCloseTo(6);
    expect(estimateRoutingCost(SONNET, request(), CATALOG, null, peak)).toBeCloseTo(3);
  });
});

describe('GatewayDispatch threads the per-request resolver', () => {
  it('estimated_cost_usd follows the per-request resolver, and only for that request', async () => {
    const dispatch = new GatewayDispatch([HAIKU, SONNET], { priceCatalog: CATALOG });
    const base = await dispatch.dispatch(request());
    const r = spyResolver({ 'claude-sonnet-5-5': 8, 'claude-haiku-5-5': 0.8 });
    const withResolver = await dispatch.dispatch(request({ request_id: 'r2' }), { priceResolver: r });
    const after = await dispatch.dispatch(request({ request_id: 'r3' }));

    expect(withResolver.selected_model_id).toBe(base.selected_model_id);
    expect(r.asked).toContain(withResolver.selected_model_id);
    const api = withResolver.selected_model_id === 'claude-sonnet-5-5' ? 8 : 0.8;
    expect(withResolver.estimated_cost_usd).toBeCloseTo(api);
    expect(after.estimated_cost_usd).toBe(base.estimated_cost_usd);
    expect(base.estimated_cost_usd).not.toBeCloseTo(api);
  });
});
