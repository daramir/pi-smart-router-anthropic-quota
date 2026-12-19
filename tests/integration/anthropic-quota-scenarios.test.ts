/**
 * Quota-aware routing scenarios on the real router.
 *
 * Each turn runs the production path that `routeAndDelegate` takes: the Gemini
 * guard runs on the fleet, the composed `requestView` prices what is left, and
 * `dispatch` gets the view's fleet and price resolver. The router is built the way the extension builds it
 * (`createDispatchOptions` + `createRouterFromFleet`) over a controlled fleet
 * mapped from registry-shaped models by the real mapper.
 *
 * Expected multipliers come from the plan's tables (fill-based steps and the
 * pace examples), not from the implementation.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  createDispatchOptions,
  createOperatorAwareSessionPinner,
} from '../../.pi/extensions/smart-router/fleet-bootstrap.js';
import { buildRoutingRequest } from '../../.pi/extensions/smart-router/routing-context.js';
import { mapFleetFromRegistry, type PiModelInput } from '../../src/config/pi-model-mapper.js';
import { HydraMatcher } from '../../src/domain/matching/hydra-matcher.js';
import type { ModelProfile, RoutingDecision, RoutingRequest } from '../../src/domain/types/index.js';
import { applyCatalogPricesToFleet } from '../../src/infrastructure/pricing/price-broker.js';
import { MemoryStore } from '../../src/infrastructure/persistence/memory-store.js';
import {
  FORCE_HONORED_REASON,
  NO_ALTERNATIVE_REASON,
  UserConfigSchema,
  applyModelOverrides,
  composeRoutingFeatures,
  createRouterFromFleet,
  resolveEffectiveFleet,
  type QuotaProviderEntry,
  type QuotaView,
  type RequestView,
  type SessionPinner,
} from '../../src/index.js';

// ─── Controlled fleet ────────────────────────────────────────────────────────

const NOW = new Date('2026-11-14T12:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const model = (provider: string, id: string, input: number, output: number, contextWindow = 1_000_000) =>
  ({
    provider,
    id,
    cost: { input, output, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 64_000,
  }) as PiModelInput;

const modelWithTiers = (
  provider: string,
  id: string,
  input: number,
  output: number,
  tiers: { inputTokensAbove: number; input: number; output: number }[],
  contextWindow = 1_000_000,
) =>
  ({
    provider,
    id,
    cost: {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      tiers: tiers.map((t) => ({ ...t, cacheRead: 0, cacheWrite: 0 })),
    },
    contextWindow,
    maxTokens: 64_000,
  }) as PiModelInput;

// Prices per 1M (mean of input and output): Haiku 0.3, Sonnet 6, Opus 12,
// DeepSeek flash 0.232, GPT-5.5 8.75. Subscription first, as pi lists it.
const INPUT: readonly PiModelInput[] = [
  model('anthropic', 'claude-haiku-5-5', 0.1, 0.5),
  model('anthropic', 'claude-sonnet-5-5', 2, 10),
  model('anthropic', 'claude-opus-5-5', 4, 20),
  model('openrouter', 'anthropic/claude-haiku-5.5', 0.1, 0.5),
  model('openrouter', 'anthropic/claude-sonnet-5.5', 2, 10),
  model('openrouter', 'anthropic/claude-opus-5.5', 4, 20),
  model('openrouter', 'deepseek/deepseek-v4-flash', 0.014, 0.45),
  model('openrouter', 'openai/gpt-5.5', 2.5, 15, 400_000),
];

const HAIKU_SUB = 'claude-haiku-5-5';
const SONNET_SUB = 'claude-sonnet-5-5';
const OPUS_SUB = 'claude-opus-5-5';
const SONNET_OR = 'anthropic/claude-sonnet-5.5';
const DEEPSEEK = 'deepseek/deepseek-v4-flash';
const GPT = 'openai/gpt-5.5';

const FLEET = mapFleetFromRegistry([...INPUT]);
/**
 * Openrouter before the subscription. Fleet order breaks price ties, so with
 * this order the subscription model wins only when it is strictly cheaper:
 * the scenarios that claim "price decided" use it.
 */
const OR_FIRST: readonly ModelProfile[] = [
  ...FLEET.filter((p) => p.provider !== 'anthropic'),
  ...FLEET.filter((p) => p.provider === 'anthropic'),
];

// ─── Quota state ─────────────────────────────────────────────────────────────

type Win = QuotaProviderEntry['five_hour'];
const win = (u: number, resetsInMs: number, locked = false): Win => ({ u, resets_at: at(resetsInMs), locked });

/** Anthropic subscription entry fetched at NOW; 7d low unless given. */
function anthropic(five_hour: Win, seven_day: Win = win(0.1, 5 * DAY)): QuotaProviderEntry {
  return {
    subscription: true,
    fetched_at: NOW.toISOString(),
    last_attempt_at: NOW.toISOString(),
    status: 'ok',
    backoff_until: null,
    five_hour,
    seven_day,
    families: { opus: null, sonnet: null },
    extra_usage_enabled: false,
  };
}

/** A quota port whose state each test can change between turns. */
function mutableQuota(initial: QuotaProviderEntry | null) {
  let current: QuotaView | null = null;
  const set = (e: QuotaProviderEntry | null) => {
    current = e
      ? {
          snapshot: { version: 1, written_at: NOW.toISOString(), writer: 'test', providers: { anthropic: e } },
          lockHints: new Map(),
        }
      : null;
  };
  set(initial);
  return { port: { current: () => current }, set };
}

const PACE_ON = { five_hour: { enabled: true }, seven_day: { enabled: true } };

// ─── Router and turns ────────────────────────────────────────────────────────

const OFFLINE = { available: false, hasLoadedModel: false, latencyMs: 0 } as const;
const hydra = new HydraMatcher(
  {
    extractRequirements: async () => ({ reasoning: 0.8, code_gen: 0.7, tool_use: 0.6 }),
    dispose: async () => undefined,
  },
  { artifactCachePath: '.pi-smart-router/models/' },
);

type Msg = Record<string, unknown>;
const user = (text: string): Msg => ({ role: 'user', content: text, timestamp: 0 });
let callSeq = 0;
const toolCall = (name: string): Msg => ({
  role: 'assistant',
  content: [{ type: 'toolCall', id: `call-${++callSeq}`, name, arguments: {} }],
  api: 'anthropic-messages',
  provider: 'anthropic',
  model: SONNET_SUB,
  usage: {
    input: 1_000,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 1_020,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'toolUse',
  timestamp: 0,
});
const toolResult = (name: string): Msg => ({
  role: 'toolResult',
  toolCallId: `call-${callSeq}`,
  toolName: name,
  content: [{ type: 'text', text: 'ok' }],
  isError: false,
  timestamp: 0,
});

const PLANNING = [user('Plan the migration of the auth module to OAuth2')];
const TOOL_RESULT = [user('Update the changelog'), toolCall('read'), toolResult('read')];

interface Turn {
  readonly decision: RoutingDecision;
  readonly request: RoutingRequest;
  readonly view: RequestView | null;
}

interface Session {
  turn(messages: readonly Msg[], opts?: { force?: string; estimated_input_tokens?: number }): Promise<Turn>;
  readonly pinner: SessionPinner;
  readonly sessionId: string;
}

let sessionSeq = 0;

/**
 * One router and one session. `config` null = no config file (the upstream
 * path). Pass `fleet` to change the fleet order.
 */
function session(
  config: Record<string, unknown> | null,
  quota: { current(): QuotaView | null } | null = null,
  mappedFleet: readonly ModelProfile[] = FLEET,
): Session {
  const userConfig = config === null ? null : UserConfigSchema.parse(config);
  const features = composeRoutingFeatures(userConfig, quota ? { quotaSnapshot: quota } : {});
  const fleet = applyModelOverrides(mappedFleet, userConfig?.model_overrides ?? []);
  const store = new MemoryStore();
  const pinner = createOperatorAwareSessionPinner(store);
  const router = createRouterFromFleet([...fleet], {
    ...createDispatchOptions(store, pinner, hydra, { routingFeatures: features }),
    systemInfoProvider: async () => ({
      totalMemoryGb: 32,
      arch: 'arm64',
      platform: 'darwin',
      batteryLevel: null,
      isOnAcPower: true,
    }),
    localRuntime: {
      pingServices: async () => ({ lmStudio: OFFLINE, ollama: OFFLINE, anyModelReady: false, combinedLatencyMs: 0 }),
    },
  });
  const sessionId = `scenario-${++sessionSeq}`;
  const transcript: Msg[] = [];
  let seq = 0;

  return {
    pinner,
    sessionId,
    async turn(messages, opts = {}) {
      transcript.push(...messages);
      const built = buildRoutingRequest({ messages: transcript } as never, { sessionId } as never);
      const request: RoutingRequest = {
        ...built,
        request_id: `${sessionId}#${seq++}`,
        ...(opts.force ? { force_model_id: opts.force } : {}),
        ...(opts.estimated_input_tokens !== undefined ? { estimated_input_tokens: opts.estimated_input_tokens } : {}),
      };
      // The routeAndDelegate order: Gemini guard → view of the guarded fleet → dispatch.
      const { effectiveFleet } = resolveEffectiveFleet(fleet, request, transcript as never);
      const view = features.requestView?.(effectiveFleet, request, new Date()) ?? null;
      const decision = await router.dispatch.dispatch(
        request,
        view
          ? { effectiveFleet: view.fleet, priceResolver: view.priceResolver }
          : { effectiveFleet },
      );
      return { decision, request, view };
    },
  };
}

const quote = (t: Turn, id: string) => t.view?.quotes.get(id);
/** Effective price per 1M of a model in the turn's view fleet. */
const viewPrice = (t: Turn, id: string) => t.view?.fleet.find((p) => p.id === id)?.pricing.fallback_cost_per_1m;
/** The quota multiplier the view applied to a model (1 when none). */
function multiplier(t: Turn, id: string): number {
  const adj = quote(t, id)?.adjustments.find((a) => a.reason_code === 'quota_multiplier');
  return adj?.value ?? 1;
}

const QUOTA_ON = { version: 1, anthropic_quota: { enabled: true } };

beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const key of Object.keys(process.env)) if (key.startsWith('SMART_ROUTER_')) delete process.env[key];
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ─── Scenarios ───────────────────────────────────────────────────────────────

describe('fixture sanity', () => {
  it('the mapper tiers and prices the controlled fleet as the scenarios assume', () => {
    const byId = new Map(FLEET.map((p) => [p.id, p]));
    expect(byId.get(HAIKU_SUB)?.tier).toBe('economical-cloud');
    expect(byId.get(DEEPSEEK)?.tier).toBe('economical-cloud');
    for (const id of [SONNET_SUB, OPUS_SUB, SONNET_OR, GPT]) expect(byId.get(id)?.tier).toBe('frontier-cloud');
    expect(byId.get(SONNET_SUB)?.pricing.fallback_cost_per_1m).toBe(6);
    expect(byId.get(SONNET_OR)?.pricing.fallback_cost_per_1m).toBe(6);
    expect(byId.get(GPT)?.pricing.fallback_cost_per_1m).toBeGreaterThan(6);
    expect(byId.get(DEEPSEEK)?.pricing.fallback_cost_per_1m).toBeLessThan(0.3);
  });
});

describe('upstream path (no config, and { "version": 1 })', () => {
  for (const config of [null, { version: 1 }]) {
    it(`${JSON.stringify(config)}: no view; DeepSeek for tool results, Sonnet-sub for planning`, async () => {
      const s = session(config);
      const tool = await s.turn(TOOL_RESULT);
      expect(tool.view).toBeNull();
      expect(tool.decision.selected_model_id).toBe(DEEPSEEK);

      const plan = await session(config).turn(PLANNING);
      expect(plan.decision.selected_model_id).toBe(SONNET_SUB);
    });
  }
});

describe('quota on, cheapest strategy', () => {
  it('tool_result → Haiku-sub (0.3 × 0.1 undercuts DeepSeek 0.232)', async () => {
    const q = mutableQuota(anthropic(win(0.46, 2 * HOUR)));
    const t = await session(QUOTA_ON, q.port, OR_FIRST).turn(TOOL_RESULT);
    expect(t.request.turn_type).toBe('tool_result');
    expect(multiplier(t, HAIKU_SUB)).toBe(0.1);
    expect(viewPrice(t, HAIKU_SUB)).toBeCloseTo(0.03);
    expect(t.decision.selected_model_id).toBe(HAIKU_SUB);
  });

  // Fill-based steps: x < 0.7197 → 0.1; < 0.8203 → 0.25; < 0.9057 → 0.5.
  for (const [u5, m] of [
    [0.46, 0.1],
    [0.78, 0.25],
    [0.88, 0.5],
  ] as const) {
    it(`planning at u5 = ${u5} → Sonnet-sub at m = ${m}`, async () => {
      const q = mutableQuota(anthropic(win(u5, 2 * HOUR)));
      const t = await session(QUOTA_ON, q.port, OR_FIRST).turn(PLANNING);
      expect(t.request.turn_type).toBe('planning');
      expect(multiplier(t, SONNET_SUB)).toBe(m);
      expect(viewPrice(t, SONNET_SUB)).toBeCloseTo(6 * m);
      expect(viewPrice(t, SONNET_OR)).toBe(6);
      expect(t.decision.selected_model_id).toBe(SONNET_SUB);
    });
  }

  it('m = 1 (u5 = 0.93): Sonnet-sub and openrouter Sonnet tie, fleet order decides', async () => {
    const entry = anthropic(win(0.93, 2 * HOUR));

    const first = await session(QUOTA_ON, mutableQuota(entry).port).turn(PLANNING);
    expect(multiplier(first, SONNET_SUB)).toBe(1);
    expect(viewPrice(first, SONNET_SUB)).toBe(6);
    expect(quote(first, SONNET_SUB)?.excluded).toBe(false);
    expect(first.decision.selected_model_id).toBe(SONNET_SUB);

    const second = await session(QUOTA_ON, mutableQuota(entry).port, OR_FIRST).turn(PLANNING);
    expect(second.decision.selected_model_id).toBe(SONNET_OR);
  });

  it('excluded (u5 = 0.97) → the cheapest non-subscription model of each tier', async () => {
    const entry = anthropic(win(0.97, 2 * HOUR));
    const plan = await session(QUOTA_ON, mutableQuota(entry).port).turn(PLANNING);
    expect(quote(plan, SONNET_SUB)?.excluded).toBe(true);
    expect(plan.view?.fleet.find((p) => p.id === SONNET_SUB)?.healthy).toBe(false);
    expect(plan.decision.selected_model_id).toBe(SONNET_OR);

    const tool = await session(QUOTA_ON, mutableQuota(entry).port).turn(TOOL_RESULT);
    expect(tool.decision.selected_model_id).toBe(DEEPSEEK);
  });

  it('locked → excluded even at low usage', async () => {
    const entry = anthropic(win(0.3, 2 * HOUR, true));
    const t = await session(QUOTA_ON, mutableQuota(entry).port).turn(PLANNING);
    expect(quote(t, SONNET_SUB)?.adjustments.some((a) => a.reason_code === 'quota_locked')).toBe(true);
    expect(t.decision.selected_model_id).toBe(SONNET_OR);
  });
});

describe('pins', () => {
  const CONTINUE = [user('Continue with the next step')];

  it('a session pinned to Sonnet-sub leaves it once Sonnet-sub is excluded (u5 → 0.96)', async () => {
    const q = mutableQuota(anthropic(win(0.46, 2 * HOUR)));
    const s = session(QUOTA_ON, q.port, OR_FIRST);
    const first = await s.turn(PLANNING);
    expect(first.decision.selected_model_id).toBe(SONNET_SUB);
    expect(s.pinner.getPin(s.sessionId)?.pinned_model_id).toBe(SONNET_SUB);

    const stays = await s.turn(CONTINUE);
    expect(stays.decision.selected_model_id).toBe(SONNET_SUB);

    q.set(anthropic(win(0.96, 2 * HOUR)));
    const after = await s.turn(CONTINUE);
    expect(after.decision.selected_model_id).not.toBe(SONNET_SUB);
    expect(after.decision.selected_model_id).not.toBe(OPUS_SUB);
    expect(after.decision.selected_model_id).not.toBe(HAIKU_SUB);
    expect(s.pinner.getPin(s.sessionId)?.pinned_model_id).not.toBe(SONNET_SUB);
  });

  it('control: without the quota view the same session keeps the pin', async () => {
    const s = session(null);
    expect((await s.turn(PLANNING)).decision.selected_model_id).toBe(SONNET_SUB);
    expect((await s.turn(CONTINUE)).decision.selected_model_id).toBe(SONNET_SUB);
    expect((await s.turn(CONTINUE)).decision.selected_model_id).toBe(SONNET_SUB);
  });
});

describe('force', () => {
  it('forcing an excluded model is honoured, and the quote says why', async () => {
    const q = mutableQuota(anthropic(win(0.97, 2 * HOUR)));
    const t = await session(QUOTA_ON, q.port).turn(PLANNING, { force: SONNET_SUB });
    expect(t.decision.selected_model_id).toBe(SONNET_SUB);
    const sonnet = quote(t, SONNET_SUB);
    expect(sonnet?.excluded).toBe(false);
    expect(sonnet?.adjustments.some((a) => a.reason_code === FORCE_HONORED_REASON)).toBe(true);
    // Only the forced model is exempt.
    expect(quote(t, OPUS_SUB)?.excluded).toBe(true);
  });
});

describe('no model outside the exhausted quota', () => {
  const SUB_ONLY = FLEET.filter((p) => p.provider === 'anthropic');
  const lifted = (t: Turn) => quote(t, t.decision.selected_model_id)?.adjustments.at(-1)?.reason_code;

  it.each([
    ['nearly out (u5 = 0.97)', win(0.97, 2 * HOUR)],
    ['locked', win(0.4, 2 * HOUR, true)],
  ])('%s: routes as without quota pricing instead of failing the turn', async (_label, five_hour) => {
    const s = session(QUOTA_ON, mutableQuota(anthropic(five_hour)).port, SUB_ONLY);
    const plain = session(null, null, SUB_ONLY);
    for (const messages of [PLANNING, TOOL_RESULT]) {
      const t = await s.turn(messages);
      expect(t.decision.selected_model_id).toBe((await plain.turn(messages)).decision.selected_model_id);
      expect(lifted(t)).toBe(NO_ALTERNATIVE_REASON);
    }
  });

  it('keeps the pin, so the prompt cache survives', async () => {
    const q = mutableQuota(anthropic(win(0.46, 2 * HOUR)));
    const s = session(QUOTA_ON, q.port, SUB_ONLY);
    const first = await s.turn(PLANNING);
    q.set(anthropic(win(0.96, 2 * HOUR)));
    await s.turn([user('Looks good, go on')]);
    expect(s.pinner.getPin(s.sessionId)?.pinned_model_id).toBe(first.decision.selected_model_id);
  });

  it('an alternative whose window is too small for the turn does not count', async () => {
    const fleet = applyCatalogPricesToFleet(
      mapFleetFromRegistry([
        model('anthropic', SONNET_SUB, 2, 10),
        model('openrouter', DEEPSEEK, 0.014, 0.45, 128_000),
      ]),
      null,
    );
    const at97 = mutableQuota(anthropic(win(0.97, 2 * HOUR))).port;
    const small = await session(QUOTA_ON, at97, fleet).turn(PLANNING, { estimated_input_tokens: 50_000 });
    expect(small.decision.selected_model_id).toBe(DEEPSEEK);
    const big = await session(QUOTA_ON, at97, fleet).turn(PLANNING, { estimated_input_tokens: 300_000 });
    expect(big.decision.selected_model_id).toBe(SONNET_SUB);
  });

  it('a family that is only nearly out goes before a locked one', async () => {
    const q = mutableQuota({
      ...anthropic(win(0.4, 2 * HOUR)),
      families: { opus: win(0.96, 5 * DAY), sonnet: win(1, 5 * DAY, true) },
    });
    const fleet = SUB_ONLY.filter((p) => p.tier === 'frontier-cloud');
    const t = await session(QUOTA_ON, q.port, fleet).turn(PLANNING);
    expect(t.decision.selected_model_id).toBe(OPUS_SUB);
    expect(quote(t, SONNET_SUB)?.excluded).toBe(true);
  });
});

describe('pace (both windows on)', () => {
  const PACE = { version: 1, anthropic_quota: { enabled: true, multiplier: { pace: PACE_ON } } };

  it('5h at 49% with 1h51m left: on pace, Sonnet-sub at m = 0.1', async () => {
    const q = mutableQuota(anthropic(win(0.49, HOUR + 51 * MIN)));
    const t = await session(PACE, q.port, OR_FIRST).turn(PLANNING);
    expect(multiplier(t, SONNET_SUB)).toBe(0.1);
    expect(t.decision.selected_model_id).toBe(SONNET_SUB);
  });

  it('5h at 49% with 4h45m left: paced m = 1, the tie goes by fleet order, nothing excluded', async () => {
    const entry = anthropic(win(0.49, 4 * HOUR + 45 * MIN));
    const t = await session(PACE, mutableQuota(entry).port).turn(PLANNING);
    expect(multiplier(t, SONNET_SUB)).toBe(1);
    expect(quote(t, SONNET_SUB)?.excluded).toBe(false);
    expect(t.decision.selected_model_id).toBe(SONNET_SUB);

    const r = await session(PACE, mutableQuota(entry).port, OR_FIRST).turn(PLANNING);
    expect(r.decision.selected_model_id).toBe(SONNET_OR);
  });

  it('7d at 45% on day 2 (5h low): m = 0.5, Sonnet-sub still the cheapest frontier option', async () => {
    const entry = anthropic(win(0.1, 2 * HOUR), win(0.45, 5 * DAY));
    const t = await session(PACE, mutableQuota(entry).port, OR_FIRST).turn(PLANNING);
    expect(multiplier(t, SONNET_SUB)).toBe(0.5);
    expect(viewPrice(t, SONNET_SUB)).toBeCloseTo(3);
    expect(t.decision.selected_model_id).toBe(SONNET_SUB);
  });

  it('pace off, same 7d reading: m = 0.1', async () => {
    const entry = anthropic(win(0.1, 2 * HOUR), win(0.45, 5 * DAY));
    const t = await session(QUOTA_ON, mutableQuota(entry).port).turn(PLANNING);
    expect(multiplier(t, SONNET_SUB)).toBe(0.1);
  });
});

describe('soft limit', () => {
  const SOFT_LIMIT_ON = { version: 1, pricing: { soft_limit: { enabled: true } } };

  /** Fleet where Haiku has a 100k price tier → derived soft limit 90k. */
  const TIERED_FLEET = mapFleetFromRegistry(
    INPUT.map((m) =>
      m.id === HAIKU_SUB || m.id === 'anthropic/claude-haiku-5.5'
        ? modelWithTiers(m.provider, m.id, 0.1, 0.5, [{ inputTokensAbove: 100_000, input: 0.3, output: 1.5 }])
        : m,
    ),
  );

  it('120k main_loop: Haiku is dropped because it exceeds 90k soft limit', async () => {
    const t = await session(SOFT_LIMIT_ON, null, TIERED_FLEET).turn(PLANNING, {
      estimated_input_tokens: 120_000,
    });
    expect(t.decision.selected_model_id).not.toBe(HAIKU_SUB);
    expect(t.decision.selected_model_id).not.toBe('anthropic/claude-haiku-5.5');
    // Sonnet is available and healthy → should win (frontier, no derived limit).
    expect(t.decision.selected_model_id).toBe(SONNET_SUB);
  });

  it('120k with Haiku override (tier change): still dropped, override does not affect limit', async () => {
    const withOverride = {
      ...SOFT_LIMIT_ON,
      model_overrides: [
        {
          match: 'anthropic/claude-haiku-5.5',
          tier: 'frontier-cloud',
        },
      ],
    };
    const t = await session(withOverride, null, TIERED_FLEET).turn(PLANNING, {
      estimated_input_tokens: 120_000,
    });
    // The openrouter Haiku is overridden to frontier, but its cost tier is still
    // 100k → derived soft limit 90k. At 120k it still exceeds.
    expect(t.decision.selected_model_id).not.toBe('anthropic/claude-haiku-5.5');
  });

  it('50k turn: Haiku passes the soft limit and can be selected', async () => {
    const t = await session(SOFT_LIMIT_ON, null, TIERED_FLEET).turn(TOOL_RESULT, {
      estimated_input_tokens: 50_000,
    });
    // tool_result turns select cheapest model; Haiku should be viable at 50k.
    expect(t.view?.fleet.some((m) => m.id === HAIKU_SUB)).toBe(true);
  });

  it('120k with Haiku forced: an explicit choice beats the soft limit', async () => {
    const t = await session(SOFT_LIMIT_ON, null, TIERED_FLEET).turn(PLANNING, {
      force: HAIKU_SUB,
      estimated_input_tokens: 120_000,
    });
    expect(t.decision.selected_model_id).toBe(HAIKU_SUB);
    expect(t.decision.reason_code).not.toContain('rejected');
  });

  it('Haiku kept as last resort when it is the only economical model', async () => {
    const onlyHaiku = TIERED_FLEET.filter((m) => m.tier === 'economical-cloud' && m.id === HAIKU_SUB);
    expect(onlyHaiku).toHaveLength(1);
    const t = await session(SOFT_LIMIT_ON, null, onlyHaiku).turn(PLANNING, {
      estimated_input_tokens: 120_000,
    });
    // Haiku exceeds 90k but is the only healthy economical model → last resort.
    expect(t.decision.selected_model_id).toBe(HAIKU_SUB);
  });
});

describe('quality-cost selection with Sonnet as planner and implementer', () => {
  /** Quota pricing without pace, so m depends on the usage alone. */
  const SELECTION = {
    version: 1,
    anthropic_quota: { enabled: true },
    tier_selection: { mode: 'quality_cost' },
    model_overrides: [
      { match: '**/claude-haiku-*', capabilities: { reasoning: 0.45, code_gen: 0.7, tool_use: 0.85 } },
      { match: '**/claude-opus-*', capabilities: { reasoning: 0.97, code_gen: 0.95, tool_use: 0.95 } },
      {
        match: '**/claude-sonnet-*',
        capabilities: { reasoning: 0.9, code_gen: 0.92, tool_use: 0.93 },
        also_eligible: [{ tier: 'economical-cloud', when: { max_quota_multiplier: 0.25 } }],
      },
    ],
  };
  const at = (u5: number) => mutableQuota(anthropic(win(u5, 2 * HOUR)));

  it.each([
    // 5h usage, m, planner, implementer
    [0.46, 0.1, OPUS_SUB, SONNET_SUB],
    [0.8, 0.25, OPUS_SUB, SONNET_SUB],
    [0.85, 0.5, SONNET_SUB, HAIKU_SUB],
    [0.94, 1, SONNET_SUB, HAIKU_SUB],
  ])('5h at %s (m = %s): plans on %s, implements on %s', async (u5, m, planner, implementer) => {
    for (const fleet of [FLEET, OR_FIRST]) {
      const plan = await session(SELECTION, at(u5).port, fleet).turn(PLANNING);
      expect(multiplier(plan, SONNET_SUB)).toBe(m);
      expect(plan.decision.selected_model_id).toBe(planner);
      expect(plan.decision.tier).toBe('frontier-cloud');

      const tool = await session(SELECTION, at(u5).port, fleet).turn(TOOL_RESULT);
      expect(tool.decision.selected_model_id).toBe(implementer);
      // The tier served, not Sonnet's own: failover and thinking level follow it.
      expect(tool.decision.tier).toBe('economical-cloud');
    }
  });

  it('subscription excluded: plans on the openrouter copy, implements on a pay-per-token model', async () => {
    const plan = await session(SELECTION, at(0.97).port).turn(PLANNING);
    expect(plan.decision.selected_model_id).toBe(SONNET_OR);
    const tool = await session(SELECTION, at(0.97).port).turn(TOOL_RESULT);
    expect([HAIKU_SUB, SONNET_SUB, OPUS_SUB]).not.toContain(tool.decision.selected_model_id);
    expect(tool.decision.tier).toBe('economical-cloud');
  });

  it('a candidate whose context window is too small is skipped in the Turn Envelope', async () => {
    // As discoverFleet does: pricing the fleet also resolves the context limits.
    const withLimits = (models: readonly PiModelInput[]) =>
      applyCatalogPricesToFleet(mapFleetFromRegistry([...models]), null);
    const smallOpus = withLimits(
      INPUT.map((m) => (m.id === OPUS_SUB ? { ...m, contextWindow: 200_000 } : m)),
    );
    const big = { estimated_input_tokens: 190_000 };
    const t = await session(SELECTION, at(0.46).port, smallOpus).turn(PLANNING, big);
    expect(t.decision.stage).toBe('turn_envelope');
    expect(t.decision.selected_model_id).toBe(SONNET_SUB);
    // Same turn on the full-size window: Opus.
    const full = await session(SELECTION, at(0.46).port, withLimits(INPUT)).turn(PLANNING, big);
    expect(full.decision.selected_model_id).toBe(OPUS_SUB);
  });

  it('without the also_eligible rule Sonnet never implements', async () => {
    const native = {
      ...SELECTION,
      model_overrides: SELECTION.model_overrides.map(({ match, capabilities }) => ({ match, capabilities })),
    };
    const t = await session(native, at(0.46).port).turn(TOOL_RESULT);
    expect(t.decision.selected_model_id).not.toBe(SONNET_SUB);
  });
});
