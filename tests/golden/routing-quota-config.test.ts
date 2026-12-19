/**
 * Golden routing suite with every opt-in feature on: model overrides,
 * quality-cost selection, tiered pricing, soft limit and quota pricing with
 * pace, at 46% of the 5-hour window. Same sessions and fleet as
 * `routing-parity.test.ts`, which holds the result without a config.
 *
 * A change here is a change in what an opted-in user gets. Read the diff turn
 * by turn before re-recording: npx vitest run tests/golden -u
 */
import { describe, expect, it } from 'vitest';

import { composeRoutingFeatures, UserConfigSchema, type QuotaView } from '../../src/index.js';
import { FIXED_NOW, SCENARIOS, runScenario, useGoldenEnvironment, type GoldenRow } from './harness.js';

const PACE = { enabled: true, gain: 1, tolerance: 0.2 };

const CONFIG = UserConfigSchema.parse({
  version: 1,
  model_overrides: [
    {
      match: 'anthropic/claude-haiku-5-5',
      capabilities: { reasoning: 0.45, code_gen: 0.7, tool_use: 0.85 },
      flags: { no_thinking: true },
    },
    {
      match: 'openrouter/anthropic/claude-haiku-5.5',
      capabilities: { reasoning: 0.45, code_gen: 0.7, tool_use: 0.85 },
      flags: { no_thinking: true },
    },
    {
      match: '**/claude-opus-*',
      capabilities: { reasoning: 0.97, code_gen: 0.95, tool_use: 0.95 },
      quality_bias: 0,
    },
    {
      match: '**/claude-sonnet-*',
      capabilities: { reasoning: 0.9, code_gen: 0.92, tool_use: 0.93 },
      also_eligible: [{ tier: 'economical-cloud', when: { max_quota_multiplier: 0.25 } }],
    },
  ],
  tier_selection: { mode: 'quality_cost' },
  pricing: { tiered_pricing: { enabled: true }, soft_limit: { enabled: true } },
  anthropic_quota: {
    enabled: true,
    multiplier: {
      pace: { five_hour: { ...PACE, min_elapsed: 0.1 }, seven_day: { ...PACE, min_elapsed: 0.142857 } },
    },
  },
});

const at = (hours: number) => new Date(FIXED_NOW.getTime() + hours * 3_600_000).toISOString();

/** 46% of the 5h window and 10% of the week, both half elapsed: on pace. */
const QUOTA: QuotaView = {
  snapshot: {
    version: 1,
    written_at: FIXED_NOW.toISOString(),
    writer: 'golden',
    providers: {
      anthropic: {
        subscription: true,
        fetched_at: FIXED_NOW.toISOString(),
        last_attempt_at: FIXED_NOW.toISOString(),
        status: 'ok',
        backoff_until: null,
        five_hour: { u: 0.46, resets_at: at(2.5), locked: false },
        seven_day: { u: 0.1, resets_at: at(84), locked: false },
        families: { opus: null, sonnet: null },
        extra_usage_enabled: false,
      },
    },
  },
  lockHints: new Map(),
};

useGoldenEnvironment();

describe('golden routing with the full opt-in config', () => {
  it('matches the recorded decisions at 46% of the 5-hour window', async () => {
    const features = composeRoutingFeatures(CONFIG, { quotaSnapshot: { current: () => QUOTA } });
    expect(features.warnings).toEqual([]);
    const golden: Record<string, GoldenRow[]> = {};
    for (const scenario of SCENARIOS) {
      golden[scenario.name] = await runScenario(scenario, null, {
        features,
        modelOverrides: CONFIG.model_overrides,
      });
    }
    await expect(`${JSON.stringify(golden, null, 2)}\n`).toMatchFileSnapshot(
      './__snapshots__/routing-quota-config.json',
    );
  });

  it('{ "version": 1 } routes like no config at all', async () => {
    const config = UserConfigSchema.parse({ version: 1 });
    const features = composeRoutingFeatures(config);
    for (const scenario of SCENARIOS) {
      expect(await runScenario(scenario, null, { features, modelOverrides: config.model_overrides })).toEqual(
        await runScenario(scenario, null),
      );
    }
  });
});
