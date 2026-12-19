/**
 * Quota feed: cadence wiring, backoff + 401 retry, lock hints, lease contention.
 * Fake clock, fake fetch, fake token source; real tmpdir store.
 */
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { UsageResult } from '../../../src/infrastructure/quota-feed/anthropic-usage-client.js';
import { DEFAULT_QUOTA_POLL_CONFIG as CFG } from '../../../src/infrastructure/quota-feed/cadence.js';
import { QuotaFeed, type QuotaFeedDeps } from '../../../src/infrastructure/quota-feed/quota-feed.js';
import { SnapshotStore } from '../../../src/infrastructure/quota-feed/snapshot-store.js';

const T0 = Date.parse('2026-11-14T12:00:00Z');
const MIN = 60_000;

const OK: UsageResult = {
  ok: true,
  usage: {
    five_hour: { u: 0.46, resets_at: '2026-11-14T15:50:00.000Z', locked: false },
    seven_day: { u: 0.1, resets_at: '2026-11-16T05:00:00.000Z', locked: false },
    families: { opus: null, sonnet: null },
    extra_usage_enabled: false,
  },
};

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aq-feed-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

interface Harness {
  feed: QuotaFeed;
  store: SnapshotStore;
  clock: { t: number };
  calls: string[];
  updated: string[];
  results: UsageResult[];
}

function harness(opts: {
  pid?: number;
  clock?: { t: number };
  results?: UsageResult[];
  tokens?: (string | undefined)[];
  providers?: string[];
  getToken?: QuotaFeedDeps['getToken'];
  fetchUsage?: QuotaFeedDeps['fetchUsage'];
} = {}): Harness {
  const clock = opts.clock ?? { t: T0 };
  const now = () => new Date(clock.t);
  const store = new SnapshotStore({ stateDir: join(root, 'state'), writer: 'test@0', pid: opts.pid ?? 1, now });
  const calls: string[] = [];
  const updated: string[] = [];
  const results = opts.results ?? [];
  const tokens = opts.tokens ?? [];
  let tokenIdx = 0;
  const feed = new QuotaFeed(
    {
      store,
      poll: CFG,
      now,
      getToken:
        opts.getToken ??
        (async () => (tokens.length ? tokens[Math.min(tokenIdx++, tokens.length - 1)] : 'fake-oauth-token')),
      fetchUsage:
        opts.fetchUsage ??
        (async (token) => {
          calls.push(token);
          return results.shift() ?? OK;
        }),
      onUpdated: (p) => updated.push(p),
    },
    opts.providers ?? ['anthropic'],
  );
  return { feed, store, clock, calls, updated, results };
}

describe('bootstrap and activity', () => {
  it('session_start with no entry → one fetch; the snapshot is written; updated emitted', async () => {
    const h = harness();
    const [out] = await h.feed.checkAll('bootstrap');
    expect(out).toMatchObject({ provider: 'anthropic', fetched: true, ok: true });
    expect(h.calls).toHaveLength(1);
    expect(h.updated).toEqual(['anthropic']);
    const e = await h.store.readEntry('anthropic');
    expect(e).toMatchObject({
      subscription: true,
      status: 'ok',
      fetched_at: '2026-11-14T12:00:00.000Z',
      last_attempt_at: '2026-11-14T12:00:00.000Z',
      backoff_until: null,
      five_hour: { u: 0.46 },
    });
  });

  it('second session_start (entry exists) → normal rule → no fetch', async () => {
    const h = harness();
    await h.feed.checkAll('bootstrap');
    h.clock.t += 10 * MIN;
    const [out] = await h.feed.checkAll('bootstrap');
    expect(out).toMatchObject({ fetched: false, reason: 'not_due_activity' });
    expect(h.calls).toHaveLength(1);
  });

  it('5 turn_ends after the floor → fetch at the check point; counters reset', async () => {
    const h = harness();
    await h.feed.checkAll('bootstrap');
    for (let i = 0; i < 5; i++) {
      h.clock.t += 1.2 * MIN;
      h.feed.noteTurnEnd();
      await h.feed.checkAll('activity');
    }
    expect(h.calls).toHaveLength(2); // 5th turn at 6 min
    expect((await h.feed.status('anthropic')).cadence.assistantTurnsSince).toBe(0);
  });

  it('custom-message runs do not count', async () => {
    const h = harness();
    await h.feed.checkAll('bootstrap');
    h.clock.t += 10 * MIN;
    for (let i = 0; i < 5; i++) h.feed.noteBeforeAgentStart('custom');
    expect((await h.feed.checkAll('activity'))[0]).toMatchObject({ fetched: false, reason: 'not_due_activity' });
  });
});

describe('failures, backoff and 401 retry', () => {
  it('401 → re-read token → retry once → success', async () => {
    const h = harness({ results: [{ ok: false, kind: 'unauthorized', httpStatus: 401 }, OK], tokens: ['old', 'refreshed'] });
    const [out] = await h.feed.checkAll('bootstrap');
    expect(out).toMatchObject({ fetched: true, ok: true, retried401: true });
    expect(h.calls).toEqual(['old', 'refreshed']);
  });

  it('401 twice → status unauthorized + backoff', async () => {
    const h = harness({
      results: [
        { ok: false, kind: 'unauthorized', httpStatus: 401 },
        { ok: false, kind: 'unauthorized', httpStatus: 401 },
      ],
    });
    await h.feed.checkAll('bootstrap');
    const e = await h.store.readEntry('anthropic');
    expect(e).toMatchObject({ status: 'unauthorized', backoff_until: '2026-11-14T12:05:00.000Z', fetched_at: null });
  });

  it('no token → unauthorized without calling the endpoint', async () => {
    const h = harness({ tokens: [undefined] });
    const [out] = await h.feed.checkAll('bootstrap');
    expect(out).toMatchObject({ fetched: true, ok: false, errorKind: 'no_token' });
    expect(h.calls).toHaveLength(0);
  });

  it('backoff grows 300 → 600 → 1200 s, Retry-After wins when larger, success resets it', async () => {
    const h = harness({
      results: [
        { ok: false, kind: 'server', httpStatus: 500 },
        { ok: false, kind: 'network' },
        { ok: false, kind: 'rate_limited', httpStatus: 429, retryAfterS: 5000 },
        OK,
        { ok: false, kind: 'parse' },
      ],
    });
    const backoffAfter = async (): Promise<number> => {
      const [out] = await h.feed.checkAll('force');
      expect(out!.fetched).toBe(true);
      const e = await h.store.readEntry('anthropic');
      return e!.backoff_until ? (Date.parse(e!.backoff_until) - h.clock.t) / 1000 : 0;
    };
    expect(await backoffAfter()).toBe(300);
    expect((await h.store.readEntry('anthropic'))!.status).toBe('error');
    expect(await backoffAfter()).toBe(600);
    expect(await backoffAfter()).toBe(5000);
    expect((await h.store.readEntry('anthropic'))!.status).toBe('rate_limited');
    expect(await backoffAfter()).toBe(0); // success clears
    expect(await backoffAfter()).toBe(300); // streak reset
  });

  it('a failed fetch keeps the last good windows', async () => {
    const h = harness({ results: [OK, { ok: false, kind: 'server', httpStatus: 503 }] });
    await h.feed.checkAll('bootstrap');
    h.clock.t += 6 * MIN;
    await h.feed.checkAll('refresh');
    const e = await h.store.readEntry('anthropic');
    expect(e).toMatchObject({ status: 'error', five_hour: { u: 0.46 }, fetched_at: '2026-11-14T12:00:00.000Z' });
  });

  it('refresh respects backoff; force ignores it', async () => {
    const h = harness({ results: [{ ok: false, kind: 'server', httpStatus: 500 }, OK] });
    await h.feed.checkAll('bootstrap');
    h.clock.t += 2 * MIN;
    expect((await h.feed.checkAll('refresh'))[0]).toMatchObject({ fetched: false, reason: 'not_due_backoff' });
    expect((await h.feed.checkAll('force'))[0]).toMatchObject({ fetched: true, ok: true });
  });
});

describe('lock hints', () => {
  it('persists status rate_limited and extends (never shortens) backoff, without HTTP', async () => {
    const h = harness();
    await h.feed.checkAll('bootstrap');
    expect(await h.feed.recordLockHint('anthropic', new Date(T0 + 60 * MIN))).toBe(true);
    expect(await h.feed.recordLockHint('anthropic', new Date(T0 + 10 * MIN))).toBe(true);
    const e = await h.store.readEntry('anthropic');
    expect(e).toMatchObject({ status: 'rate_limited', backoff_until: '2026-11-14T13:00:00.000Z', five_hour: { u: 0.46 } });
    expect(h.calls).toHaveLength(1);
    expect(h.updated).toEqual(['anthropic', 'anthropic', 'anthropic']);
  });
});

describe('concurrency', () => {
  it('in-process: concurrent checks never overlap; the queued follow-up is gated by the floor', async () => {
    const h = harness();
    const outs = await Promise.all([h.feed.checkAll('bootstrap'), h.feed.checkAll('bootstrap'), h.feed.checkAll('activity')]);
    expect(h.calls).toHaveLength(1);
    expect(outs[0]![0]).toMatchObject({ fetched: true });
    expect(outs[1]![0]).toMatchObject({ fetched: false, reason: 'not_due_floor' });
    expect(outs[2]).toEqual(outs[1]); // joined the same queued follow-up
  });

  it('in-process: a check arriving mid-flight with newer counters is not lost', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let n = 0;
    const clock = { t: T0 };
    const h = harness({
      clock,
      fetchUsage: async () => {
        n++;
        if (n === 2) await gate;
        return OK;
      },
    });
    await h.feed.checkAll('bootstrap'); // fetch #1 at t0
    clock.t += 6 * MIN;
    for (let i = 0; i < 4; i++) h.feed.noteTurnEnd();
    const fourth = h.feed.checkAll('activity'); // not due (4 turns) — still running…
    h.feed.noteTurnEnd(); // 5th turn
    const fifth = h.feed.checkAll('activity'); // …must be re-evaluated, not joined
    expect((await fourth)[0]).toMatchObject({ fetched: false, reason: 'not_due_activity' });
    release();
    expect((await fifth)[0]).toMatchObject({ fetched: true, ok: true });
    expect(n).toBe(2);
  });

  it('cross-process: a second process sees the lease held, makes no call, keeps its counters', async () => {
    const clock = { t: T0 };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started!: () => void;
    const fetching = new Promise<void>((r) => (started = r));
    const a = harness({
      pid: 1,
      clock,
      fetchUsage: async () => {
        started();
        await gate;
        return OK;
      },
    });
    const b = harness({ pid: 2, clock });
    const aRun = a.feed.checkAll('bootstrap');
    await fetching; // a holds the lease inside fetch
    for (let i = 0; i < 5; i++) b.feed.noteTurnEnd();
    const [bOut] = await b.feed.checkAll('bootstrap');
    // b's pre-check sees a's last_attempt_at (written before the fetch) → floor.
    expect(bOut).toMatchObject({ fetched: false });
    expect(['lease_held', 'not_due_floor']).toContain((bOut as { reason: string }).reason);
    expect(b.calls).toHaveLength(0);
    expect((await b.feed.status('anthropic')).cadence.assistantTurnsSince).toBe(5);
    release();
    await aRun;
  });

  it('two processes over a simulated hour make attempts ≥ 300 s apart', async () => {
    const clock = { t: T0 };
    const procs = [harness({ pid: 1, clock }), harness({ pid: 2, clock })];
    const attempts: number[] = [];
    const record = (h: Harness) => async () => {
      const before = h.calls.length;
      await h.feed.checkAll('activity');
      if (h.calls.length > before) attempts.push(clock.t);
    };
    await procs[0]!.feed.checkAll('bootstrap');
    attempts.push(clock.t);
    for (let step = 0; step < 120; step++) {
      clock.t += 30_000;
      const h = procs[step % 2]!;
      h.feed.noteTurnEnd();
      if (step % 3 === 0) h.feed.noteBeforeAgentStart('user');
      await record(h)();
    }
    expect(attempts.length).toBeGreaterThan(5);
    for (let i = 1; i < attempts.length; i++) expect(attempts[i]! - attempts[i - 1]!).toBeGreaterThanOrEqual(300_000);
  });
});

describe('deadline and shutdown', () => {
  it('before_agent_start deadline: returns null on timeout; the fetch completes in the background', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({
      fetchUsage: async () => {
        await gate;
        return OK;
      },
    });
    expect(await h.feed.checkAllWithDeadline('bootstrap', 20)).toBeNull();
    release();
    await h.feed.drain();
    expect((await h.store.readEntry('anthropic'))!.fetched_at).not.toBeNull();
  });

  it('abort during fetch → no result written, attempt still recorded, lease released', async () => {
    let started!: () => void;
    const fetching = new Promise<void>((r) => (started = r));
    const h = harness({
      fetchUsage: (_token, opts) =>
        new Promise((resolve) => {
          opts.signal!.addEventListener('abort', () => resolve({ ok: false, kind: 'network' }));
          started();
        }),
    });
    const run = h.feed.checkAll('bootstrap');
    await fetching;
    h.feed.abort();
    expect((await run)[0]).toMatchObject({ fetched: false, reason: 'aborted' });
    const e = await h.store.readEntry('anthropic');
    expect(e).toMatchObject({ last_attempt_at: '2026-11-14T12:00:00.000Z', fetched_at: null, backoff_until: null });
    expect(await h.store.withLease(async () => 'free')).toEqual({ acquired: true, value: 'free' });
  });

  it('abort before the fetch starts → no token read, no fetch, no attempt recorded', async () => {
    const h = harness();
    const run = h.feed.checkAll('bootstrap');
    h.feed.abort();
    expect((await run)[0]).toEqual({ provider: 'anthropic', fetched: false, reason: 'aborted' });
    expect(h.calls).toEqual([]);
    expect(await h.store.readEntry('anthropic')).toBeUndefined();
  });

  it('abort while the token is read → the usage endpoint is not called', async () => {
    let tokenRead!: () => void;
    const reading = new Promise<void>((r) => (tokenRead = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({
      getToken: async () => {
        tokenRead();
        await gate;
        return 'fake-oauth-token';
      },
    });
    const run = h.feed.checkAll('bootstrap');
    await reading;
    h.feed.abort();
    release();
    expect((await run)[0]).toMatchObject({ fetched: false, reason: 'aborted' });
    expect(h.calls).toEqual([]);
  });

  it('abort drops a queued follow-up check; a check made afterwards runs', async () => {
    let started!: () => void;
    const fetching = new Promise<void>((r) => (started = r));
    let fetches = 0;
    const h = harness({
      fetchUsage: (_token, opts) => {
        fetches++;
        if (fetches > 1) return Promise.resolve(OK);
        started();
        return new Promise((resolve) => {
          opts.signal!.addEventListener('abort', () => resolve({ ok: false, kind: 'network' }));
        });
      },
    });
    const first = h.feed.check('anthropic', 'bootstrap');
    await fetching;
    const followUp = h.feed.check('anthropic', 'force');
    h.feed.abort();
    expect(await first).toMatchObject({ fetched: false, reason: 'aborted' });
    expect(await followUp).toMatchObject({ fetched: false, reason: 'aborted' });
    expect(fetches).toBe(1);
    expect(await h.feed.check('anthropic', 'force')).toMatchObject({ fetched: true, ok: true });
  });

  it('setProviders drops counters for removed providers', async () => {
    const h = harness({ providers: ['anthropic', 'anthropic-work'] });
    h.feed.noteTurnEnd();
    h.feed.setProviders(['anthropic']);
    expect(h.feed.getProviders()).toEqual(['anthropic']);
    expect((await h.feed.status('anthropic-work')).cadence.assistantTurnsSince).toBe(0);
    expect((await h.feed.status('anthropic')).cadence.assistantTurnsSince).toBe(1);
  });
});
