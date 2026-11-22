/**
 * Pins on a model that goes over its subscription quota, end to end.
 *
 * Every turn runs `routeAndDelegate` on the real router (built as the
 * extension builds it) with the composed request view, a stub registry and a
 * stub delegate. One test per way the router learns "over quota": the
 * snapshot (excluded or locked), a quota error on the delegated call, a pin
 * restored after a restart, a forced pin, and a stale snapshot. Each checks
 * that the pin is not used, the drop is attributed (`quota_excluded` /
 * `quota_locked`) and the user sees one notice per session and model.
 */
import {
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai/compat';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import {
  createDispatchOptions,
  createOperatorAwareSessionPinner,
} from '../../.pi/extensions/smart-router/fleet-bootstrap.js';
import { routeAndDelegate } from '../../.pi/extensions/smart-router/route-and-delegate.js';
import { createQuotaFailureHandling } from '../../.pi/extensions/smart-router/routing-features.js';
import type { StreamDelegationDeps } from '../../.pi/extensions/smart-router/types.js';
import { mapFleetFromRegistry, type PiModelInput } from '../../src/config/pi-model-mapper.js';
import { ExecutionLedger } from '../../src/domain/delegation/execution-ledger.js';
import { HydraMatcher } from '../../src/domain/matching/hydra-matcher.js';
import type { ModelProfile, RoutingDecision } from '../../src/domain/types/index.js';
import { MemoryStore } from '../../src/infrastructure/persistence/memory-store.js';
import {
  CompositeQuotaSnapshotPort,
  InProcessQuotaHints,
  LifecycleHookState,
  UserConfigSchema,
  composeRoutingFeatures,
  createRouterFromFleet,
  type QuotaProviderEntry,
  type QuotaSnapshot,
  type SessionPinner,
} from '../../src/index.js';

// ─── Fleet (as in the scenario tests) ────────────────────────────────────────

const NOW = new Date('2026-11-14T12:00:00.000Z');
const HOUR = 3_600_000;
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();

const model = (provider: string, id: string, input: number, output: number, contextWindow = 1_000_000) =>
  ({
    provider,
    id,
    cost: { input, output, cacheRead: 0, cacheWrite: 0 },
    contextWindow,
    maxTokens: 64_000,
  }) as PiModelInput;

// Openrouter first: fleet order breaks price ties, so the subscription model
// wins only when it is strictly cheaper.
const INPUT: readonly PiModelInput[] = [
  model('openrouter', 'anthropic/claude-haiku-5.5', 0.1, 0.5),
  model('openrouter', 'anthropic/claude-sonnet-5.5', 2, 10),
  model('openrouter', 'anthropic/claude-opus-5.5', 4, 20),
  model('openrouter', 'deepseek/deepseek-v4-flash', 0.014, 0.45),
  model('openrouter', 'openai/gpt-5.5', 2.5, 15, 400_000),
  model('anthropic', 'claude-haiku-5-5', 0.1, 0.5),
  model('anthropic', 'claude-sonnet-5-5', 2, 10),
  model('anthropic', 'claude-opus-5-5', 4, 20),
];
const FLEET: ModelProfile[] = mapFleetFromRegistry([...INPUT]);

const SONNET_SUB = 'claude-sonnet-5-5';
const ANTHROPIC_SUB = new Set(['claude-haiku-5-5', SONNET_SUB, 'claude-opus-5-5']);

const RATE_LIMIT_429 =
  `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your ` +
  `account's rate limit. Please try again later."},"request_id":"req_test"}`;

// ─── Quota state ─────────────────────────────────────────────────────────────

type Win = QuotaProviderEntry['five_hour'];
const win = (u: number, locked = false): Win => ({ u, resets_at: at(2 * HOUR), locked });

function snapshotOf(five_hour: Win, fetchedAgoMs = 0): QuotaSnapshot {
  const fetched = at(-fetchedAgoMs);
  return {
    version: 1,
    written_at: fetched,
    writer: 'test',
    providers: {
      anthropic: {
        subscription: true,
        fetched_at: fetched,
        last_attempt_at: fetched,
        status: 'ok',
        backoff_until: null,
        five_hour,
        seven_day: { u: 0.1, resets_at: at(5 * 24 * HOUR), locked: false },
        families: { opus: null, sonnet: null },
        extra_usage_enabled: false,
      },
    },
  };
}

const LOW = snapshotOf(win(0.46));
const OVER = snapshotOf(win(0.96));
const LOCKED = snapshotOf(win(0.3, true));

// ─── Router, extension deps and turns ────────────────────────────────────────

const OFFLINE = { available: false, hasLoadedModel: false, latencyMs: 0 } as const;
const hydra = new HydraMatcher(
  {
    extractRequirements: async () => ({ reasoning: 0.8, code_gen: 0.7, tool_use: 0.6 }),
    dispose: async () => undefined,
  },
  { artifactCachePath: '.pi-smart-router/models/' },
);

function registryModel(p: PiModelInput): Model<Api> {
  return {
    id: p.id,
    name: p.id,
    provider: p.provider as Model<Api>['provider'],
    api: 'openai-responses',
    baseUrl: 'https://example.com',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: p.contextWindow ?? 200_000,
    maxTokens: p.maxTokens ?? 8192,
  };
}

const MODELS = INPUT.map(registryModel);
const REGISTRY = {
  find: (provider: string, id: string) => MODELS.find((m) => m.provider === provider && m.id === id),
  getAvailable: () => MODELS,
  getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: 'k', headers: undefined, env: undefined }),
} as unknown as ModelRegistry;

function reply(model: Model<Api>, errorMessage?: string): AssistantMessage {
  return {
    role: 'assistant',
    content: errorMessage ? [] : [{ type: 'text', text: 'ok' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1,
      output: errorMessage ? 0 : 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: errorMessage ? 'error' : 'stop',
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

const PLAN = 'Plan the migration of the auth module to OAuth2';
const CONTINUE = 'Continue with the next step';

interface Turn {
  /** The first routing decision of the turn (before any failover). */
  readonly routed: RoutingDecision;
  /** Model ids the turn delegated to, in order. */
  readonly delegated: readonly string[];
}

interface Router {
  readonly pinner: SessionPinner;
  readonly hints: InProcessQuotaHints;
  readonly notify: ReturnType<typeof vi.fn>;
  readonly lifecycle: LifecycleHookState;
  /** The quota snapshot the feed "wrote". */
  snapshot: QuotaSnapshot | null;
  /** Model ids whose delegated call fails with a quota 429. */
  readonly failing: Set<string>;
  turn(sessionId: string, text: string): Promise<Turn>;
}

/**
 * One extension runtime. `config` null = no config file (the upstream path).
 * `store` lets a second runtime share pins with the first (a restart).
 */
function router(
  config: Record<string, unknown> | null,
  snapshot: QuotaSnapshot | null,
  store = new MemoryStore(),
): Router {
  const pinner = createOperatorAwareSessionPinner(store);
  const handle = createRouterFromFleet([...FLEET], {
    ...createDispatchOptions(store, pinner, hydra),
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
  const hints = new InProcessQuotaHints();
  const notify = vi.fn();
  const lifecycle = new LifecycleHookState();
  const failing = new Set<string>();
  const delegated: string[] = [];
  const decisions: RoutingDecision[] = [];

  const state: Router = {
    pinner,
    hints,
    notify,
    lifecycle,
    snapshot,
    failing,
    async turn(sessionId, text) {
      delegated.length = 0;
      decisions.length = 0;
      const transcript = (transcripts.get(sessionId) ?? []).concat({ role: 'user', content: text, timestamp: 0 });
      transcripts.set(sessionId, transcript);
      const outer = createAssistantMessageEventStream();
      await routeAndDelegate({ messages: transcript } as Context, { sessionId }, deps, outer);
      await outer.result();
      return { routed: decisions[0]!, delegated: [...delegated] };
    },
  };
  const transcripts = new Map<string, Context['messages']>();

  const features = composeRoutingFeatures(
    config === null ? null : UserConfigSchema.parse(config),
    { quotaSnapshot: new CompositeQuotaSnapshotPort({ current: () => state.snapshot }, hints) },
  );
  const deps: StreamDelegationDeps = {
    router: handle,
    modelRegistry: REGISTRY,
    fleet: FLEET,
    executionLedger: new ExecutionLedger(),
    lifecycleHookState: lifecycle,
    sessionPinner: pinner,
    notify,
    onRoutingDecision: (d) => decisions.push(d),
    delegateStream: vi.fn((m: Model<Api>) => {
      delegated.push(m.id);
      const stream = createAssistantMessageEventStream();
      const msg = reply(m, failing.has(m.id) ? RATE_LIMIT_429 : undefined);
      void (async () => {
        if (msg.errorMessage) {
          stream.push({ type: 'error', reason: 'error', error: msg });
        } else {
          stream.push({ type: 'start', partial: msg });
          stream.push({ type: 'done', reason: 'stop', message: msg });
        }
        stream.end(msg);
      })();
      return stream;
    }),
    ...(features.requestView ? { requestView: features.requestView } : {}),
  };
  if (features.quotaFailure) {
    deps.quotaFailure = createQuotaFailureHandling({
      policy: features.quotaFailure,
      hints,
      log: () => undefined,
      notify: () => undefined,
    });
  }
  return state;
}

const QUOTA_ON = { version: 1, anthropic_quota: { enabled: true } };

let warn: MockInstance<typeof console.warn>;
/** `[reason_code, model_id]` of every quota pin-break log line so far. */
function quotaPinBreakLogs(): Array<[string, string]> {
  return warn.mock.calls
    .filter((c) => String(c[0]).includes('session pin dropped: model is over its subscription quota'))
    .map((c) => {
      const d = JSON.parse(String(c[1])) as { reason_code: string; model_id: string };
      return [d.reason_code, d.model_id];
    });
}
const NOTICE = `smart-router: pin on ${SONNET_SUB} dropped: over its subscription quota`;

/** A session pinned to Sonnet-sub on low usage, and one turn that uses the pin. */
async function pinnedToSonnetSub(r: Router, sessionId: string): Promise<void> {
  const first = await r.turn(sessionId, PLAN);
  expect(first.routed.selected_model_id).toBe(SONNET_SUB);
  const second = await r.turn(sessionId, CONTINUE);
  expect(second.routed.reason_code).toBe('session_pinned');
  expect(second.routed.selected_model_id).toBe(SONNET_SUB);
  expect(r.pinner.getPin(sessionId)?.pinned_model_id).toBe(SONNET_SUB);
}

/** The turn did not use the over-quota pin, nor any model on the same quota. */
function expectLeftSubscription(t: Turn): void {
  expect(t.routed.reason_code).not.toBe('session_pinned');
  expect(ANTHROPIC_SUB.has(t.routed.selected_model_id)).toBe(false);
  for (const id of t.delegated) expect(ANTHROPIC_SUB.has(id)).toBe(false);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  for (const key of Object.keys(process.env)) if (key.startsWith('SMART_ROUTER_')) delete process.env[key];
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ─── Scenarios ───────────────────────────────────────────────────────────────

describe('S1: the snapshot shows the pinned model over quota', () => {
  it('x = 0.96 → the pin is dropped as quota_excluded, with one notice', async () => {
    const r = router(QUOTA_ON, LOW);
    await pinnedToSonnetSub(r, 's1');
    expect(r.notify).not.toHaveBeenCalled();

    r.snapshot = OVER;
    const t = await r.turn('s1', CONTINUE);
    expectLeftSubscription(t);
    expect(r.pinner.getPin('s1')?.pinned_model_id).not.toBe(SONNET_SUB);
    expect(quotaPinBreakLogs()).toEqual([['quota_excluded', SONNET_SUB]]);
    expect(r.notify.mock.calls).toEqual([[NOTICE, 'warning']]);

    // Later turns ride the new pin: no further drop, no further notice.
    await r.turn('s1', CONTINUE);
    expect(quotaPinBreakLogs()).toHaveLength(1);
    expect(r.notify).toHaveBeenCalledOnce();
  });

  it('locked → the pin is dropped as quota_locked', async () => {
    const r = router(QUOTA_ON, LOW);
    await pinnedToSonnetSub(r, 's1-locked');

    r.snapshot = LOCKED;
    const t = await r.turn('s1-locked', CONTINUE);
    expectLeftSubscription(t);
    expect(quotaPinBreakLogs()).toEqual([['quota_locked', SONNET_SUB]]);
    expect(r.notify).toHaveBeenCalledOnce();
  });
});

describe('S2: the delegated call discovers the quota', () => {
  it('this turn fails over off the provider; the next turn drops the pin as quota_locked', async () => {
    const r = router(QUOTA_ON, LOW);
    await pinnedToSonnetSub(r, 's2');

    r.failing.add(SONNET_SUB);
    const failed = await r.turn('s2', CONTINUE);
    expect(failed.routed.selected_model_id).toBe(SONNET_SUB);
    expect(failed.delegated[0]).toBe(SONNET_SUB);
    for (const id of failed.delegated.slice(1)) expect(ANTHROPIC_SUB.has(id)).toBe(false);
    expect(r.hints.active().has('anthropic')).toBe(true);
    // The snapshot still says 0.46: the pin has not been looked at again yet.
    expect(quotaPinBreakLogs()).toEqual([]);

    const next = await r.turn('s2', CONTINUE);
    expectLeftSubscription(next);
    expect(quotaPinBreakLogs()).toEqual([['quota_locked', SONNET_SUB]]);
    expect(r.notify.mock.calls).toEqual([[NOTICE, 'warning']]);
  });
});

describe('S3: a pin restored after a restart', () => {
  it('is dropped on the first routed turn when its model is now over quota', async () => {
    const store = new MemoryStore();
    const before = router(QUOTA_ON, LOW, store);
    await pinnedToSonnetSub(before, 's3');

    // Restart: a new runtime on the same store, with the quota now exhausted.
    const after = router(QUOTA_ON, OVER, store);
    await after.pinner.restoreSessionPin('s3');
    expect(after.pinner.getPin('s3')?.pinned_model_id).toBe(SONNET_SUB);

    const t = await after.turn('s3', CONTINUE);
    expectLeftSubscription(t);
    expect(quotaPinBreakLogs()).toEqual([['quota_excluded', SONNET_SUB]]);
    expect(after.notify).toHaveBeenCalledOnce();
    expect((await store.getSessionPin('s3'))?.pinned_model_id).not.toBe(SONNET_SUB);
  });
});

describe('S4: a forced pin on an over-quota model', () => {
  it('the forced turn uses it with the force warning; the next unforced turn drops it', async () => {
    const r = router(QUOTA_ON, OVER);

    r.lifecycle.setForceModel('s4', SONNET_SUB);
    const forced = await r.turn('s4', PLAN);
    expect(forced.routed.selected_model_id).toBe(SONNET_SUB);
    expect(forced.delegated).toEqual([SONNET_SUB]);
    expect(r.pinner.getPin('s4')).toMatchObject({ pinned_model_id: SONNET_SUB, pin_reason: 'user_forced' });
    expect(r.notify).toHaveBeenCalledOnce();
    expect(r.notify.mock.calls[0]![0]).toContain('selected explicitly');
    expect(quotaPinBreakLogs()).toEqual([]);

    const next = await r.turn('s4', CONTINUE);
    expectLeftSubscription(next);
    expect(quotaPinBreakLogs()).toEqual([['quota_excluded', SONNET_SUB]]);
    expect(r.notify).toHaveBeenCalledTimes(2);
    expect(r.notify.mock.calls[1]).toEqual([NOTICE, 'warning']);
  });

  it('forcing again works again; the repeat drop is logged but not re-noticed', async () => {
    const r = router(QUOTA_ON, OVER);
    for (let i = 0; i < 2; i++) {
      r.lifecycle.setForceModel('s4-again', SONNET_SUB);
      expect((await r.turn('s4-again', PLAN)).routed.selected_model_id).toBe(SONNET_SUB);
      expectLeftSubscription(await r.turn('s4-again', CONTINUE));
    }
    expect(quotaPinBreakLogs()).toEqual([
      ['quota_excluded', SONNET_SUB],
      ['quota_excluded', SONNET_SUB],
    ]);
    // One force notice and one pin-drop notice for the session and model.
    expect(r.notify).toHaveBeenCalledTimes(2);
  });
});

describe('S5: a stale snapshot', () => {
  const STALE = { version: 1, anthropic_quota: { enabled: true, stale_after_s: 600 } };

  it('a stale locked entry keeps the pin; an active in-process hint drops it', async () => {
    const r = router(STALE, LOW);
    await pinnedToSonnetSub(r, 's5');

    r.snapshot = snapshotOf(win(0.3, true), HOUR);
    const kept = await r.turn('s5', CONTINUE);
    expect(kept.routed.reason_code).toBe('session_pinned');
    expect(kept.routed.selected_model_id).toBe(SONNET_SUB);
    expect(r.notify).not.toHaveBeenCalled();

    r.hints.set('anthropic', new Date(NOW.getTime() + 5 * 60_000));
    const dropped = await r.turn('s5', CONTINUE);
    expectLeftSubscription(dropped);
    expect(quotaPinBreakLogs()).toEqual([['quota_locked', SONNET_SUB]]);
    expect(r.notify).toHaveBeenCalledOnce();
  });
});

describe('quota recovers', () => {
  it('no pin is resurrected; a fresh route may pick the subscription model and pins it as initial', async () => {
    const r = router(QUOTA_ON, LOW);
    await pinnedToSonnetSub(r, 'rec');
    r.snapshot = OVER;
    await r.turn('rec', CONTINUE);
    const replacement = r.pinner.getPin('rec')?.pinned_model_id;
    expect(replacement).toBeDefined();
    expect(replacement).not.toBe(SONNET_SUB);

    r.snapshot = LOW;
    const after = await r.turn('rec', CONTINUE);
    expect(after.routed.reason_code).toBe('session_pinned');
    expect(after.routed.selected_model_id).toBe(replacement);

    const fresh = await r.turn('rec-new', PLAN);
    expect(fresh.routed.selected_model_id).toBe(SONNET_SUB);
    expect(r.pinner.getPin('rec-new')).toMatchObject({ pinned_model_id: SONNET_SUB, pin_reason: 'initial' });
    expect(quotaPinBreakLogs()).toHaveLength(1);
  });
});

describe('control: quota pricing off', () => {
  for (const config of [null, { version: 1 }]) {
    it(`${JSON.stringify(config)}: the pin holds, nothing is logged or noticed`, async () => {
      // With no view the snapshot is never read; openrouter wins the price tie.
      const r = router(config, OVER);
      const pinned = (await r.turn('off', PLAN)).routed.selected_model_id;
      for (let i = 0; i < 2; i++) {
        const t = await r.turn('off', CONTINUE);
        expect(t.routed.reason_code).toBe('session_pinned');
        expect(t.routed.selected_model_id).toBe(pinned);
      }
      expect(quotaPinBreakLogs()).toEqual([]);
      expect(r.notify).not.toHaveBeenCalled();
    });
  }
});
