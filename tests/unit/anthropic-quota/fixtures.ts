import type { ModelProfile, PriceCatalog, Tier } from '../../../src/domain/types/index.js';
import type { CostTier } from '../../../src/domain/pricing/pipeline/index.js';
import type {
  QuotaProviderEntry,
  QuotaSnapshot,
  QuotaSnapshotPort,
  QuotaView,
  QuotaWindow,
} from '../../../src/domain/types/quota-snapshot.js';

export const NOW = new Date('2026-11-14T12:00:00Z');
export const IN_1H = '2026-11-14T13:00:00Z';
export const IN_2D = '2026-11-16T12:00:00Z';
export const AGO_1H = '2026-11-14T11:00:00Z';

export function profile(
  provider: string,
  id: string,
  tier: Tier,
  cost: number,
  extra: { cost_tiers?: CostTier[]; healthy?: boolean } = {},
): ModelProfile {
  return {
    id,
    provider,
    tier,
    capabilities: { reasoning: 0.8, code_gen: 0.8, tool_use: 0.8 },
    pricing: {
      fallback_cost_per_1m: cost,
      ...(extra.cost_tiers ? { cost_tiers: extra.cost_tiers } : {}),
    } as ModelProfile['pricing'],
    ...(extra.healthy !== undefined ? { healthy: extra.healthy } : {}),
  };
}

/** Controlled fleet: the same models via subscription and openrouter. Prices are API-equivalent averages. */
export const HAIKU_SUB = profile('anthropic', 'claude-haiku-5-5', 'economical-cloud', 0.3, {
  cost_tiers: [{ input_tokens_above: 100_000, avg_per_1m: 1.5 }],
});
export const SONNET_SUB = profile('anthropic', 'claude-sonnet-5', 'frontier-cloud', 6);
export const OPUS_SUB = profile('anthropic', 'claude-opus-5-5', 'frontier-cloud', 12);
export const HAIKU_OR = profile('openrouter', 'anthropic/claude-haiku-5.5', 'economical-cloud', 0.3, {
  cost_tiers: [{ input_tokens_above: 100_000, avg_per_1m: 1.5 }],
});
export const SONNET_OR = profile('openrouter', 'anthropic/claude-sonnet-5', 'frontier-cloud', 6);
export const OPUS_OR = profile('openrouter', 'anthropic/claude-opus-5.5', 'frontier-cloud', 12);
export const SONNET45_OR = profile('openrouter', 'anthropic/claude-sonnet-4.5', 'frontier-cloud', 6, {
  cost_tiers: [{ input_tokens_above: 200_000, avg_per_1m: 14.25 }],
});
export const DEEPSEEK = profile('deepseek', 'deepseek-chat', 'economical-cloud', 0.5);

export const FLEET: readonly ModelProfile[] = [
  HAIKU_SUB, SONNET_SUB, OPUS_SUB, HAIKU_OR, SONNET_OR, OPUS_OR, DEEPSEEK,
];

export function win(u: number, resets_at: string | null = IN_1H, locked = false): QuotaWindow {
  return { u, resets_at, locked };
}

export function entry(patch: Partial<QuotaProviderEntry> = {}): QuotaProviderEntry {
  return {
    subscription: true,
    fetched_at: AGO_1H,
    last_attempt_at: AGO_1H,
    status: 'ok',
    backoff_until: null,
    five_hour: win(0.46),
    seven_day: win(0.1, IN_2D),
    families: { opus: null, sonnet: null },
    extra_usage_enabled: false,
    ...patch,
  };
}

export function snapshot(providers: Record<string, QuotaProviderEntry>): QuotaSnapshot {
  return { version: 1, written_at: AGO_1H, writer: 'test', providers };
}

export function quotaPort(
  snap: QuotaSnapshot | null,
  lockHints: Record<string, Date> = {},
): QuotaSnapshotPort {
  const view: QuotaView = { snapshot: snap, lockHints: new Map(Object.entries(lockHints)) };
  return { current: () => view };
}

export const EMPTY_CATALOG: PriceCatalog = {
  registry_snapshot: {},
  user_overrides: {},
  last_updated: AGO_1H,
  source: 'yaml_fallback',
};

/** Deterministic PRNG for property tests (mulberry32). */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
