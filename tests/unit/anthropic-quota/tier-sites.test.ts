/**
 * Every place that compares a model's tier is listed here with the reason it
 * may. A model can serve a tier that is not its own (`also_eligible`), so new
 * code asking "which models serve this tier?" must go through `TierSelector`.
 *
 * A failure means a comparison was added, moved or changed, often by a rebase:
 * use `TierSelector`, or list the line below with why its own tier is right.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');

const TELEMETRY = 'statistics; never picks a model';
const FAILOVER = 'failover looks for another model of the tier that was served';
const LAST_RESORT = 'last-resort default; stays independent of user rules';
const PIN = "about the pinned model's own tier";
const LABEL = 'compares tier labels, not a model';

const SITES: Record<string, Record<string, string>> = {
  'src/domain/routing/selection/eligibility.ts': {
    'return model.tier === tier;': 'the native policy itself',
    'if (model.tier === tier) return true;': 'the rule-based policy itself',
    '(rule) => rule.tier === tier && multiplier <= rule.when.max_quota_multiplier,': 'the rule-based policy itself',
  },
  'src/infrastructure/telemetry/session-stats.ts': {
    "if (tier === 'zero-tier') {": TELEMETRY,
    "if (tier === 'economical-cloud' || tier === 'frontier-cloud') {": TELEMETRY,
    "if (model.tier !== 'frontier-cloud') {": TELEMETRY,
  },
  'src/infrastructure/telemetry/pin-economics-telemetry.ts': {
    'fleet.filter((model) => model.tier === targetTier && model.healthy !== false),': TELEMETRY,
  },
  'src/infrastructure/gateway/gateway-dispatch.ts': {
    'candidate.tier === model.tier &&': FAILOVER,
    'm.tier === decision.tier &&': FAILOVER,
    "m.tier === 'economical-cloud' &&": FAILOVER,
  },
  'src/domain/pipeline/triage-stage.ts': {
    'const model = context.fleet.find((m) => m.tier === targetTier && m.healthy !== false);':
      'keyword route: takes the first model of the tier, no selection',
    "(m) => m.tier === 'economical-cloud' && m.healthy !== false,":
      'keyword route: takes the first model of the tier, no selection',
  },
  'src/domain/pipeline/turn-envelope-stage.ts': {
    "pinnedModel.tier === 'economical-cloud' &&": PIN,
  },
  'src/domain/pipeline/low-intensity-stage.ts': {
    "(model) => model.tier === 'zero-tier' && model.healthy !== false,": 'local models only',
    "(model) => model.tier !== 'zero-tier' && !isFlashClassModel(model),": 'local models only',
  },
  'src/domain/pipeline/local-zero-stage.ts': {
    "(m) => m.tier === 'zero-tier' && m.healthy !== false,": 'local models only',
    "(m) => m.tier === 'economical-cloud' && m.healthy !== false,": LAST_RESORT,
  },
  'src/domain/pipeline/safe-default.ts': {
    "model.tier === 'economical-cloud' &&": LAST_RESORT,
    "model.tier === 'frontier-cloud' &&": LAST_RESORT,
  },
  'src/domain/delegation/adaptive-reasoning.ts': {
    "decision?.tier === 'frontier-cloud' ||": 'the tier that was served, not the model',
  },
  'src/domain/pinning/loop-escalation.ts': {
    "(m) => m.tier === 'frontier-cloud' && m.id !== currentModelId && m.healthy !== false,":
      'escalates to a stronger model, so its own tier counts',
  },
  'src/domain/pinning/heat-affinity.ts': {
    'if (candidate.tier === state.activeTier) {': LABEL,
    'const activeSummary = summaries.find((s) => s.tier === state.activeTier);': LABEL,
  },
  'src/domain/pinning/session-pinner.ts': {
    'if (pinnedModel?.tier === pinnedTier) {': PIN,
    '(model) => model.tier === pinnedTier && model.healthy !== false,': PIN,
    'return pinnedTier !== null && pinnedTier !== targetTier;': LABEL,
    "m.tier === 'economical-cloud' &&": 'upstream sub-route pick, used only without a selector',
  },
  'src/domain/pinning/flip-flop-guard.ts': {
    'if (current.last_observed_tier === observedTier) {': LABEL,
  },
  'src/domain/pinning/sub-route-policy.ts': {
    "m.tier === 'economical-cloud' &&": 'standalone helper that routing does not call',
  },
  'src/domain/routing/degraded-route-sandwich.ts': {
    'if (existing.tier === tier) {': LABEL,
    'return fleet.find((model) => model.tier === tier && model.healthy !== false);': LAST_RESORT,
    "if (tier === 'frontier-cloud') {": LABEL,
  },
  'src/domain/routing/expected-cost.ts': {
    'input.pinnedModel.tier === input.tier;': PIN,
    "if (tier === 'frontier-cloud') {": LABEL,
    'if (!heatBias || heatBias.tier !== tier || !Number.isFinite(heatBias.strength)) {': LABEL,
    "if (model.tier === 'zero-tier' && !localZeroReady) {": 'local models only',
    "const tierLabel = tier === 'frontier-cloud' ? 'Frontier' : 'Economical tier';": LABEL,
    "(best.tier === 'economical-cloud' || best.tier === 'zero-tier') &&": LABEL,
  },
  'src/domain/routing/fleet-filters/soft-limit-filter.ts': {
    'const healthy = fleet.filter((m) => m.tier === tier && m.healthy !== false);':
      'keeps the last model of each native tier',
  },
  'src/composition/routing-features.ts': {
    "model.tier !== 'zero-tier' && modelFitsContext(model, ctx.estimatedInputTokens, margin),":
      'local models only',
  },
  'src/domain/routing/p-success-classifier.ts': {
    "record.tier === 'economical-cloud' || record.tier === 'zero-tier' ? 1 : 0,": 'training data labels',
  },
  'src/domain/routing/context-fit.ts': {
    "return profile?.tier === 'economical-cloud';": 'whether a rejected model was a native economical one',
  },
};

function tsFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir)).flatMap((name) => {
    const path = `${dir}/${name}`;
    if (name === 'node_modules') return [];
    if (statSync(join(ROOT, path)).isDirectory()) return tsFiles(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

const COMPARES_TIER = /tier\b\s*[!=]==|[!=]==\s*[\w.!?]*tier\b/i;
/** Presence checks (`tier !== undefined`) say nothing about which tier it is. */
const PRESENCE_CHECK = /[\w.?]*tier\b\s*[!=]==\s*(?:undefined|null)\b/gi;

it('every tier comparison in src and .pi is classified', () => {
  const found: Record<string, string[]> = {};
  for (const file of [...tsFiles('src'), ...tsFiles('.pi')]) {
    const lines = readFileSync(join(ROOT, file), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => !/^(\/?\*|\/\/)/.test(line))
      .filter((line) => COMPARES_TIER.test(line.replace(PRESENCE_CHECK, '')));
    if (lines.length > 0) found[file] = [...new Set(lines)].sort();
  }
  const classified = Object.fromEntries(
    Object.entries(SITES).map(([file, lines]) => [file, Object.keys(lines).sort()]),
  );
  expect(found).toEqual(classified);
});
