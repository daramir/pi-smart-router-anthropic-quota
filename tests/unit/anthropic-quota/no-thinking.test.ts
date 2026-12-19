/**
 * `flags.no_thinking` on a model override: no delegated call to that model
 * carries a thinking level, whatever the session's `/thinking` level is.
 */
import {
  type Api,
  type AssistantMessage,
  type Context,
  type Model,
  type SimpleStreamOptions,
  createAssistantMessageEventStream,
} from '@earendil-works/pi-ai/compat';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defaultSpawnPlanningDelegate } from '../../../.pi/extensions/smart-router/planning-delegate.js';
import { routeAndDelegate } from '../../../.pi/extensions/smart-router/route-and-delegate.js';
import type { DelegateStreamFn, StreamDelegationDeps } from '../../../.pi/extensions/smart-router/types.js';
import { applyModelOverrides } from '../../../src/config/apply-model-overrides.js';
import { ExecutionLedger } from '../../../src/domain/delegation/execution-ledger.js';
import type { ModelProfile } from '../../../src/domain/types/index.js';
import { LifecycleHookState, UserConfigSchema, createRouterFromFleet } from '../../../src/index.js';

import { HAIKU_SUB, SONNET_SUB } from './fixtures.js';

const registryModel = (p: ModelProfile): Model<Api> => ({
  id: p.id,
  name: p.id,
  provider: p.provider as Model<Api>['provider'],
  api: 'openai-responses',
  baseUrl: 'https://example.com',
  reasoning: true,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 200_000,
  maxTokens: 8192,
});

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
    timestamp: 1,
  };
  void (async () => {
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: 'stop', message });
    stream.end(message);
  })();
  return stream;
}

const CONTEXT: Context = { messages: [{ role: 'user', content: 'hello', timestamp: 1 }] };

function setup(selected: ModelProfile, match: string | null, dispatchFails = false) {
  const { model_overrides } = UserConfigSchema.parse({
    version: 1,
    model_overrides: match === null ? [] : [{ match, flags: { no_thinking: true } }],
  });
  const fleet = [...applyModelOverrides([selected], model_overrides)];
  const models = fleet.map(registryModel);
  const router = createRouterFromFleet(fleet, {});
  const dispatch = vi.spyOn(router.dispatch, 'dispatch');
  if (dispatchFails) dispatch.mockRejectedValue(new Error('routing failed'));
  else {
    dispatch.mockResolvedValue({
      request_id: 'r', selected_model_id: selected.id, tier: selected.tier,
      stage: 'turn_envelope', reason_code: 'test', routing_latency_ms: 1, pin_reason: null,
    });
  }
  const delegate = vi.fn<DelegateStreamFn>((model) => okStream(model));
  const reasoningRecords: unknown[] = [];
  const deps: StreamDelegationDeps = {
    router,
    modelRegistry: {
      find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
      getAvailable: () => models,
      getApiKeyAndHeaders: async () => ({ ok: true as const, apiKey: 'k', headers: undefined, env: undefined }),
    } as unknown as ModelRegistry,
    fleet,
    executionLedger: new ExecutionLedger(),
    lifecycleHookState: new LifecycleHookState(),
    delegateStream: delegate,
    onDelegationReasoning: (_id, fields) => reasoningRecords.push(fields),
  };
  const run = async (reasoning?: SimpleStreamOptions['reasoning']) => {
    const outer = createAssistantMessageEventStream();
    await routeAndDelegate(CONTEXT, { sessionId: 's', ...(reasoning ? { reasoning } : {}) }, deps, outer);
    await outer.result();
    return delegate.mock.calls.at(-1)![2]!;
  };
  return { deps, delegate, run, models, reasoningRecords };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('no_thinking', () => {
  it.each([undefined, 'medium', 'high'] as const)('flagged model, session level %s: no level is sent', async (level) => {
    const h = setup(HAIKU_SUB, 'anthropic/claude-haiku-*');
    expect(await h.run(level)).not.toHaveProperty('reasoning');
    expect(h.reasoningRecords).toEqual([
      {
        reasoning_level_requested: level ?? null,
        reasoning_level_applied: null,
        reasoning_reason_code: 'thinking_disabled_by_override',
      },
    ]);
  });

  it.each([[null], ['anthropic/claude-haiku-*']])('unflagged model (rule: %s): the level is sent as upstream', async (match) => {
    expect((await setup(SONNET_SUB, match).run('high')).reasoning).toBe('high');
  });

  it('also holds for the safe default after a routing failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await setup(HAIKU_SUB, '**', true).run('high')).not.toHaveProperty('reasoning');
    expect((await setup(HAIKU_SUB, null, true).run('high')).reasoning).toBe('high');
  });

  it('also holds for the planning sub-call', async () => {
    const levelOf = async (match: string | null) => {
      const h = setup(SONNET_SUB, match);
      await defaultSpawnPlanningDelegate(h.models[0]!, CONTEXT, { reasoning: 'high' }, h.deps);
      return h.delegate.mock.calls[0]![2]!.reasoning;
    };
    expect(await levelOf('**/claude-sonnet-*')).toBeUndefined();
    expect(await levelOf(null)).toBe('high');
  });
});
