/** User config schema and loader. */
import { describe, expect, it } from 'vitest';

import { DEFAULT_USER_CONFIG, UserConfigSchema } from '../../../src/domain/types/user-config.js';
import {
  globalUserConfigPath,
  loadUserConfig,
  projectUserConfigPath,
} from '../../../src/config/user-config-loader.js';

/** A full personal config using every section. */
const PERSONAL = {
  version: 1,
  model_overrides: [
    { match: 'anthropic/claude-haiku-5-5', capabilities: { reasoning: 0.45, code_gen: 0.7, tool_use: 0.85 }, flags: { no_thinking: true } },
    { match: 'openrouter/anthropic/claude-haiku-5.5', capabilities: { reasoning: 0.45, code_gen: 0.7, tool_use: 0.85 }, flags: { no_thinking: true } },
    { match: '**/claude-opus-*', capabilities: { reasoning: 0.97, code_gen: 0.95, tool_use: 0.95 }, quality_bias: 0.0 },
    {
      match: '**/claude-sonnet-*',
      capabilities: { reasoning: 0.9, code_gen: 0.92, tool_use: 0.93 },
      also_eligible: [{ tier: 'economical-cloud', when: { max_quota_multiplier: 0.25 } }],
    },
  ],
  tier_selection: {
    mode: 'quality_cost',
    lambda_cost: { planning: 0.5, tool_result: 0.5, subagent: 0.5, default: 0.5 },
    quality_capability: { planning: 'reasoning', tool_result: 'tool_use', subagent: 'tool_use', default: 'reasoning' },
    cost_ref_per_1m: 15,
    tie_break: 'prefer_subscription',
  },
  pricing: { tiered_pricing: { enabled: true }, soft_limit: { enabled: true, from_price_tiers: true, margin: 0.9 } },
  anthropic_quota: {
    enabled: true,
    poll: { min_interval_s: 300, assistant_turns: 5, user_turns: 3, await_on_prompt_ms: 1500, bootstrap_on_session_start: true, backoff_max_s: 3600 },
    multiplier: {
      exponent: 7, floor: 0.1, steps: [0.1, 0.25, 0.5, 1], round: 'up', exclude_at: 0.95,
      pace: {
        five_hour: { enabled: true, gain: 1, tolerance: 0.2, min_elapsed: 0.1 },
        seven_day: { enabled: true, gain: 1, tolerance: 0.2, min_elapsed: 1 / 7 },
      },
    },
    stale_after_s: null,
  },
  calibration_log: { enabled: true },
};

describe('UserConfigSchema', () => {
  it('{} and {version:1} parse to all-defaults with every feature OFF', () => {
    expect(UserConfigSchema.parse({})).toEqual(DEFAULT_USER_CONFIG);
    expect(UserConfigSchema.parse({ version: 1 })).toEqual(DEFAULT_USER_CONFIG);
    expect(DEFAULT_USER_CONFIG.anthropic_quota.enabled).toBe(false);
    expect(DEFAULT_USER_CONFIG.pricing.tiered_pricing.enabled).toBe(false);
    expect(DEFAULT_USER_CONFIG.pricing.soft_limit.enabled).toBe(false);
    expect(DEFAULT_USER_CONFIG.tier_selection.mode).toBe('cheapest');
    expect(DEFAULT_USER_CONFIG.model_overrides).toEqual([]);
    expect(DEFAULT_USER_CONFIG.calibration_log.enabled).toBe(false);
    expect(DEFAULT_USER_CONFIG.anthropic_quota.multiplier.pace).toEqual({
      five_hour: { enabled: false, gain: 1, tolerance: 0.2, min_elapsed: 0.1 },
      seven_day: { enabled: false, gain: 1, tolerance: 0.2, min_elapsed: 1 / 7 },
    });
  });

  it('a full personal config parses', () => {
    expect(UserConfigSchema.safeParse(PERSONAL).success).toBe(true);
  });

  it('a partial section is filled with defaults', () => {
    const c = UserConfigSchema.parse({ anthropic_quota: { enabled: true, poll: { user_turns: 4 } } });
    expect(c.anthropic_quota.poll).toMatchObject({ user_turns: 4, assistant_turns: 5, min_interval_s: 300 });
    expect(c.anthropic_quota.multiplier.steps).toEqual([0.1, 0.25, 0.5, 1]);
  });

  it.each([
    ['unknown top-level key', { surprise: 1 }],
    ['unknown nested key', { anthropic_quota: { enabled: true, polll: {} } }],
    ['version 2', { version: 2 }],
    ['steps not ascending', { anthropic_quota: { multiplier: { steps: [0.5, 0.25, 1] } } }],
    ['step above 1', { anthropic_quota: { multiplier: { steps: [0.1, 1.5] } } }],
    ['floor above steps[0]', { anthropic_quota: { multiplier: { floor: 0.3 } } }],
    ['exclude_at 0', { anthropic_quota: { multiplier: { exclude_at: 0 } } }],
    ['exponent 0', { anthropic_quota: { multiplier: { exponent: 0 } } }],
    ['negative lambda', { tier_selection: { lambda_cost: { planning: -1 } } }],
    ['cost_ref 0', { tier_selection: { cost_ref_per_1m: 0 } }],
    ['margin 1.2', { pricing: { soft_limit: { margin: 1.2 } } }],
    ['empty match', { model_overrides: [{ match: '' }] }],
    ['bad tier', { model_overrides: [{ match: 'a/b', tier: 'mega' }] }],
    ['max_quota_multiplier 0', { model_overrides: [{ match: 'a/b', also_eligible: [{ tier: 'frontier-cloud', when: { max_quota_multiplier: 0 } }] }] }],
    ['poll int 0', { anthropic_quota: { poll: { user_turns: 0 } } }],
    ['await > 5000', { anthropic_quota: { poll: { await_on_prompt_ms: 6000 } } }],
    ['pace gain < 0', { anthropic_quota: { multiplier: { pace: { seven_day: { gain: -1 } } } } }],
    ['pace tolerance < 0', { anthropic_quota: { multiplier: { pace: { five_hour: { tolerance: -0.1 } } } } }],
    ['pace min_elapsed 0', { anthropic_quota: { multiplier: { pace: { seven_day: { min_elapsed: 0 } } } } }],
    ['pace min_elapsed > 1', { anthropic_quota: { multiplier: { pace: { five_hour: { min_elapsed: 1.5 } } } } }],
    ['unknown pace window', { anthropic_quota: { multiplier: { pace: { opus: {} } } } }],
  ])('rejects %s', (_label, raw) => {
    expect(UserConfigSchema.safeParse(raw).success).toBe(false);
  });
});

describe('loadUserConfig', () => {
  const AGENT = '/agent';
  const CWD = '/work/proj';
  const G = globalUserConfigPath(AGENT);
  const P = projectUserConfigPath(CWD);

  function fsWith(files: Record<string, string>) {
    return {
      readFile: (p: string) => {
        if (p in files) return files[p]!;
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
      stat: (p: string) => ({ mtimeMs: p === G ? 111 : 222 }),
    };
  }

  it('global and project config paths', () => {
    expect(G).toBe('/agent/extensions/smart-router/config.json');
    expect(P).toBe('/work/proj/.pi/extensions/smart-router/config.json');
  });

  it('no files → config null, no warnings', () => {
    expect(loadUserConfig({ agentDir: AGENT, cwd: CWD, trusted: true, ...fsWith({}) })).toEqual({
      config: null,
      warnings: [],
      sources: [],
    });
  });

  it('global only', () => {
    const r = loadUserConfig({ agentDir: AGENT, cwd: CWD, trusted: false, ...fsWith({ [G]: '{"anthropic_quota":{"enabled":true}}' }) });
    expect(r.config!.anthropic_quota.enabled).toBe(true);
    expect(r.sources).toEqual([{ layer: 'global', path: G, mtimeMs: 111 }]);
  });

  it('project wins per key; overrides are concatenated global-first', () => {
    const r = loadUserConfig({
      agentDir: AGENT,
      cwd: CWD,
      trusted: true,
      ...fsWith({
        [G]: JSON.stringify({ anthropic_quota: { enabled: true, poll: { user_turns: 4 } }, model_overrides: [{ match: 'g/*' }] }),
        [P]: JSON.stringify({ anthropic_quota: { poll: { assistant_turns: 9 } }, model_overrides: [{ match: 'p/*' }] }),
      }),
    });
    expect(r.config!.anthropic_quota).toMatchObject({ enabled: true, poll: { user_turns: 4, assistant_turns: 9 } });
    expect(r.config!.model_overrides.map((o) => o.match)).toEqual(['g/*', 'p/*']);
    expect(r.sources.map((s) => s.layer)).toEqual(['global', 'project']);
  });

  it('an untrusted project is ignored', () => {
    const r = loadUserConfig({ agentDir: AGENT, cwd: CWD, trusted: false, ...fsWith({ [P]: '{"anthropic_quota":{"enabled":true}}' }) });
    expect(r.config).toBeNull();
  });

  it('a malformed global layer is ignored with a warning; a valid project still applies', () => {
    const r = loadUserConfig({
      agentDir: AGENT,
      cwd: CWD,
      trusted: true,
      ...fsWith({ [G]: '{not json', [P]: '{"anthropic_quota":{"enabled":true}}' }),
    });
    expect(r.config!.anthropic_quota.enabled).toBe(true);
    expect(r.warnings).toEqual([`${G}: invalid JSON; ignored`]);
  });

  it('a schema-invalid layer names the bad key', () => {
    const r = loadUserConfig({ agentDir: AGENT, cwd: CWD, trusted: false, ...fsWith({ [G]: '{"anthropic_quota":{"enabld":true}}' }) });
    expect(r.config).toBeNull();
    expect(r.warnings[0]).toContain('invalid config');
    expect(r.warnings[0]).toContain('anthropic_quota');
  });

  it('warns when the soft limit is enabled without tiered pricing', () => {
    const r = loadUserConfig({ agentDir: AGENT, cwd: CWD, trusted: false, ...fsWith({ [G]: '{"pricing":{"soft_limit":{"enabled":true}}}' }) });
    expect(r.warnings).toEqual(['pricing.soft_limit is enabled without tiered_pricing: last-resort models will be priced at base rate']);
  });

  it('a cross-layer constraint failure falls back to the global layer', () => {
    const r = loadUserConfig({
      agentDir: AGENT,
      cwd: CWD,
      trusted: true,
      ...fsWith({
        [G]: '{"anthropic_quota":{"enabled":true,"multiplier":{"steps":[0.25,1],"floor":0.2}}}',
        [P]: '{"anthropic_quota":{"multiplier":{"steps":[0.1,1]}}}',
      }),
    });
    expect(r.warnings[0]).toContain('merged config invalid');
    expect(r.config!.anthropic_quota.multiplier.steps).toEqual([0.25, 1]);
  });
});
