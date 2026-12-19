/**
 * Apply the user's `model_overrides` to a fleet. Pure.
 *
 * `match` is a glob against `"<provider>/<id>"` (see `glob-match.ts`). All
 * matching rules apply in order: a later rule wins per field, and capabilities
 * and flags merge per key.
 *
 * With no rules (or none that match) the input array is returned as is, so the
 * default fleet is untouched.
 */

import type { ModelProfile, ModelRoutingHints } from '../domain/types/index.js';
import type { ModelOverrideRule } from '../domain/types/user-config.js';
import { compileGlob } from './glob-match.js';

/** Drop keys whose value is `undefined`, so an absent field never overwrites. */
function defined<T extends object>(value: T | undefined): Partial<T> {
  if (!value) return {};
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}

function applyRule<T extends ModelProfile>(model: T, rule: ModelOverrideRule): T {
  const capabilities = defined(rule.capabilities);
  const overridesCapabilities = Object.keys(capabilities).length > 0;
  const softMax = rule.limits?.soft_max_input_tokens;
  const flags = { ...model.routing?.flags, ...defined(rule.flags) };

  const routing: ModelRoutingHints = {
    ...model.routing,
    ...(rule.quality_bias !== undefined ? { quality_bias: rule.quality_bias } : {}),
    ...(softMax !== undefined ? { soft_max_input_tokens: softMax } : {}),
    ...(Object.keys(flags).length > 0 ? { flags } : {}),
    ...(rule.also_eligible !== undefined ? { also_eligible: rule.also_eligible } : {}),
    override_rules: [...(model.routing?.override_rules ?? []), rule.match],
  };

  return {
    ...model,
    ...(rule.tier !== undefined ? { tier: rule.tier } : {}),
    ...(overridesCapabilities
      ? {
          capabilities: { ...model.capabilities, ...capabilities },
          // Provenance carried by mapped profiles; plain profiles do not have it.
          ...('capability_source' in model ? { capability_source: 'override' } : {}),
        }
      : {}),
    routing,
  };
}

export function applyModelOverrides<T extends ModelProfile>(
  fleet: readonly T[],
  rules: readonly ModelOverrideRule[],
): readonly T[] {
  if (rules.length === 0) return fleet;
  const compiled = rules.map((rule) => ({ rule, matches: compileGlob(rule.match) }));

  let changed = false;
  const out = fleet.map((model) => {
    const key = `${model.provider}/${model.id}`;
    let result = model;
    for (const { rule, matches } of compiled) {
      if (matches(key)) result = applyRule(result, rule);
    }
    if (result !== model) changed = true;
    return result;
  });
  return changed ? out : fleet;
}
