/**
 * The anthropic-quota pi extension end to end against a
 * fake pi (handlers, commands, event bus) and a real tmp agentDir.
 */
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerAnthropicQuotaExtension, EVENT_LOCK_HINT, EVENT_UPDATED } from '../../../.pi/extensions/anthropic-quota/runtime.js';
import type { UsageResult } from '../../../src/infrastructure/quota-feed/anthropic-usage-client.js';

const OAT = ['sk', 'ant', 'oat01'].join('-') + '-fake';
const T0 = Date.parse('2026-11-14T12:00:00Z');
const OK: UsageResult = {
  ok: true,
  usage: {
    five_hour: { u: 0.46, resets_at: '2026-11-14T15:50:00.000Z', locked: false },
    seven_day: { u: 0.1, resets_at: '2026-11-16T05:00:00.000Z', locked: false },
    families: { opus: { u: 0.85, resets_at: '2026-11-16T05:00:00.000Z', locked: false }, sonnet: null },
    extra_usage_enabled: false,
  },
};

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, { handler: (args: string, ctx: unknown) => Promise<void> }>();
  const bus = new Map<string, ((d: unknown) => void)[]>();
  const emitted: { channel: string; data: unknown }[] = [];
  const pi = {
    on: (event: string, h: Handler) => {
      handlers.set(event, [...(handlers.get(event) ?? []), h]);
      return () => undefined;
    },
    registerCommand: (name: string, opts: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, opts);
    },
    events: {
      emit: (channel: string, data: unknown) => {
        emitted.push({ channel, data });
        for (const h of bus.get(channel) ?? []) h(data);
      },
      on: (channel: string, h: (d: unknown) => void) => {
        bus.set(channel, [...(bus.get(channel) ?? []), h]);
        return () => undefined;
      },
    },
  };
  const fire = async (event: string, payload: unknown, ctx: unknown) => {
    for (const h of handlers.get(event) ?? []) await h(payload, ctx);
  };
  return { pi, handlers, commands, emitted, fire };
}

function fakeCtx(agentCwd: string, notes: { msg: string; type: string }[]) {
  return {
    cwd: agentCwd,
    hasUI: true,
    ui: { notify: (msg: string, type = 'info') => notes.push({ msg, type }) },
    isProjectTrusted: () => false,
    modelRegistry: {
      getApiKeyForProvider: async (p: string) => (p === 'anthropic' ? OAT : undefined),
      getRegisteredProviderIds: () => ['anthropic', 'openrouter'],
      getAll: () => [
        { provider: 'anthropic', id: 'claude-sonnet-5', api: 'anthropic-messages' },
        { provider: 'openrouter', id: 'anthropic/claude-sonnet-5', api: 'openai-completions' },
      ],
    },
  };
}

let agentDir: string;
beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'aq-ext-'));
});
afterEach(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

function writeConfig(obj: unknown) {
  const dir = join(agentDir, 'extensions', 'smart-router');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify(obj));
}

function setup(fetchResults: UsageResult[] = []) {
  const f = fakePi();
  const clock = { t: T0 };
  const calls: string[] = [];
  const state = registerAnthropicQuotaExtension(f.pi as never, {
    getAgentDir: () => agentDir,
    now: () => new Date(clock.t),
    writerVersion: 'test',
    fetchUsage: async (token) => {
      calls.push(token);
      return fetchResults.shift() ?? OK;
    },
  });
  const notes: { msg: string; type: string }[] = [];
  const ctx = fakeCtx(join(agentDir, 'proj'), notes);
  const run = async (args: string) => {
    notes.length = 0;
    await f.commands.get('anthropic-quota')!.handler(args, ctx);
    return notes.map((n) => n.msg).join('\n');
  };
  return { ...f, state, clock, calls, notes, ctx, run };
}

describe('disabled (no config / enabled:false)', () => {
  it('no config: status says disabled, handlers are inert, zero fetches', async () => {
    const s = setup();
    await s.fire('session_start', { type: 'session_start' }, s.ctx);
    await s.fire('before_agent_start', { type: 'before_agent_start', messageType: 'user' }, s.ctx);
    await s.fire('turn_end', { type: 'turn_end' }, s.ctx);
    expect(s.state.active).toBeNull();
    expect(s.calls).toEqual([]);
    expect(await s.run('status')).toContain('anthropic-quota: disabled');
    expect(() => statSync(join(agentDir, 'state'))).toThrow();
  });

  it('enabled:false is the same as no config', async () => {
    writeConfig({ anthropic_quota: { enabled: false } });
    const s = setup();
    await s.fire('session_start', {}, s.ctx);
    expect(s.state.active).toBeNull();
    expect(s.calls).toEqual([]);
  });

  it('an invalid config is reported in a warning and by status', async () => {
    writeConfig({ anthropic_quota: { enabld: true } });
    const s = setup();
    await s.fire('session_start', {}, s.ctx);
    expect(s.notes.some((n) => n.type === 'warning' && n.msg.includes('invalid config'))).toBe(true);
    expect(await s.run('')).toContain('config warnings');
  });
});

describe('enabled', () => {
  beforeEach(() => writeConfig({ version: 1, anthropic_quota: { enabled: true } }));

  it('session_start bootstraps one fetch and writes the snapshot (0600); updated emitted', async () => {
    const s = setup();
    await s.fire('session_start', {}, s.ctx);
    await s.state.active!.feed.drain();
    expect(s.calls).toEqual([OAT]);
    const file = join(agentDir, 'state', 'anthropic-quota.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const snap = JSON.parse(readFileSync(file, 'utf8'));
    expect(snap.providers.anthropic).toMatchObject({ subscription: true, status: 'ok', five_hour: { u: 0.46 } });
    expect(snap.writer).toBe('pi-smart-router-anthropic-quota@test');
    expect(s.emitted).toContainEqual({ channel: EVENT_UPDATED, data: { provider: 'anthropic' } });
  });

  it('status shows utilization, x, m, family price and counters; no token', async () => {
    const s = setup();
    await s.fire('session_start', {}, s.ctx);
    await s.state.active!.feed.drain();
    s.clock.t += 2 * 60_000;
    const out = await s.run('status');
    expect(out).toContain('anthropic-quota: enabled');
    expect(out).toContain('anthropic: 5h 46% (resets in 3h48m) · 7d 10% (resets in 1d16h) · opus 7d 85% (resets in 1d16h) · sonnet 7d —');
    expect(out).toContain('price: x=0.46 → m=0.1');
    expect(out).toContain('opus: x=0.85 → m=0.5');
    expect(out).toContain('status ok · fetched 2m ago · no backoff · extra usage off');
    expect(out).toContain('0/5 assistant · 0/3 user');
    expect(out).toContain('next fetch: in ≥ 3m');
    expect(out).not.toContain('oat01');
  });

  it('status shows the pace term when pace is on', async () => {
    writeConfig({
      version: 1,
      anthropic_quota: { enabled: true, multiplier: { pace: { five_hour: { enabled: true }, seven_day: { enabled: true } } } },
    });
    const s = setup();
    await s.fire('session_start', {}, s.ctx);
    await s.state.active!.feed.drain();
    s.clock.t += 2 * 60_000;
    const out = await s.run('status');
    // 46% of 5h with 3h50m left at fetch: pace 1.97, surcharge 0.77 → m = 1
    expect(out).toContain('price: x=0.46 · pace 5h 1.97 (+0.77) → m=1');
    expect(out).toContain('opus: x=0.85 · pace 5h 1.97 (+0.77) → m=1');
  });

  it('turns: 3 user prompts after the floor → fetch awaited inside before_agent_start', async () => {
    const s = setup();
    await s.fire('session_start', {}, s.ctx);
    await s.state.active!.feed.drain();
    s.clock.t += 6 * 60_000;
    await s.fire('before_agent_start', { messageType: 'user' }, s.ctx);
    await s.fire('before_agent_start', { messageType: 'custom' }, s.ctx);
    await s.fire('before_agent_start', { messageType: 'user' }, s.ctx);
    expect(s.calls).toHaveLength(1);
    await s.fire('before_agent_start', { messageType: 'user' }, s.ctx);
    expect(s.calls).toHaveLength(2); // awaited, not background
  });

  it('turn_end counts assistant turns and fetches in the background', async () => {
    const s = setup();
    await s.fire('session_start', {}, s.ctx);
    await s.state.active!.feed.drain();
    s.clock.t += 6 * 60_000;
    for (let i = 0; i < 5; i++) await s.fire('turn_end', {}, s.ctx);
    await s.state.active!.feed.drain();
    expect(s.calls).toHaveLength(2);
  });

  it('refresh respects the floor; --force ignores it with a warning', async () => {
    const s = setup();
    await s.fire('session_start', {}, s.ctx);
    await s.state.active!.feed.drain();
    expect(await s.run('refresh')).toContain('anthropic: skipped (not_due_floor)');
    expect(s.calls).toHaveLength(1);
    const forced = await s.run('refresh --force');
    expect(forced).toContain('--force ignores the 5-minute floor');
    expect(forced).toContain('anthropic: fetched');
    expect(s.calls).toHaveLength(2);
  });

  it('a failed fetch shows status and backoff', async () => {
    const s = setup([{ ok: false, kind: 'rate_limited', httpStatus: 429, retryAfterS: 900 }]);
    await s.fire('session_start', {}, s.ctx);
    await s.state.active!.feed.drain();
    const out = await s.run('status');
    expect(out).toContain('anthropic: 5h — · 7d —');
    expect(out).toContain('price: no data → m=1 (fail-open)');
    expect(out).toContain('status rate_limited · fetched never · backoff 15m');
    expect(out).toContain('next fetch: in ≥ 15m');
  });

  it('a lock hint from the router is persisted; unknown providers and junk are ignored', async () => {
    const s = setup();
    await s.fire('session_start', {}, s.ctx);
    await s.state.active!.feed.drain();
    s.pi.events.emit(EVENT_LOCK_HINT, { provider: 'openrouter', until: T0 + 3_600_000 });
    s.pi.events.emit(EVENT_LOCK_HINT, 'junk');
    s.pi.events.emit(EVENT_LOCK_HINT, { provider: 'anthropic', until: '2026-11-14T13:00:00Z' });
    await vi.waitFor(async () => {
      const { entry } = await s.state.active!.feed.status('anthropic');
      expect(entry).toMatchObject({ status: 'rate_limited', backoff_until: '2026-11-14T13:00:00.000Z' });
    });
  });

  it('no subscription provider → status explains how to log in', async () => {
    const s = setup();
    const ctx = { ...s.ctx, modelRegistry: { ...s.ctx.modelRegistry, getApiKeyForProvider: async () => undefined } };
    await s.fire('session_start', {}, ctx);
    expect(s.calls).toEqual([]);
    const notes: string[] = [];
    await s.commands.get('anthropic-quota')!.handler('status', { ...ctx, ui: { notify: (m: string) => notes.push(m) } });
    expect(notes.join('\n')).toContain('no subscription providers found');
  });

  it('bad subcommand → usage error', async () => {
    const s = setup();
    await s.run('frobnicate');
    expect(s.notes).toEqual([{ msg: 'Usage: /anthropic-quota status | refresh [--force]', type: 'error' }]);
  });

  it('session_shutdown aborts an in-flight fetch', async () => {
    const f = fakePi();
    let aborted = false;
    let started!: () => void;
    const fetching = new Promise<void>((r) => (started = r));
    const state = registerAnthropicQuotaExtension(f.pi as never, {
      getAgentDir: () => agentDir,
      now: () => new Date(T0),
      writerVersion: 'test',
      fetchUsage: (_t, opts) =>
        new Promise((resolve) => {
          opts.signal!.addEventListener('abort', () => {
            aborted = true;
            resolve({ ok: false, kind: 'network' });
          });
          started();
        }),
    });
    const ctx = fakeCtx(agentDir, []);
    await f.fire('session_start', {}, ctx);
    await fetching;
    await f.fire('session_shutdown', {}, ctx);
    expect(aborted).toBe(true);
    expect(state.active).not.toBeNull();
  });
});
