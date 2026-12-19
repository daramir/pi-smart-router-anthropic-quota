/**
 * `routeAndDelegate` consumes the priced request view: the fleet the Gemini
 * guard leaves is priced, the projected fleet goes into dispatch and failover,
 * and the view's price resolver goes into dispatch. Without a view the call is exactly the
 * upstream one.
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
import type { StreamDelegationDeps } from '../../../.pi/extensions/smart-router/types.js';
import { ExecutionLedger } from '../../../src/domain/delegation/execution-ledger.js';
import { SessionPinner } from '../../../src/domain/pinning/session-pinner.js';
import type { ModelProfile, RoutingDecision } from '../../../src/domain/types/index.js';
import type { GatewayDispatchRequestOptions } from '../../../src/infrastructure/gateway/gateway-dispatch.js';
import {
  LifecycleHookState,
  UserConfigSchema,
  composeRoutingFeatures,
  createRouterFromFleet,
  type RequestViewFn,
  type RouterHandle,
} from '../../../src/index.js';

import { DEEPSEEK, HAIKU_SUB, NOW, SONNET_OR, SONNET_SUB, entry, quotaPort, snapshot, win } from './fixtures.js';

const FLEET: ModelProfile[] = [HAIKU_SUB, SONNET_SUB, SONNET_OR, DEEPSEEK];
const SESSION = 'sess-view';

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

function registry(): ModelRegistry {
  const models = FLEET.map(registryModel);
  return {
    find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    getAvailable: () => models,
    getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: 'k', headers: undefined, env: undefined }),
  } as unknown as ModelRegistry;
}

function okStream(model: Model<Api>) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: Date.now(),
  };
  void (async () => {
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end(message);
  })();
  return stream;
}

function decision(id: string, tier: RoutingDecision['tier'] = 'frontier-cloud'): RoutingDecision {
  return {
    request_id: 'req-1',
    selected_model_id: id,
    tier,
    stage: 'turn_envelope',
    reason_code: 'test',
    routing_latency_ms: 1,
    pin_reason: null,
  };
}

/** Quota pricing on, Anthropic subscription at the given 5h utilization. */
function quotaView(u5: number): RequestViewFn {
  const config = UserConfigSchema.parse({ version: 1, anthropic_quota: { enabled: true } });
  const features = composeRoutingFeatures(config, {
    quotaSnapshot: quotaPort(snapshot({ anthropic: entry({ five_hour: win(u5) }) })),
  });
  return features.requestView!;
}

interface Harness {
  deps: StreamDelegationDeps;
  router: RouterHandle;
  dispatch: ReturnType<typeof vi.fn>;
  delegate: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
  lifecycle: LifecycleHookState;
  run: () => Promise<void>;
}

function setup(
  opts: {
    requestView?: RequestViewFn | null | undefined;
    selected?: RoutingDecision;
    fleet?: ModelProfile[];
    messages?: Context['messages'];
  } = {},
): Harness {
  const router = createRouterFromFleet(FLEET, { sessionPinner: new SessionPinner() });
  const dispatch = vi.fn(async () => opts.selected ?? decision(SONNET_SUB.id));
  vi.spyOn(router.dispatch, 'dispatch').mockImplementation(dispatch);
  const delegate = vi.fn((model: Model<Api>) => okStream(model));
  const notify = vi.fn();
  const lifecycle = new LifecycleHookState();
  const deps: StreamDelegationDeps = {
    router,
    modelRegistry: registry(),
    fleet: opts.fleet ?? FLEET,
    executionLedger: new ExecutionLedger(),
    lifecycleHookState: lifecycle,
    delegateStream: delegate,
    notify,
    ...(opts.requestView !== undefined ? { requestView: opts.requestView } : {}),
  };
  const context: Context = {
    messages: opts.messages ?? [{ role: 'user', content: 'plan the refactor', timestamp: 1 }],
  };
  const run = async () => {
    const outer = createAssistantMessageEventStream();
    await routeAndDelegate(context, { sessionId: SESSION }, deps, outer);
    await outer.result();
  };
  return { deps, router, dispatch, delegate, notify, lifecycle, run };
}

const dispatchOpts = (h: Harness): GatewayDispatchRequestOptions => h.dispatch.mock.calls[0]![1];
const price = (fleet: readonly ModelProfile[] | undefined, id: string) =>
  fleet?.find((p) => p.id === id)?.pricing.fallback_cost_per_1m;

beforeEach(() => {
  // Only Date: the snapshot's reset times are relative to NOW.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('routeAndDelegate with a priced request view', () => {
  it('no view: dispatch gets exactly the upstream options', async () => {
    for (const requestView of [undefined, null]) {
      const h = setup({ requestView });
      await h.run();
      expect(h.dispatch.mock.calls[0]![1]).toEqual({ effectiveFleet: FLEET });
      expect(dispatchOpts(h).effectiveFleet).toBe(FLEET);
    }
  });

  it('view: dispatch gets the projected fleet and the matching resolver', async () => {
    const h = setup({ requestView: quotaView(0.46) });
    await h.run();
    const opts = dispatchOpts(h);
    // x = 0.46 → m = 0.1 on the subscription; openrouter keeps its price.
    expect(price(opts.effectiveFleet, SONNET_SUB.id)).toBeCloseTo(0.6);
    expect(price(opts.effectiveFleet, SONNET_OR.id)).toBe(6);
    // Channel B agrees with channel A (P-3), for every profile dispatched.
    for (const p of opts.effectiveFleet!) {
      expect(opts.priceResolver!.rate(p).cost_per_1m_tokens).toBe(p.pricing.fallback_cost_per_1m);
    }
    // The upstream fleet is untouched.
    expect(SONNET_SUB.pricing.fallback_cost_per_1m).toBe(6);
  });

  it('view: an excluded subscription model is unhealthy in the dispatched fleet', async () => {
    const h = setup({ requestView: quotaView(0.97) });
    await h.run();
    const fleet = dispatchOpts(h).effectiveFleet!;
    expect(fleet.find((p) => p.id === SONNET_SUB.id)?.healthy).toBe(false);
    expect(fleet.find((p) => p.id === SONNET_OR.id)?.healthy).not.toBe(false);
    expect(h.notify).not.toHaveBeenCalled();
  });

  it('a failing view falls back to the upstream path and still routes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = setup({
      requestView: () => {
        throw new TypeError('boom');
      },
    });
    await h.run();
    expect(h.dispatch.mock.calls[0]![1]).toEqual({ effectiveFleet: FLEET });
    expect(h.delegate).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('priced fleet view failed'), 'TypeError');
  });

  it('failover selects from the view fleet', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = setup({ requestView: quotaView(0.46) });
    const selectFailover = vi.spyOn(h.router.dispatch, 'selectFailover');
    h.delegate.mockImplementationOnce(() => {
      throw new Error('socket hang up');
    });
    await h.run();
    expect(selectFailover).toHaveBeenCalled();
    const failoverFleet = selectFailover.mock.calls[0]![2];
    expect(failoverFleet).toBe(dispatchOpts(h).effectiveFleet);
    expect(price(failoverFleet, SONNET_SUB.id)).toBeCloseTo(0.6);
  });

  it('a forced excluded model is used, with one notice per session and model', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = setup({ requestView: quotaView(0.97) });

    h.lifecycle.setForceModel(SESSION, SONNET_SUB.id);
    await h.run();
    const fleet = dispatchOpts(h).effectiveFleet!;
    expect(fleet.find((p) => p.id === SONNET_SUB.id)?.healthy).not.toBe(false);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]![0]).toContain(SONNET_SUB.id);
    expect(h.notify.mock.calls[0]![1]).toBe('warning');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('forced model is over its subscription quota'),
      expect.stringContaining('quota_excluded_force_honored'),
    );

    h.lifecycle.setForceModel(SESSION, SONNET_SUB.id);
    await h.run();
    expect(h.notify).toHaveBeenCalledTimes(1);
  });

  it('only exhausted models left: they stay usable, with one notice per session and model', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const h = setup({ requestView: quotaView(0.97), fleet: [HAIKU_SUB, SONNET_SUB] });
    await h.run();
    await h.run();
    expect(dispatchOpts(h).effectiveFleet!.every((p) => p.healthy !== false)).toBe(true);
    expect(h.notify).toHaveBeenCalledTimes(1);
    expect(h.notify.mock.calls[0]![0]).toContain(`${SONNET_SUB.id} is over its subscription quota limit`);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('using it anyway'),
      expect.stringContaining('quota_excluded_no_alternative'),
    );
  });

  it('a model the Gemini guard removes is no alternative', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gemini: ModelProfile = { ...SONNET_OR, id: 'gemini-3-pro', provider: 'google' };
    const fleet = [SONNET_SUB, gemini];
    const fresh = setup({ requestView: quotaView(0.97), fleet });
    await fresh.run();
    expect(dispatchOpts(fresh).effectiveFleet!.map((p) => p.healthy !== false)).toEqual([false, true]);

    // Signed thinking plus tool calls from another provider: Gemini cannot replay it.
    const signed = {
      ...(await okStream(registryModel(SONNET_SUB)).result()),
      content: [
        { type: 'thinking', thinking: 'hm', thinkingSignature: 'sig' },
        { type: 'toolCall', id: 'c1', name: 'read', arguments: {} },
      ],
      stopReason: 'toolUse',
    } as AssistantMessage;
    const guarded = setup({
      requestView: quotaView(0.97),
      fleet,
      messages: [
        { role: 'user', content: 'plan the refactor', timestamp: 1 },
        signed,
        { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [], isError: false, timestamp: 2 },
      ],
    });
    await guarded.run();
    const left = dispatchOpts(guarded).effectiveFleet!;
    expect(left.map((p) => p.id)).toEqual([SONNET_SUB.id]);
    expect(left[0]!.healthy).not.toBe(false);
  });

  it('a forced model that is not excluded gets no notice', async () => {
    const h = setup({ requestView: quotaView(0.46) });
    h.lifecycle.setForceModel(SESSION, SONNET_SUB.id);
    await h.run();
    expect(h.notify).not.toHaveBeenCalled();
  });
});
