/** User `model_overrides`: glob matching and how rules change a profile. */
import { describe, expect, it } from 'vitest';

import { applyModelOverrides } from '../../../src/config/apply-model-overrides.js';
import { compileGlob } from '../../../src/config/glob-match.js';
import { mapFleetFromRegistry } from '../../../src/config/pi-model-mapper.js';
import { applyMainLoopCapabilityFloor, isFlashClassModel } from '../../../src/domain/routing/flash-class.js';
import { ModelProfileSchema } from '../../../src/domain/types/schemas.js';
import { UserConfigSchema, type ModelOverrideRule } from '../../../src/domain/types/user-config.js';

import { DEEPSEEK, FLEET, HAIKU_OR, HAIKU_SUB, SONNET_SUB } from './fixtures.js';

const rules = (...model_overrides: unknown[]): readonly ModelOverrideRule[] =>
  UserConfigSchema.parse({ version: 1, model_overrides }).model_overrides;

describe('compileGlob', () => {
  it.each([
    ['**/claude-opus-*', 'anthropic/claude-opus-5-5', true],
    ['**/claude-opus-*', 'openrouter/anthropic/claude-opus-5.5', true],
    ['anthropic/claude-*', 'anthropic/claude-haiku-5-5', true],
    ['anthropic/claude-*', 'openrouter/anthropic/claude-x', false],
    ['anthropic/claude-haiku-5-5', 'anthropic/claude-haiku-5-5', true],
    ['anthropic/claude-haiku-5-5', 'anthropic/claude-haiku-5-5-v2', false],
    ['openrouter/*', 'openrouter/anthropic/claude-x', false],
    ['openrouter/**', 'openrouter/anthropic/claude-x', true],
    ['a/b?', 'a/bc', true],
    ['a?b', 'a/b', false],
    // "." is literal, not "any character".
    ['a/claude-5.5', 'a/claude-5x5', false],
    ['a/(x)+[y]', 'a/(x)+[y]', true],
  ])('%s vs %s → %s', (pattern, value, expected) => {
    expect(compileGlob(pattern)(value)).toBe(expected);
  });
});

describe('applyModelOverrides', () => {
  it('no rules, or no matching rule: the same array', () => {
    expect(applyModelOverrides(FLEET, [])).toBe(FLEET);
    expect(applyModelOverrides(FLEET, rules({ match: 'nobody/*', tier: 'zero-tier' }))).toBe(FLEET);
  });

  it('changes only matching models and never mutates the input', () => {
    const before = structuredClone(FLEET);
    const out = applyModelOverrides(FLEET, rules({ match: 'deepseek/*', tier: 'frontier-cloud' }));
    expect(FLEET).toEqual(before);
    expect(out.find((m) => m.id === DEEPSEEK.id)?.tier).toBe('frontier-cloud');
    for (const m of FLEET) if (m.id !== DEEPSEEK.id) expect(out).toContain(m);
  });

  it('an anthropic/ rule does not match the openrouter copy', () => {
    const out = applyModelOverrides(FLEET, rules({ match: 'anthropic/claude-haiku-*', quality_bias: 0.2 }));
    expect(out.find((m) => m.id === HAIKU_SUB.id)?.routing?.quality_bias).toBe(0.2);
    expect(out.find((m) => m.id === HAIKU_OR.id)?.routing).toBeUndefined();
  });

  it('all matching rules apply in order: later wins per field, capabilities merge per key', () => {
    const [haiku] = applyModelOverrides(
      [HAIKU_SUB],
      rules(
        { match: '**', capabilities: { reasoning: 0.1, tool_use: 0.2 }, quality_bias: 0.5, flags: { no_thinking: true } },
        { match: 'anthropic/*', capabilities: { tool_use: 0.9 }, limits: { soft_max_input_tokens: 50_000 } },
        { match: 'anthropic/claude-haiku-5-5', quality_bias: -0.1 },
      ),
    );
    expect(haiku?.capabilities).toEqual({ reasoning: 0.1, code_gen: HAIKU_SUB.capabilities.code_gen, tool_use: 0.9 });
    expect(haiku?.routing).toEqual({
      quality_bias: -0.1,
      soft_max_input_tokens: 50_000,
      flags: { no_thinking: true },
      override_rules: ['**', 'anthropic/*', 'anthropic/claude-haiku-5-5'],
    });
  });

  it('marks capability provenance only when capabilities were overridden', () => {
    const mapped = mapFleetFromRegistry([{ provider: 'anthropic', id: 'claude-haiku-5-5', cost: { input: 1, output: 5, cacheRead: 0, cacheWrite: 0 } }]);
    const source = (r: readonly ModelOverrideRule[]) => applyModelOverrides(mapped, r)[0]?.capability_source;
    expect(source(rules({ match: '**', quality_bias: 0.1 }))).toBe(mapped[0]?.capability_source);
    expect(source(rules({ match: '**', capabilities: { reasoning: 0.4 } }))).toBe('override');
  });

  it('new profile fields survive the models-file schema', () => {
    const [m] = applyModelOverrides(
      [HAIKU_SUB],
      rules({
        match: '**',
        quality_bias: 0.1,
        limits: { soft_max_input_tokens: 9 },
        flags: { no_thinking: true },
        also_eligible: [{ tier: 'frontier-cloud', when: { max_quota_multiplier: 0.25 } }],
      }),
    );
    const parsed = ModelProfileSchema.parse(m);
    expect(parsed.routing).toEqual(m?.routing);
    expect(parsed.pricing.cost_tiers).toEqual(HAIKU_SUB.pricing.cost_tiers);
  });
});

describe('a Haiku override below the flash-class floor', () => {
  const fleet = applyModelOverrides(
    [HAIKU_SUB, SONNET_SUB],
    rules({ match: '**/claude-haiku-*', capabilities: { reasoning: 0.45, code_gen: 0.7, tool_use: 0.85 } }),
  );
  const deepTurn = {
    request_id: 'r',
    session_id: 's',
    prompt_text: 'continue',
    turn_type: 'main_loop' as const,
    estimated_input_tokens: 120_000,
  };

  it('is flash-class only because of the override', () => {
    expect(isFlashClassModel(HAIKU_SUB)).toBe(false);
    expect(isFlashClassModel(fleet[0]!)).toBe(true);
  });

  it('a 120k main_loop turn never sees Haiku while Sonnet is healthy', () => {
    expect(applyMainLoopCapabilityFloor(deepTurn, fleet).fleet.map((m) => m.id)).toEqual([SONNET_SUB.id]);
    const noPeer = [fleet[0]!, { ...SONNET_SUB, healthy: false }];
    expect(applyMainLoopCapabilityFloor(deepTurn, noPeer).fleet).toBe(noPeer);
  });
});
