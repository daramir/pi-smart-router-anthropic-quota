/**
 * An edit to a user config file is picked up before the next routed turn:
 * the config file mtimes are part of the fleet fingerprint, and a change
 * re-loads the config and re-composes the routing features before the fleet
 * rebuild. Real binding, real fleet rebuild, a real tmp agentDir.
 */
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Api, Model } from '@earendil-works/pi-ai/compat';
import type { ExtensionAPI, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  computeCurrentFleetScopeFingerprint,
  computeFleetScopeFingerprint,
  createDispatchOptions,
  ensureFleetFresh,
  rebuildFleet,
} from '../../../.pi/extensions/smart-router/fleet-bootstrap.js';
import { createRoutingFeaturesBinding } from '../../../.pi/extensions/smart-router/routing-features.js';
import type { SmartRouterRuntime } from '../../../.pi/extensions/smart-router/types.js';
import { ExecutionLedger } from '../../../src/domain/delegation/execution-ledger.js';
import { SessionPinner } from '../../../src/domain/pinning/session-pinner.js';
import { MemoryStore } from '../../../src/infrastructure/persistence/memory-store.js';
import {
  LifecycleHookState,
  createRouterFromFleet,
  globalUserConfigPath,
  projectUserConfigPath,
  userConfigFingerprint,
} from '../../../src/index.js';

function registryModel(provider: string, id: string): Model<Api> {
  return {
    name: id,
    api: 'openai-responses',
    baseUrl: 'https://example.com',
    reasoning: false,
    input: ['text'],
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 4096,
    provider,
    id,
  };
}

function registry(): ModelRegistry {
  const models = [registryModel('openai', 'gpt-4o-mini')];
  return {
    find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    getAvailable: () => models,
  } as unknown as ModelRegistry;
}

function runtimeFor(reg: ModelRegistry): SmartRouterRuntime {
  const store = new MemoryStore([]);
  const sessionPinner = new SessionPinner({ store });
  const lifecycleHookState = new LifecycleHookState();
  const executionLedger = new ExecutionLedger();
  return {
    fleetMode: 'all',
    lastDecision: undefined,
    priceCatalog: null,
    modelRegistry: reg,
    store,
    sessionPinner,
    executionLedger,
    lifecycleHookState,
    hydraMatcher: undefined,
    sessionRouting: new Map(),
    streamDeps: {
      router: createRouterFromFleet([], { sessionPinner }),
      modelRegistry: reg,
      fleet: [],
      executionLedger,
      lifecycleHookState,
    },
  };
}

const pi = { on: vi.fn() } as unknown as ExtensionAPI;

let agentDir: string;
let projectDir: string;
let clock: number;
beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'sr-cfg-reload-'));
  projectDir = join(agentDir, 'proj');
  mkdirSync(projectDir, { recursive: true });
  clock = Date.UTC(2026, 11, 1) / 1000;
});
afterEach(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

/** Write a config file with a distinct mtime (no same-millisecond saves). */
function write(path: string, obj: unknown) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(obj));
  clock += 10;
  utimesSync(path, clock, clock);
}
const globalPath = () => globalUserConfigPath(agentDir);
const projectPath = () => projectUserConfigPath(projectDir);

async function session({ trusted = false } = {}) {
  const runtime = runtimeFor(registry());
  const notify = vi.fn();
  runtime.streamDeps.notify = notify;
  const binding = createRoutingFeaturesBinding({ getAgentDir: () => agentDir, log: () => {} });
  const ctx = { cwd: projectDir, isProjectTrusted: () => trusted };
  // As at session_start: load the config, then build the fleet.
  binding.loadForSession(runtime, ctx);
  await rebuildFleet(runtime, pi, projectDir);
  const turn = () => ensureFleetFresh(runtime, pi, projectDir);
  return { runtime, notify, turn };
}

describe('userConfigFingerprint', () => {
  it('lists the global file, and the project file only when trusted', () => {
    write(globalPath(), { version: 1 });
    const untrusted = userConfigFingerprint({ agentDir, cwd: projectDir, trusted: false });
    expect(untrusted).toBe(`${globalPath()}:${clock * 1000}`);
    const trusted = userConfigFingerprint({ agentDir, cwd: projectDir, trusted: true });
    expect(trusted).toBe(`${globalPath()}:${clock * 1000}\n${projectPath()}:-`);
  });

  it('marks a missing file with "-"', () => {
    expect(userConfigFingerprint({ agentDir, cwd: projectDir, trusted: false })).toBe(`${globalPath()}:-`);
  });
});

describe('config edits rebuild the fleet on the next routed turn', () => {
  it('no change: no reload, no rebuild', async () => {
    write(globalPath(), { version: 1, pricing: { soft_limit: { enabled: true } } });
    const s = await session();
    const router = s.runtime.streamDeps.router;
    const features = s.runtime.routingFeatures;

    await s.turn();
    await s.turn();

    expect(s.runtime.streamDeps.router).toBe(router);
    expect(s.runtime.routingFeatures).toBe(features);
    expect(s.notify).not.toHaveBeenCalled();
  });

  it('an edit re-composes the features and rebuilds the fleet', async () => {
    write(globalPath(), { version: 1 });
    const s = await session();
    expect(s.runtime.routingFeatures?.fleetFilters).toEqual([]);
    const router = s.runtime.streamDeps.router;

    write(globalPath(), { version: 1, pricing: { soft_limit: { enabled: true } } });
    await s.turn();

    expect(s.runtime.routingFeatures?.fleetFilters.map((f) => f.id)).toEqual(['soft-limit']);
    expect(s.runtime.streamDeps.router).not.toBe(router);
    // Settled: the next turn does nothing.
    const rebuilt = s.runtime.streamDeps.router;
    await s.turn();
    expect(s.runtime.streamDeps.router).toBe(rebuilt);
  });

  it('a file created mid-session turns the features on', async () => {
    const s = await session();
    expect(s.runtime.userConfig).toBeNull();
    expect(s.runtime.streamDeps.requestView).toBeNull();

    write(globalPath(), { version: 1, anthropic_quota: { enabled: true } });
    await s.turn();

    expect(s.runtime.userConfig).not.toBeNull();
    expect(s.runtime.streamDeps.requestView).not.toBeNull();
    expect(s.runtime.streamDeps.quotaFailure).not.toBeNull();
  });

  it('deleting the file returns to upstream wiring', async () => {
    write(globalPath(), { version: 1, anthropic_quota: { enabled: true }, pricing: { soft_limit: { enabled: true } } });
    const s = await session();
    expect(s.runtime.streamDeps.requestView).not.toBeNull();

    rmSync(globalPath());
    await s.turn();

    expect(s.runtime.userConfig).toBeNull();
    expect(s.runtime.userConfigSources).toEqual([]);
    expect(s.runtime.routingFeatures?.requestView).toBeNull();
    expect(s.runtime.routingFeatures?.fleetFilters).toEqual([]);
    expect(s.runtime.streamDeps.requestView).toBeNull();
    expect(s.runtime.streamDeps.quotaFailure).toBeNull();
  });

  it('shows the problems of an edited config once', async () => {
    write(globalPath(), { version: 1 });
    const s = await session();

    write(globalPath(), { version: 1, pricing: { soft_limit: { enabled: true } } });
    await s.turn();
    await s.turn();
    expect(s.notify.mock.calls).toEqual([
      [expect.stringContaining('soft_limit is enabled without tiered_pricing'), 'warning'],
    ]);

    // An edit that breaks the file turns the features off: say so.
    s.notify.mockClear();
    write(globalPath(), { version: 1, no_such_key: true });
    await s.turn();
    await s.turn();
    expect(s.runtime.userConfig).toBeNull();
    expect(s.notify.mock.calls).toEqual([[expect.stringContaining('invalid config'), 'warning']]);
  });

  it('a reload does not touch the session_start context again', async () => {
    write(globalPath(), { version: 1 });
    const runtime = runtimeFor(registry());
    let stale = false;
    const binding = createRoutingFeaturesBinding({ getAgentDir: () => agentDir, log: () => {} });
    binding.loadForSession(runtime, {
      cwd: projectDir,
      isProjectTrusted: () => {
        if (stale) throw new Error('stale context');
        return false;
      },
    });
    await rebuildFleet(runtime, pi, projectDir);
    stale = true;

    write(globalPath(), { version: 1, anthropic_quota: { enabled: true } });
    await ensureFleetFresh(runtime, pi, projectDir);
    expect(runtime.userConfig?.anthropic_quota.enabled).toBe(true);
  });

  it('a context that throws at session_start leaves upstream routing', () => {
    write(globalPath(), { version: 1, anthropic_quota: { enabled: true } });
    const runtime = runtimeFor(registry());
    const binding = createRoutingFeaturesBinding({ getAgentDir: () => agentDir, log: () => {} });
    const ctx = {
      cwd: projectDir,
      isProjectTrusted: () => {
        throw new Error('stale context');
      },
    };
    expect(binding.loadForSession(runtime, ctx)).toEqual([]);
    expect(runtime.streamDeps.requestView).toBeNull();
    expect(runtime.userConfigWatch).toBeUndefined();
  });

  it('model overrides and tier selection reach the rebuilt fleet and router', async () => {
    write(globalPath(), { version: 1 });
    const s = await session();
    const native = s.runtime.streamDeps.fleet[0]!;
    expect(native.routing).toBeUndefined();

    write(globalPath(), {
      version: 1,
      tier_selection: { mode: 'quality_cost' },
      model_overrides: [
        {
          match: 'openai/*',
          capabilities: { reasoning: 0.11 },
          also_eligible: [{ tier: 'frontier-cloud', when: { max_quota_multiplier: 1 } }],
        },
      ],
    });
    await s.turn();
    const overridden = s.runtime.streamDeps.fleet[0]!;
    expect(overridden.capabilities).toEqual({ ...native.capabilities, reasoning: 0.11 });
    expect(overridden.routing?.override_rules).toEqual(['openai/*']);

    const options = createDispatchOptions(s.runtime.store, s.runtime.sessionPinner, undefined, {
      routingFeatures: s.runtime.routingFeatures!,
    });
    expect(options.tierSelection?.id).toBe('quality_cost');
    expect(options.tierEligibility).toBeDefined();
    expect(options.turnEnvelopeContextFit).toBe(true);
    // Only native frontier models plan by default; here the rule lets this one.
    const decision = await s.runtime.streamDeps.router.dispatch.dispatch({
      request_id: 'r',
      session_id: 's',
      prompt_text: 'Plan the migration',
      turn_type: 'planning',
      estimated_input_tokens: 100,
    });
    expect(decision).toMatchObject({ stage: 'turn_envelope', tier: 'frontier-cloud', selected_model_id: native.id });
  });

  it('without features the dispatch options have no selection fields', () => {
    const runtime = runtimeFor(registry());
    const options = createDispatchOptions(runtime.store, runtime.sessionPinner);
    for (const key of ['tierSelection', 'tierEligibility', 'turnEnvelopeContextFit']) {
      expect(options).not.toHaveProperty(key);
    }
  });

  it('an invalid edit falls back like session_start, and fixing it recovers', async () => {
    write(globalPath(), { version: 1, anthropic_quota: { enabled: true } });
    const s = await session();

    writeFileSync(globalPath(), '{ not json');
    clock += 10;
    utimesSync(globalPath(), clock, clock);
    await s.turn();
    expect(s.runtime.userConfig).toBeNull();
    expect(s.runtime.streamDeps.requestView).toBeNull();

    write(globalPath(), { version: 1, anthropic_quota: { enabled: true } });
    await s.turn();
    expect(s.runtime.streamDeps.requestView).not.toBeNull();
  });

  it('the project file counts only in a trusted project', async () => {
    const untrusted = await session({ trusted: false });
    write(projectPath(), { version: 1, anthropic_quota: { enabled: true } });
    await untrusted.turn();
    expect(untrusted.runtime.userConfig).toBeNull();

    const trusted = await session({ trusted: true });
    expect(trusted.runtime.streamDeps.requestView).not.toBeNull();
    rmSync(projectPath());
    await trusted.turn();
    expect(trusted.runtime.streamDeps.requestView).toBeNull();
  });
});

describe('fingerprint without routing features', () => {
  it('has no config part, as upstream', async () => {
    const runtime = runtimeFor(registry());
    const fp = await computeCurrentFleetScopeFingerprint(runtime, projectDir);
    expect(fp).toBe(computeFleetScopeFingerprint('all', null, runtime.modelRegistry.getAvailable() as Model<Api>[], undefined));
    expect(fp).not.toContain('cfg:');
  });
});
