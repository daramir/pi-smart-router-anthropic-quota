/**
 * The smart-router extension loads the user config at `session_start`,
 * composes the routing features onto the runtime and shows the composition
 * warnings once. Real session hooks, a fake pi and a real tmp agentDir;
 * fleet rebuild is stubbed.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as fleetBootstrap from '../../../.pi/extensions/smart-router/fleet-bootstrap.js';
import { createRoutingFeaturesBinding } from '../../../.pi/extensions/smart-router/routing-features.js';
import { setupSessionHooks } from '../../../.pi/extensions/smart-router/session-lifecycle.js';
import type { SmartRouterRuntime } from '../../../.pi/extensions/smart-router/types.js';
import { ExecutionLedger, LifecycleHookState, QUOTA_EVENTS } from '../../../src/index.js';

import { entry, snapshot, win } from './fixtures.js';

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const bus = new Map<string, ((d: unknown) => void)[]>();
  const pi = {
    on: (event: string, h: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), h]);
    },
    events: {
      emit: (channel: string, data: unknown) => {
        for (const h of bus.get(channel) ?? []) h(data);
      },
      on: (channel: string, h: (d: unknown) => void) => {
        bus.set(channel, [...(bus.get(channel) ?? []), h]);
      },
    },
  };
  const fire = async (event: string, ctx: unknown) => {
    for (const h of handlers.get(event) ?? []) await h({}, ctx);
  };
  return { pi, fire };
}

function fakeRuntime(): SmartRouterRuntime {
  return {
    fleetMode: 'scoped',
    lastDecision: undefined,
    priceCatalog: null,
    executionLedger: new ExecutionLedger(),
    lifecycleHookState: new LifecycleHookState(),
    sessionRouting: new Map(),
    sessionPinner: { restoreSessionPin: async () => undefined },
    streamDeps: {},
  } as unknown as SmartRouterRuntime;
}

let agentDir: string;
let projectDir: string;
const logs: string[] = [];

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'sr-features-'));
  projectDir = join(agentDir, 'proj');
  mkdirSync(projectDir, { recursive: true });
  logs.length = 0;
  vi.spyOn(fleetBootstrap, 'bindSharedModelRegistry').mockImplementation(() => {});
  vi.spyOn(fleetBootstrap, 'rebuildFleet').mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(agentDir, { recursive: true, force: true });
});

function writeConfig(dir: string, obj: unknown) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(obj));
}
const globalConfig = (obj: unknown) => writeConfig(join(agentDir, 'extensions', 'smart-router'), obj);
const projectConfig = (obj: unknown) => writeConfig(join(projectDir, '.pi', 'extensions', 'smart-router'), obj);

function writeSnapshot(u5: number) {
  const dir = join(agentDir, 'state');
  mkdirSync(dir, { recursive: true });
  const snap = snapshot({ anthropic: entry({ five_hour: win(u5) }) });
  writeFileSync(join(dir, 'anthropic-quota.json'), JSON.stringify(snap));
}

function setup({ trusted = false } = {}) {
  const { pi, fire } = fakePi();
  const runtime = fakeRuntime();
  const binding = createRoutingFeaturesBinding({
    getAgentDir: () => agentDir,
    events: pi.events,
    log: (m) => logs.push(m),
  });
  setupSessionHooks(pi as never, runtime, runtime.sessionPinner, { fn: undefined }, binding);
  const notify = vi.fn();
  const ctx = {
    cwd: projectDir,
    hasUI: true,
    model: undefined,
    isProjectTrusted: () => trusted,
    modelRegistry: {},
    sessionManager: { getSessionId: () => 'sess-1', getEntries: () => [] },
    ui: { notify, setStatus: vi.fn(), theme: undefined },
  };
  const warnings = () =>
    notify.mock.calls
      .map(([msg]) => msg as string)
      // Upstream notices (e.g. pricing staleness) share the notifier.
      .filter((msg) => msg.startsWith('smart-router: '));
  return { pi, runtime, binding, ctx, notify, warnings, start: () => fire('session_start', ctx) };
}

describe('routing features wiring at session_start', () => {
  it('no config file: null config, inert features, no warnings', async () => {
    const s = setup();
    await s.start();
    expect(s.runtime.userConfig).toBeNull();
    expect(s.runtime.userConfigSources).toEqual([]);
    expect(s.runtime.routingFeatures?.requestView).toBeNull();
    expect(s.runtime.routingFeatures?.pricingStages).toEqual([]);
    expect(s.warnings()).toEqual([]);
  });

  it('{ "version": 1 }: config loaded, features still inert', async () => {
    globalConfig({ version: 1 });
    const s = setup();
    await s.start();
    expect(s.runtime.userConfig).not.toBeNull();
    expect(s.runtime.userConfigSources?.map((src) => src.layer)).toEqual(['global']);
    expect(s.runtime.routingFeatures?.requestView).toBeNull();
    expect(s.warnings()).toEqual([]);
  });

  it('loads the config before the fleet is rebuilt', async () => {
    globalConfig({ version: 1, pricing: { tiered_pricing: { enabled: true } } });
    const s = setup();
    let seen: unknown;
    vi.mocked(fleetBootstrap.rebuildFleet).mockImplementation(async (rt) => {
      seen = rt.routingFeatures?.pricingStages.map((st) => st.id);
    });
    await s.start();
    expect(seen).toEqual(['tiered-rate']);
  });

  it('anthropic_quota wires the quota stage to the snapshot file', async () => {
    globalConfig({ version: 1, anthropic_quota: { enabled: true } });
    writeSnapshot(0.46);
    const s = setup();
    await s.start();
    expect(s.runtime.routingFeatures?.pricingStages.map((st) => st.id)).toEqual([
      'subscription-quota',
      'force-exemption',
    ]);
    expect(s.binding.quotaSnapshot.current()?.snapshot?.providers.anthropic?.five_hour?.u).toBe(0.46);
    expect(s.warnings()).toEqual([]);
  });

  it('re-reads the snapshot when the feed emits updated', async () => {
    writeSnapshot(0.46);
    const s = setup();
    expect(s.binding.quotaSnapshot.current()?.snapshot?.providers.anthropic?.five_hour?.u).toBe(0.46);
    // Same size and likely the same mtime and inode: only the event forces a re-read.
    writeSnapshot(0.47);
    s.pi.events.emit(QUOTA_EVENTS.updated, { provider: 'anthropic' });
    expect(s.binding.quotaSnapshot.current()?.snapshot?.providers.anthropic?.five_hour?.u).toBe(0.47);
  });

  it('in-process lock hints reach the quota port', () => {
    const { pi } = fakePi();
    const binding = createRoutingFeaturesBinding({ getAgentDir: () => agentDir, events: pi.events });
    expect(binding.quotaSnapshot.current()).toBeNull();
    binding.quotaHints.set('anthropic', new Date(Date.now() + 60_000));
    expect(binding.quotaSnapshot.current()?.lockHints.has('anthropic')).toBe(true);
  });

  it('shows each composition warning once per session_start', async () => {
    globalConfig({ version: 1, tier_selection: { mode: 'quality_cost' } });
    const s = setup();
    await s.start();
    const shown = s.warnings();
    expect(shown).toEqual(['smart-router: tier_selection.mode "quality_cost" is not implemented yet; using cheapest']);

    s.notify.mockClear();
    await s.start();
    expect(s.warnings()).toHaveLength(1);
  });

  it('soft limit enabled → no warning, filter wired', async () => {
    globalConfig({ version: 1, pricing: { soft_limit: { enabled: true } } });
    const s = setup();
    await s.start();
    // Loader warnings (soft limit without tiered pricing) are the feed's to show.
    expect(s.warnings()).toEqual([]);
    expect(s.runtime.routingFeatures?.fleetFilters).toHaveLength(1);
    expect(s.runtime.routingFeatures?.fleetFilters[0]!.id).toBe('soft-limit');
  });

  it('no UI: warnings are not shown', async () => {
    globalConfig({ version: 1, tier_selection: { mode: 'quality_cost' } });
    const s = setup();
    (s.ctx as { hasUI: boolean }).hasUI = false;
    await s.start();
    expect(s.warnings()).toEqual([]);
    expect(s.runtime.routingFeatures?.warnings).toHaveLength(1);
  });

  it('project config applies only when the project is trusted', async () => {
    projectConfig({ version: 1, pricing: { tiered_pricing: { enabled: true } } });

    const untrusted = setup({ trusted: false });
    await untrusted.start();
    expect(untrusted.runtime.userConfig).toBeNull();
    expect(untrusted.runtime.routingFeatures?.requestView).toBeNull();

    const trusted = setup({ trusted: true });
    await trusted.start();
    expect(trusted.runtime.userConfigSources?.map((src) => src.layer)).toEqual(['project']);
    expect(trusted.runtime.routingFeatures?.requestView).not.toBeNull();
  });

  it('hands the request view and a UI notifier to the routing deps', async () => {
    const s = setup();
    await s.start();
    expect(s.runtime.streamDeps.requestView).toBeNull();
    s.runtime.streamDeps.notify?.('hello', 'info');
    expect(s.notify).toHaveBeenCalledWith('hello', 'info');

    globalConfig({ version: 1, pricing: { tiered_pricing: { enabled: true } } });
    await s.start();
    expect(s.runtime.streamDeps.requestView).toBe(s.runtime.routingFeatures?.requestView);
    expect(s.runtime.streamDeps.requestView).not.toBeNull();
  });

  it('no UI: no notifier for the routing deps', async () => {
    const s = setup();
    (s.ctx as { hasUI: boolean }).hasUI = false;
    await s.start();
    expect(s.runtime.streamDeps.notify).toBeUndefined();
  });

  it('a new session picks up an edited config', async () => {
    const s = setup();
    await s.start();
    expect(s.runtime.routingFeatures?.requestView).toBeNull();
    globalConfig({ version: 1, pricing: { tiered_pricing: { enabled: true } } });
    await s.start();
    expect(s.runtime.routingFeatures?.requestView).not.toBeNull();
  });
});
