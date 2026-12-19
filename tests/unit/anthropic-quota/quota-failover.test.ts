/**
 * A delegated call refused by a subscription quota fails over off the whole
 * provider in the same turn, sets the in-process lock hint before failover
 * (so the next turn's view excludes the provider and drops a pin on it), and
 * tells the feed. With quota pricing off, failover is exactly upstream's.
 *
 * Fleets are chosen so every failover has one candidate (`weightedSelect` is
 * random between several).
 */
import {
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai/compat';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { routeAndDelegate } from '../../../.pi/extensions/smart-router/route-and-delegate.js';
import { createQuotaFailureHandling } from '../../../.pi/extensions/smart-router/routing-features.js';
import type { StreamDelegationDeps } from '../../../.pi/extensions/smart-router/types.js';
import { ExecutionLedger } from '../../../src/domain/delegation/execution-ledger.js';
import { SessionPinner } from '../../../src/domain/pinning/session-pinner.js';
import type { ModelProfile, RoutingDecision } from '../../../src/domain/types/index.js';
import {
  CompositeQuotaSnapshotPort,
  InProcessQuotaHints,
  LifecycleHookState,
  QUOTA_EVENTS,
  UserConfigSchema,
  composeRoutingFeatures,
  createRouterFromFleet,
  type RouterHandle,
} from '../../../src/index.js';

import { DEEPSEEK, HAIKU_SUB, NOW, OPUS_SUB, SONNET_SUB, entry, snapshot, win } from './fixtures.js';

// Upstream failover from Sonnet-sub would pick Opus-sub (the only other
// frontier model); leaving the provider leaves DeepSeek.
const FLEET: ModelProfile[] = [HAIKU_SUB, SONNET_SUB, OPUS_SUB, DEEPSEEK];
const SESSION = 'sess-quota';

const RATE_LIMIT_429 =
  `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your ` +
  `account's rate limit. Please try again later."},"request_id":"req_test"}`;
const EXTRA_USAGE_400 =
  `400 {"type":"error","error":{"type":"invalid_request_error","message":"You're out of extra usage. ` +
  `Add more at claude.ai/settings/usage and keep going."},"request_id":"req_test"}`;

function registryModel(p: ModelProfile): Model<Api> {
  return {
    id: p.id,
    name: p.id,
    provider: p.provider as Model<Api>['provider'],
    api: 'openai-responses',
    baseUrl: 'https://example.com',
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 200_000,
    maxTokens: 8192,
  };
}

/** Credential lookup throws `throwing[model.id]`, as pi's login refresh does. */
function registry(throwing: Record<string, Error> = {}): ModelRegistry {
  const models = FLEET.map(registryModel);
  return {
    find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    getAvailable: () => models,
    getApiKeyAndHeaders: async (model: Model<Api>) => {
      const error = throwing[model.id];
      if (error) throw error;
      return { ok: true as const, apiKey: 'k', headers: undefined, env: undefined };
    },
  } as unknown as ModelRegistry;
}

function message(model: Model<Api>, errorMessage?: string): AssistantMessage {
  return {
    role: 'assistant',
    content: errorMessage ? [] : [{ type: 'text', text: 'ok' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1, output: errorMessage ? 0 : 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: errorMessage ? 'error' : 'stop',
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: Date.now(),
  };
}

/** Each model id in `failing` fails with that error; the rest answer. */
function delegateWith(failing: Record<string, string>) {
  return vi.fn((model: Model<Api>) => {
    const stream = createAssistantMessageEventStream();
    const error = failing[model.id];
    const msg = message(model, error);
    void (async () => {
      if (error) {
        stream.push({ type: 'error', reason: 'error', error: msg });
      } else {
        stream.push({ type: 'start', partial: msg });
        stream.push({ type: 'done', reason: 'stop', message: msg });
      }
      stream.end(msg);
    })();
    return stream;
  });
}

function decision(id: string): RoutingDecision {
  return {
    request_id: 'req-1',
    selected_model_id: id,
    tier: 'frontier-cloud',
    stage: 'turn_envelope',
    reason_code: 'test',
    routing_latency_ms: 1,
    pin_reason: null,
  };
}

interface Harness {
  deps: StreamDelegationDeps;
  router: RouterHandle;
  delegate: ReturnType<typeof delegateWith>;
  hints: InProcessQuotaHints;
  emitted: Array<{ channel: string; data: unknown }>;
  notify: ReturnType<typeof vi.fn>;
  log: ReturnType<typeof vi.fn>;
  calls: string[];
  features: ReturnType<typeof composeRoutingFeatures>;
  run: () => Promise<AssistantMessage>;
}

function setup(opts: {
  failing: Record<string, string>;
  throwing?: Record<string, Error>;
  quota: boolean;
  snapshotEntries?: Parameters<typeof snapshot>[0];
  pinner?: SessionPinner;
}): Harness {
  const router = createRouterFromFleet(FLEET, { sessionPinner: opts.pinner ?? new SessionPinner() });
  vi.spyOn(router.dispatch, 'dispatch').mockImplementation(async () => decision(SONNET_SUB.id));
  const delegate = delegateWith(opts.failing);
  const notify = vi.fn();
  const log = vi.fn();
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const calls: string[] = [];

  const deps: StreamDelegationDeps = {
    router,
    modelRegistry: registry(opts.throwing),
    fleet: FLEET,
    executionLedger: new ExecutionLedger(),
    lifecycleHookState: new LifecycleHookState(),
    delegateStream: delegate,
    notify,
  };

  const hints = new InProcessQuotaHints();
  const snap = snapshot(opts.snapshotEntries ?? { anthropic: entry({ five_hour: win(0.46) }) });
  const port = new CompositeQuotaSnapshotPort({ current: () => snap }, hints);
  const features = composeRoutingFeatures(
    UserConfigSchema.parse({ version: 1, anthropic_quota: { enabled: true } }),
    { quotaSnapshot: port },
  );
  if (opts.quota) {
    deps.requestView = features.requestView;
    const handling = createQuotaFailureHandling({
      policy: features.quotaFailure!,
      hints,
      events: { emit: (channel, data) => emitted.push({ channel, data }) },
      log,
      notify: (m) => notify(m, 'warning'),
    });
    deps.quotaFailure = {
      classify: handling.classify,
      classifyThrown: handling.classifyThrown,
      authExpired: (p) => {
        calls.push('authExpired');
        handling.authExpired(p);
      },
      lock: (p, u) => {
        calls.push('lock');
        handling.lock(p, u);
      },
      announce: (p, u) => {
        calls.push('announce');
        handling.announce(p, u);
      },
      unshaped: (p) => {
        calls.push('unshaped');
        handling.unshaped(p);
      },
    };
  }
  const select = router.dispatch.selectFailover.bind(router.dispatch);
  vi.spyOn(router.dispatch, 'selectFailover').mockImplementation((...args) => {
    calls.push('selectFailover');
    return select(...args);
  });

  const context: Context = { messages: [{ role: 'user', content: 'plan the refactor', timestamp: 1 }] };
  const run = async () => {
    const outer = createAssistantMessageEventStream();
    await routeAndDelegate(context, { sessionId: SESSION }, deps, outer);
    return outer.result();
  };
  return { deps, router, delegate, hints, emitted, notify, log, calls, features, run };
}

const delegatedIds = (h: Harness) => h.delegate.mock.calls.map((c) => (c[0] as Model<Api>).id);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('routeAndDelegate: subscription quota errors', () => {
  it('a quota 429 fails over off the provider, never to another subscription model', async () => {
    const h = setup({ quota: true, failing: { [SONNET_SUB.id]: RATE_LIMIT_429 } });
    const result = await h.run();
    expect(delegatedIds(h)).toEqual([SONNET_SUB.id, DEEPSEEK.id]);
    expect(result.stopReason).toBe('stop');
  });

  it('sets the hint before failover and tells the feed after', async () => {
    const h = setup({ quota: true, failing: { [SONNET_SUB.id]: RATE_LIMIT_429 } });
    await h.run();
    expect(h.calls).toEqual(['lock', 'selectFailover', 'announce']);
    const until = new Date(NOW.getTime() + 300_000);
    expect(h.hints.active()).toEqual(new Map([['anthropic', until]]));
    expect(h.emitted).toEqual([
      { channel: QUOTA_EVENTS.lockHint, data: { provider: 'anthropic', until: until.toISOString() } },
    ]);
  });

  it("the next turn's view locks the provider and drops a pin on it", async () => {
    const pinner = new SessionPinner();
    pinner.recordPin(SESSION, SONNET_SUB.id, 'initial');
    const h = setup({ quota: true, failing: { [SONNET_SUB.id]: RATE_LIMIT_429 }, pinner });
    await h.run();

    const next = h.features.requestView!(FLEET, { request_id: 'r2', session_id: SESSION, prompt_text: 'next' }, NOW);
    for (const p of [HAIKU_SUB, SONNET_SUB, OPUS_SUB]) {
      expect(next.fleet.find((m) => m.id === p.id)?.healthy).toBe(false);
      expect(next.quotes.get(p.id)?.adjustments.at(-1)?.reason_code).toBe('quota_locked');
    }
    const lookup = pinner.lookupPin({ request_id: 'r2', session_id: SESSION, prompt_text: 'next' }, next.fleet);
    expect(lookup.action).toBe('no_pin');
    expect(pinner.getPin(SESSION)).toBeNull();
  });

  it('the extra-usage 400 fails over off the provider with no hint and one warning', async () => {
    const h = setup({ quota: true, failing: { [SONNET_SUB.id]: EXTRA_USAGE_400 } });
    const result = await h.run();
    expect(delegatedIds(h)).toEqual([SONNET_SUB.id, DEEPSEEK.id]);
    expect(result.stopReason).toBe('stop');
    expect(h.hints.active().size).toBe(0);
    expect(h.emitted).toEqual([]);
    expect(h.calls).toEqual(['unshaped', 'selectFailover']);

    await h.run();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(h.notify.mock.calls[0]![0]).toContain('anthropic');
    expect(h.log).toHaveBeenCalledOnce();
  });

  it('a quota error never counts as a request-caused failure', async () => {
    const h = setup({
      quota: true,
      failing: { [SONNET_SUB.id]: EXTRA_USAGE_400, [DEEPSEEK.id]: EXTRA_USAGE_400 },
    });
    const requestCaused = vi.spyOn(h.router.dispatch, 'recordRequestCausedFailure');
    await h.run();
    expect(requestCaused).not.toHaveBeenCalled();
  });

  it('ends the turn with the error when every other provider is gone', async () => {
    const h = setup({
      quota: true,
      failing: { [SONNET_SUB.id]: RATE_LIMIT_429 },
      snapshotEntries: { anthropic: entry(), deepseek: entry() },
    });
    // DeepSeek is a (locked) subscription provider here, so nothing is left.
    h.hints.set('deepseek', new Date(NOW.getTime() + 60_000));
    const result = await h.run();
    expect(delegatedIds(h)).toEqual([SONNET_SUB.id]);
    expect(result.stopReason).toBe('error');
  });

  it('a 429 from a provider the snapshot marks non-subscription is left to upstream', async () => {
    const h = setup({
      quota: true,
      failing: { [SONNET_SUB.id]: RATE_LIMIT_429 },
      snapshotEntries: { anthropic: entry({ subscription: false }) },
    });
    await h.run();
    expect(delegatedIds(h)).toEqual([SONNET_SUB.id, OPUS_SUB.id]);
    expect(h.hints.active().size).toBe(0);
    expect(h.calls).toEqual(['selectFailover']);
  });
});

// pi's refresh failure as thrown on a routed turn (pi-errors.log, F35).
const REFRESH_EXPIRED = new Error(
  'Anthropic token refresh request failed. url=https://platform.claude.com/v1/oauth/token; ' +
    'details=Error: HTTP request failed. status=400; url=https://platform.claude.com/v1/oauth/token; ' +
    'body={"error": "invalid_grant", "error_description": "Refresh token expired"}',
);

/** Model ids whose credentials were looked up, in order. */
function credentialAttempts(h: Harness): string[] {
  const spy = vi.mocked(h.deps.modelRegistry.getApiKeyAndHeaders);
  return spy.mock.calls.map((c) => (c[0] as Model<Api>).id);
}

function spyCredentials(h: Harness): void {
  vi.spyOn(h.deps.modelRegistry, 'getApiKeyAndHeaders');
}

describe('routeAndDelegate: expired login on a delegated call', () => {
  it('fails over off the whole provider, with one notice across two turns', async () => {
    const h = setup({ quota: true, failing: {}, throwing: { [SONNET_SUB.id]: REFRESH_EXPIRED } });
    spyCredentials(h);
    const result = await h.run();
    expect(credentialAttempts(h)).toEqual([SONNET_SUB.id, DEEPSEEK.id]);
    expect(delegatedIds(h)).toEqual([DEEPSEEK.id]);
    expect(result.stopReason).toBe('stop');

    await h.run();
    expect(h.notify).toHaveBeenCalledOnce();
    expect(h.notify.mock.calls[0]).toEqual(['smart-router: anthropic login expired; run /login anthropic', 'warning']);
    expect(h.log).toHaveBeenCalledOnce();
    expect(h.log.mock.calls[0]![0]).toContain('/login anthropic');
  });

  it('is not a quota state: no hint, no feed event, breaker accounting unchanged', async () => {
    const h = setup({ quota: true, failing: {}, throwing: { [SONNET_SUB.id]: REFRESH_EXPIRED } });
    const recordOutcome = vi.spyOn(h.router.dispatch, 'recordOutcome');
    await h.run();
    expect(h.calls).toEqual(['authExpired', 'selectFailover']);
    expect(h.hints.active().size).toBe(0);
    expect(h.emitted).toEqual([]);
    expect(recordOutcome).toHaveBeenCalledWith(SONNET_SUB.id, { code: 'STREAM_DELEGATION_ERROR' });
  });

  it('a refresh that failed on the network skips the provider without asking for a login', async () => {
    const offline = new Error('Anthropic token refresh request failed. url=x; details=TypeError: fetch failed');
    const h = setup({ quota: true, failing: {}, throwing: { [SONNET_SUB.id]: offline } });
    spyCredentials(h);
    await h.run();
    expect(credentialAttempts(h)).toEqual([SONNET_SUB.id, DEEPSEEK.id]);
    expect(h.calls).toEqual(['selectFailover']);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('a thrown non-auth error keeps upstream behaviour (only the failed model excluded)', async () => {
    const h = setup({ quota: true, failing: {}, throwing: { [SONNET_SUB.id]: new Error('socket hang up') } });
    spyCredentials(h);
    await h.run();
    expect(credentialAttempts(h)).toEqual([SONNET_SUB.id, OPUS_SUB.id]);
    expect(h.calls).toEqual(['selectFailover']);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('with no other provider left, the turn ends on the fail-open terminal, with the notice', async () => {
    const h = setup({
      quota: true,
      failing: {},
      throwing: { [SONNET_SUB.id]: REFRESH_EXPIRED, [DEEPSEEK.id]: new Error('socket hang up') },
    });
    spyCredentials(h);
    // DeepSeek, the only model off the provider, then fails for another reason.
    const result = await h.run();
    expect(credentialAttempts(h)).toEqual([SONNET_SUB.id, DEEPSEEK.id]);
    expect(result.stopReason).toBe('error');
    expect(result.errorMessage).toContain('failover_exhausted');
    expect(h.notify).toHaveBeenCalledOnce();
    expect(h.notify.mock.calls[0]![0]).toContain('/login anthropic');
  });
});

describe('routeAndDelegate: quota pricing off', () => {
  it('a 429 fails over exactly as upstream: same tier, same provider, no hint', async () => {
    const h = setup({ quota: false, failing: { [SONNET_SUB.id]: RATE_LIMIT_429 } });
    await h.run();
    expect(delegatedIds(h)).toEqual([SONNET_SUB.id, OPUS_SUB.id]);
    expect(h.hints.active().size).toBe(0);
    expect(h.emitted).toEqual([]);
  });

  it('an expired login fails over exactly as upstream: same provider, no notice', async () => {
    const h = setup({ quota: false, failing: {}, throwing: { [SONNET_SUB.id]: REFRESH_EXPIRED } });
    spyCredentials(h);
    await h.run();
    expect(credentialAttempts(h)).toEqual([SONNET_SUB.id, OPUS_SUB.id]);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('the extra-usage 400 ends the turn, as upstream', async () => {
    const h = setup({ quota: false, failing: { [SONNET_SUB.id]: EXTRA_USAGE_400 } });
    const result = await h.run();
    expect(delegatedIds(h)).toEqual([SONNET_SUB.id]);
    expect(result.stopReason).toBe('error');
    expect(h.notify).not.toHaveBeenCalled();
  });
});
