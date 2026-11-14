/** Polling cadence, including worked examples. */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_QUOTA_POLL_CONFIG as CFG,
  INITIAL_CADENCE_STATE,
  NO_FILE_ENTRY,
  backoffSeconds,
  isDue,
  onAttempt,
  onBeforeAgentStart,
  onTurnEnd,
  type CadenceState,
  type FileCadenceView,
} from '../../../src/infrastructure/quota-feed/cadence.js';
import { rng } from './fixtures.js';

const T0 = Date.parse('2026-11-14T12:00:00Z');
const MIN = 60_000;
const at = (minutes: number) => T0 + minutes * MIN;
const fileAttempt = (ms: number | null, backoff: number | null = null): FileCadenceView => ({
  hasEntry: true,
  lastAttemptAtMs: ms,
  backoffUntilMs: backoff,
});
const times = <S>(n: number, s: S, f: (s: S) => S): S => {
  let x = s;
  for (let i = 0; i < n; i++) x = f(x);
  return x;
};

describe('isDue: worked examples', () => {
  // Process attempted at t = 0 (fresh session after a bootstrap).
  const afterAttempt = onAttempt(INITIAL_CADENCE_STATE, T0);
  const file = fileAttempt(T0);

  it('10 minutes idle → never due (no events, no checks, no calls)', () => {
    // With no events there are no check points; even if checked, activity fails.
    expect(isDue(at(10), afterAttempt, file, CFG).due).toBe(false);
    expect(isDue(at(10), afterAttempt, file, CFG).reason).toBe('not_due_activity');
  });

  it('4 user turns in 3 minutes → not due before 5 min; due at the first check after 5 min', () => {
    const s = times(4, afterAttempt, (x) => onBeforeAgentStart(x, 'user'));
    expect(isDue(at(3), s, file, CFG)).toMatchObject({ due: false, reason: 'not_due_floor' });
    expect(isDue(at(4.99), s, file, CFG).due).toBe(false);
    expect(isDue(at(5), s, file, CFG)).toMatchObject({ due: true, reason: 'due_activity' });
  });

  it('5 assistant turns over 6 minutes → due at the 5th turn_end', () => {
    let s = afterAttempt;
    const turnTimes = [1, 2, 3.5, 4.8, 6];
    turnTimes.forEach((t, i) => {
      s = onTurnEnd(s);
      expect(isDue(at(t), s, file, CFG).due).toBe(i === 4);
    });
  });

  it('2 user + 4 assistant over 6 minutes → not due', () => {
    let s = times(2, afterAttempt, (x) => onBeforeAgentStart(x, 'user'));
    s = times(4, s, onTurnEnd);
    expect(isDue(at(6), s, file, CFG)).toMatchObject({ due: false, reason: 'not_due_activity' });
  });

  it('3 custom-message runs over 6 minutes → not due', () => {
    const s = times(3, afterAttempt, (x) => onBeforeAgentStart(x, 'custom'));
    expect(s.userTurnsSince).toBe(0);
    expect(isDue(at(6), s, file, CFG).due).toBe(false);
  });

  it('backoff active → not due', () => {
    const s = times(5, afterAttempt, onTurnEnd);
    expect(isDue(at(10), s, fileAttempt(T0, at(20)), CFG)).toMatchObject({ due: false, reason: 'not_due_backoff' });
    expect(isDue(at(20), s, fileAttempt(T0, at(20)), CFG).due).toBe(true);
  });

  it('other process attempted 2 minutes ago → not due', () => {
    const s = times(5, INITIAL_CADENCE_STATE, onTurnEnd); // this process never attempted
    expect(isDue(at(10), s, fileAttempt(at(8)), CFG)).toMatchObject({ due: false, reason: 'not_due_floor' });
    expect(isDue(at(13), s, fileAttempt(at(8)), CFG).due).toBe(true);
  });

  it('bootstrap with no entry → due without activity; with an entry → normal rule', () => {
    expect(isDue(T0, INITIAL_CADENCE_STATE, NO_FILE_ENTRY, CFG, 'bootstrap')).toMatchObject({
      due: true,
      reason: 'due_bootstrap',
    });
    expect(isDue(at(30), INITIAL_CADENCE_STATE, fileAttempt(T0), CFG, 'bootstrap').reason).toBe('not_due_activity');
    expect(
      isDue(T0, INITIAL_CADENCE_STATE, NO_FILE_ENTRY, { ...CFG, bootstrap_on_session_start: false }, 'bootstrap').due,
    ).toBe(false);
  });

  it('refresh waives activity but keeps floor and backoff; force waives everything', () => {
    expect(isDue(at(1), afterAttempt, file, CFG, 'refresh').reason).toBe('not_due_floor');
    expect(isDue(at(6), afterAttempt, file, CFG, 'refresh').due).toBe(true);
    expect(isDue(at(1), afterAttempt, fileAttempt(T0, at(60)), CFG, 'force').due).toBe(true);
  });

  it('lastAttempt uses the max of file and in-process', () => {
    const s = times(5, onAttempt(INITIAL_CADENCE_STATE, at(4)), onTurnEnd);
    expect(isDue(at(6), s, fileAttempt(T0), CFG).reason).toBe('not_due_floor'); // in-process 4 wins
    expect(isDue(at(9), s, fileAttempt(T0), CFG).due).toBe(true);
  });
});

describe('backoffSeconds', () => {
  it('300 × 2^k capped at backoff_max_s; Retry-After wins when larger', () => {
    expect([0, 1, 2, 3, 4, 10].map((k) => backoffSeconds(k, CFG))).toEqual([300, 600, 1200, 2400, 3600, 3600]);
    expect(backoffSeconds(0, CFG, 900)).toBe(900);
    expect(backoffSeconds(3, CFG, 60)).toBe(2400);
  });
});

describe('property: two processes sharing the file never attempt < 300 s apart', () => {
  it('holds over random event sequences (no force)', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const rand = rng(seed);
      const states: CadenceState[] = [INITIAL_CADENCE_STATE, INITIAL_CADENCE_STATE];
      let file: FileCadenceView = NO_FILE_ENTRY;
      const attempts: number[] = [];
      let t = T0;

      for (let step = 0; step < 400; step++) {
        t += Math.floor(rand() * 90_000); // 0–90 s between events
        const p = rand() < 0.5 ? 0 : 1;
        const r = rand();
        let mode: 'activity' | 'bootstrap' | 'refresh' = 'activity';
        if (r < 0.45) states[p] = onTurnEnd(states[p]!);
        else if (r < 0.8) states[p] = onBeforeAgentStart(states[p]!, rand() < 0.7 ? 'user' : 'custom');
        else if (r < 0.9) mode = 'bootstrap';
        else mode = 'refresh';

        if (isDue(t, states[p]!, file, CFG, mode).due) {
          attempts.push(t);
          states[p] = onAttempt(states[p]!, t);
          // Sometimes the fetch fails and sets a backoff.
          const backoff = rand() < 0.2 ? t + backoffSeconds(Math.floor(rand() * 3), CFG) * 1000 : null;
          file = { hasEntry: true, lastAttemptAtMs: t, backoffUntilMs: backoff };
        }
      }
      for (let i = 1; i < attempts.length; i++) {
        expect(attempts[i]! - attempts[i - 1]!).toBeGreaterThanOrEqual(CFG.min_interval_s * 1000);
      }
    }
  });
});
