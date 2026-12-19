/**
 * Golden routing suite: the upstream baseline.
 *
 * Freezes today's routing decisions so later work can prove that, with no
 * config file (and with `{ "version": 1 }`), routing is unchanged. Each
 * scenario runs on its own router built the way the pi extension builds it
 * (`createDispatchOptions` + `createRouterFromFleet`), on a frozen fleet from
 * `fixtures/fleet.json`, with requests built by the extension's own
 * `buildRoutingRequest` from pi-shaped messages.
 *
 * Deterministic by construction:
 * - `Date` is pinned (SAAR idle timers, DeepSeek/Z.ai peak pricing);
 * - every `SMART_ROUTER_*` env var is cleared, so typed judgment is off;
 * - HyDRA uses a recorded requirement vector per prompt instead of ONNX;
 * - hardware probe and local runtime are stubbed (no zero-tier models anyway).
 *
 * Snapshotted per turn: selected_model_id, tier, stage, reason_code,
 * estimated_cost_usd, plus the request's turn_type and token estimate.
 * The decision's `features` sidecar and latency are not snapshotted.
 *
 * Re-record ONLY when rebasing onto a new upstream:
 *   npx vitest run tests/golden -u
 */
import { describe, expect, it } from 'vitest';

import { CatalogPriceResolver } from '../../src/domain/pricing/resolver/catalog-price-resolver.js';
import { CATALOGS, SCENARIOS, TURN_COUNT, runScenario, useGoldenEnvironment, type GoldenRow } from './harness.js';

// ─── Suite ───────────────────────────────────────────────────────────────────

useGoldenEnvironment();

describe('golden routing parity with upstream', () => {
  it('records at least 30 turns', () => {
    expect(TURN_COUNT).toBeGreaterThanOrEqual(30);
  });

  for (const [catalogName, catalog] of Object.entries(CATALOGS)) {
    it(`matches the baseline snapshot (${catalogName})`, async () => {
      const golden: Record<string, GoldenRow[]> = {};
      for (const scenario of SCENARIOS) golden[scenario.name] = await runScenario(scenario, catalog);
      await expect(`${JSON.stringify(golden, null, 2)}\n`).toMatchFileSnapshot(
        `./__snapshots__/routing-parity.${catalogName}.json`,
      );
    });
  }

  // An explicit per-request CatalogPriceResolver must route exactly like the default.
  for (const [catalogName, catalog] of Object.entries(CATALOGS)) {
    it(`explicit CatalogPriceResolver per request equals the baseline (${catalogName})`, async () => {
      const golden: Record<string, GoldenRow[]> = {};
      for (const scenario of SCENARIOS) {
        golden[scenario.name] = await runScenario(scenario, catalog, {
          priceResolver: new CatalogPriceResolver(catalog),
        });
      }
      await expect(`${JSON.stringify(golden, null, 2)}\n`).toMatchFileSnapshot(
        `./__snapshots__/routing-parity.${catalogName}.json`,
      );
    });
  }

  it('is deterministic: a second run gives the same rows', async () => {
    const a = await runScenario(SCENARIOS[15]!, null);
    const b = await runScenario(SCENARIOS[15]!, null);
    expect(b).toEqual(a);
  });
});
