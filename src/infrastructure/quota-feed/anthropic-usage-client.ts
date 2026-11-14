/**
 * Anthropic OAuth usage client. Feed only.
 *
 *   GET https://api.anthropic.com/api/oauth/usage
 *   Authorization: Bearer <oauth token>
 *   anthropic-beta: oauth-2025-04-20
 *
 * The endpoint is undocumented. Parsing is lenient: unknown keys are
 * ignored and only `five_hour` / `seven_day` (at least one, with a numeric
 * `utilization` in percent) are required.
 *
 * Secrets: the token lives only in the `token` parameter / local header object.
 * Results and errors never contain it, nor any response text.
 */

import { z } from 'zod';

import type { QuotaWindow } from '../../domain/types/quota-snapshot.js';

export const ANTHROPIC_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
export const ANTHROPIC_OAUTH_BETA = 'oauth-2025-04-20';
export const DEFAULT_USAGE_TIMEOUT_MS = 10_000;
export const MAX_UTILIZATION = 1.5;

export interface UsageReading {
  readonly five_hour: QuotaWindow | null;
  readonly seven_day: QuotaWindow | null;
  readonly families: { readonly opus: QuotaWindow | null; readonly sonnet: QuotaWindow | null };
  readonly extra_usage_enabled: boolean | null;
}

export type UsageErrorKind = 'unauthorized' | 'rate_limited' | 'server' | 'network' | 'parse';

export type UsageResult =
  | { readonly ok: true; readonly usage: UsageReading }
  | { readonly ok: false; readonly kind: UsageErrorKind; readonly retryAfterS?: number; readonly httpStatus?: number };

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

export interface FetchUsageOptions {
  readonly fetchFn?: FetchFn;
  readonly timeoutMs?: number;
  /** Outer cancellation (e.g. `session_shutdown`). */
  readonly signal?: AbortSignal;
  /** For `Retry-After` HTTP-date parsing. */
  readonly now?: () => Date;
}

// ─── Lenient response schema ────────────────────────────────────────────────

const RawWindow = z
  .object({
    utilization: z.number(),
    resets_at: z.string().nullable().optional(),
    locked_reason: z.unknown().optional(),
  })
  .passthrough();

const RawUsage = z
  .object({
    five_hour: z.unknown().optional(),
    seven_day: z.unknown().optional(),
    seven_day_opus: z.unknown().optional(),
    seven_day_sonnet: z.unknown().optional(),
    extra_usage: z.object({ is_enabled: z.boolean().optional() }).passthrough().nullable().optional(),
  })
  .passthrough();

function normalizeResetsAt(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** null when absent/null; undefined when present but malformed. */
function toWindow(raw: unknown): QuotaWindow | null | undefined {
  if (raw === null || raw === undefined) return null;
  const parsed = RawWindow.safeParse(raw);
  if (!parsed.success || !Number.isFinite(parsed.data.utilization)) return undefined;
  const u = Math.min(MAX_UTILIZATION, Math.max(0, parsed.data.utilization / 100));
  const lr = parsed.data.locked_reason;
  return {
    u,
    resets_at: normalizeResetsAt(parsed.data.resets_at),
    locked: lr !== null && lr !== undefined && lr !== false && lr !== '',
  };
}

/** Pure: parse a usage response body. Exported for fixture tests. */
export function parseUsageBody(body: unknown): UsageReading | null {
  const parsed = RawUsage.safeParse(body);
  if (!parsed.success) return null;
  const d = parsed.data;
  const five = toWindow(d.five_hour);
  const seven = toWindow(d.seven_day);
  // A malformed primary window is a parse error; at least one must be present.
  if (five === undefined || seven === undefined) return null;
  if (five === null && seven === null) return null;
  return {
    five_hour: five,
    seven_day: seven,
    families: {
      // Family caps are optional and never fail the parse.
      opus: toWindow(d.seven_day_opus) ?? null,
      sonnet: toWindow(d.seven_day_sonnet) ?? null,
    },
    extra_usage_enabled: d.extra_usage?.is_enabled ?? null,
  };
}

/** `Retry-After` as delta-seconds or HTTP-date → seconds (≥ 0), else undefined. */
export function parseRetryAfter(value: string | null, now: Date): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number.parseInt(v, 10);
  const t = Date.parse(v);
  if (!Number.isFinite(t)) return undefined;
  return Math.max(0, Math.ceil((t - now.getTime()) / 1000));
}

export async function fetchAnthropicUsage(
  token: string,
  opts: FetchUsageOptions = {},
): Promise<UsageResult> {
  const fetchFn: FetchFn = opts.fetchFn ?? ((url, init) => fetch(url, init));
  const now = opts.now ?? (() => new Date());
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_USAGE_TIMEOUT_MS);
  const onOuterAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });
  if (opts.signal?.aborted) controller.abort();

  try {
    let res: Response;
    try {
      res = await fetchFn(ANTHROPIC_USAGE_URL, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          'anthropic-beta': ANTHROPIC_OAUTH_BETA,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
    } catch {
      return { ok: false, kind: 'network' };
    }

    const status = res.status;
    if (status === 401 || status === 403) return { ok: false, kind: 'unauthorized', httpStatus: status };
    if (status === 429) {
      const retryAfterS = parseRetryAfter(res.headers.get('retry-after'), now());
      return { ok: false, kind: 'rate_limited', httpStatus: status, ...(retryAfterS !== undefined ? { retryAfterS } : {}) };
    }
    if (!res.ok) return { ok: false, kind: 'server', httpStatus: status };

    let body: unknown;
    try {
      body = await res.json();
    } catch {
      // Includes a timeout/abort while reading the body.
      return controller.signal.aborted
        ? { ok: false, kind: 'network' }
        : { ok: false, kind: 'parse', httpStatus: status };
    }
    const usage = parseUsageBody(body);
    return usage ? { ok: true, usage } : { ok: false, kind: 'parse', httpStatus: status };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
}
