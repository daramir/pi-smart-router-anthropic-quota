/** Usage client. No network: `fetchFn` is always faked. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  ANTHROPIC_OAUTH_BETA,
  ANTHROPIC_USAGE_URL,
  fetchAnthropicUsage,
  parseRetryAfter,
  parseUsageBody,
  type FetchFn,
} from '../../../src/infrastructure/quota-feed/anthropic-usage-client.js';

const FIX = join(__dirname, '../../fixtures/anthropic-quota');
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIX, name), 'utf8'));
// Built at runtime so the repo secret scan never matches a literal.
const TOKEN_PREFIX = ['sk', 'ant', 'oat01'].join('-');
const TOKEN = `${TOKEN_PREFIX}-TEST-ONLY-not-a-real-token`;
const NOW = new Date('2026-11-14T12:00:00Z');

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const fixed = (res: Response): FetchFn => async () => res;

describe('parseUsageBody (fixtures)', () => {
  it('usage-ok: ÷100, ISO-normalized resets, not locked, extra usage off', () => {
    expect(parseUsageBody(fixture('usage-ok.json'))).toEqual({
      five_hour: { u: 0.46, resets_at: '2026-11-14T15:50:00.123Z', locked: false },
      seven_day: { u: 0.1, resets_at: '2026-11-16T05:00:00.000Z', locked: false },
      families: { opus: null, sonnet: null },
      extra_usage_enabled: false,
    });
  });

  it('usage-locked: locked_reason → locked', () => {
    expect(parseUsageBody(fixture('usage-locked.json'))!.five_hour).toMatchObject({ u: 1, locked: true });
  });

  it('usage-family-caps: reads opus/sonnet caps', () => {
    const u = parseUsageBody(fixture('usage-family-caps.json'))!;
    expect(u.families.opus!.u).toBeCloseTo(0.88);
    expect(u.families.sonnet!.u).toBeCloseTo(0.4);
    expect(u.extra_usage_enabled).toBe(true);
  });

  it('usage-unknown-keys: tolerated; null resets_at kept as null', () => {
    const u = parseUsageBody(fixture('usage-unknown-keys.json'))!;
    expect(u.five_hour!.u).toBeCloseTo(0.05);
    expect(u.seven_day!.resets_at).toBeNull();
    expect(u.extra_usage_enabled).toBeNull();
  });

  it('usage-missing-five-hour: seven_day alone is enough', () => {
    const u = parseUsageBody(fixture('usage-missing-five-hour.json'))!;
    expect(u.five_hour).toBeNull();
    expect(u.seven_day!.u).toBeCloseTo(0.12);
  });

  it('usage-bad-utilization: parse error', () => {
    expect(parseUsageBody(fixture('usage-bad-utilization.json'))).toBeNull();
  });

  it('usage-over-100: clamped to 1.5; bad date → null', () => {
    const u = parseUsageBody(fixture('usage-over-100.json'))!;
    expect(u.five_hour!.u).toBe(1.5);
    expect(u.seven_day!.u).toBeCloseTo(1.01);
    expect(u.seven_day!.resets_at).toBeNull();
  });

  it('neither window → parse error; non-object → parse error', () => {
    expect(parseUsageBody({ seven_day_opus: { utilization: 1 } })).toBeNull();
    expect(parseUsageBody('nope')).toBeNull();
    expect(parseUsageBody(null)).toBeNull();
  });
});

describe('parseRetryAfter', () => {
  it('delta-seconds, HTTP-date, past date, junk', () => {
    expect(parseRetryAfter('120', NOW)).toBe(120);
    expect(parseRetryAfter('Sat, 14 Nov 2026 12:10:00 GMT', NOW)).toBe(600);
    expect(parseRetryAfter('Sat, 14 Nov 2026 11:00:00 GMT', NOW)).toBe(0);
    expect(parseRetryAfter('soon', NOW)).toBeUndefined();
    expect(parseRetryAfter(null, NOW)).toBeUndefined();
  });
});

describe('fetchAnthropicUsage', () => {
  it('sends the documented request', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetchFn: FetchFn = async (url, init) => {
      seen = { url, init };
      return jsonResponse(200, fixture('usage-ok.json'));
    };
    const r = await fetchAnthropicUsage(TOKEN, { fetchFn });
    expect(r.ok).toBe(true);
    expect(seen!.url).toBe(ANTHROPIC_USAGE_URL);
    expect(seen!.init.method).toBe('GET');
    expect(seen!.init.headers).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      'anthropic-beta': ANTHROPIC_OAUTH_BETA,
      Accept: 'application/json',
    });
  });

  it.each([
    [401, 'unauthorized'],
    [403, 'unauthorized'],
    [500, 'server'],
    [503, 'server'],
    [404, 'server'],
  ])('HTTP %s → %s', async (status, kind) => {
    const r = await fetchAnthropicUsage(TOKEN, { fetchFn: fixed(jsonResponse(status, { error: 'x' })) });
    expect(r).toMatchObject({ ok: false, kind, httpStatus: status });
  });

  it('429 with Retry-After seconds and HTTP-date', async () => {
    const a = await fetchAnthropicUsage(TOKEN, { fetchFn: fixed(jsonResponse(429, {}, { 'retry-after': '90' })) });
    expect(a).toEqual({ ok: false, kind: 'rate_limited', httpStatus: 429, retryAfterS: 90 });
    const b = await fetchAnthropicUsage(TOKEN, {
      now: () => NOW,
      fetchFn: fixed(jsonResponse(429, {}, { 'retry-after': 'Sat, 14 Nov 2026 12:05:00 GMT' })),
    });
    expect(b).toMatchObject({ kind: 'rate_limited', retryAfterS: 300 });
  });

  it('non-JSON 200 → parse', async () => {
    const r = await fetchAnthropicUsage(TOKEN, { fetchFn: fixed(jsonResponse(200, '<html>oops</html>')) });
    expect(r).toMatchObject({ ok: false, kind: 'parse' });
  });

  it('network error → network', async () => {
    const r = await fetchAnthropicUsage(TOKEN, {
      fetchFn: async () => {
        throw new TypeError(`fetch failed for ${TOKEN}`);
      },
    });
    expect(r).toEqual({ ok: false, kind: 'network' });
  });

  it('timeout aborts the request → network', async () => {
    const hang: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const r = await fetchAnthropicUsage(TOKEN, { fetchFn: hang, timeoutMs: 20 });
    expect(r).toEqual({ ok: false, kind: 'network' });
  });

  it('outer signal (session_shutdown) aborts → network', async () => {
    const outer = new AbortController();
    const hang: FetchFn = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      });
    const p = fetchAnthropicUsage(TOKEN, { fetchFn: hang, signal: outer.signal, timeoutMs: 10_000 });
    outer.abort();
    expect(await p).toEqual({ ok: false, kind: 'network' });
  });

  it('no result or error ever contains the token', async () => {
    const responses: FetchFn[] = [
      fixed(jsonResponse(200, fixture('usage-ok.json'))),
      fixed(jsonResponse(401, { error: TOKEN })),
      fixed(jsonResponse(429, { echo: TOKEN }, { 'retry-after': '1' })),
      fixed(jsonResponse(500, TOKEN)),
      fixed(jsonResponse(200, `not json ${TOKEN}`)),
      async () => {
        throw new Error(TOKEN);
      },
    ];
    for (const fetchFn of responses) {
      const r = await fetchAnthropicUsage(TOKEN, { fetchFn });
      expect(JSON.stringify(r)).not.toContain(TOKEN_PREFIX);
    }
  });
});
