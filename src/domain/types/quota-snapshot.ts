/**
 * Anthropic subscription quota snapshot, schema v1.
 *
 * This is the ONLY type shared by the quota feed (writer) and the router
 * (reader). The feed writes `<agentDir>/state/anthropic-quota.json`; the router
 * never writes it. Pure schema + parse helpers, no I/O.
 */

import { z } from 'zod';

export const QUOTA_SNAPSHOT_VERSION = 1 as const;

/** Snapshot file name under `<agentDir>/state/`. */
export const QUOTA_SNAPSHOT_FILE = 'anthropic-quota.json';

/** pi.events channels between the feed and the router. */
export const QUOTA_EVENTS = Object.freeze({
  /** Feed → router after every snapshot write: `{ provider }`. */
  updated: 'anthropic-quota:updated',
  /** Router → feed when a subscription call is rate limited: `{ provider, until }`. */
  lockHint: 'anthropic-quota:lock-hint',
} as const);

const IsoDateTime = z.string().datetime({ offset: true });

/** One usage window. `u` is utilization normalized to [0, 1.5] (÷100, clamped by the feed). */
export const QuotaWindowSchema = z
  .object({
    u: z.number().min(0).max(1.5),
    resets_at: IsoDateTime.nullable(),
    locked: z.boolean(),
  })
  .passthrough();

export const QuotaProviderStatusSchema = z.enum([
  'ok',
  'unauthorized',
  'rate_limited',
  'error',
]);

export const QuotaProviderEntrySchema = z
  .object({
    subscription: z.boolean(),
    fetched_at: IsoDateTime.nullable(),
    last_attempt_at: IsoDateTime.nullable(),
    status: QuotaProviderStatusSchema,
    backoff_until: IsoDateTime.nullable(),
    five_hour: QuotaWindowSchema.nullable(),
    seven_day: QuotaWindowSchema.nullable(),
    families: z
      .object({
        opus: QuotaWindowSchema.nullable(),
        sonnet: QuotaWindowSchema.nullable(),
      })
      .passthrough(),
    extra_usage_enabled: z.boolean().nullable(),
  })
  .passthrough();

export const QuotaSnapshotSchema = z
  .object({
    version: z.literal(QUOTA_SNAPSHOT_VERSION),
    written_at: IsoDateTime,
    writer: z.string(),
    providers: z.record(z.string(), QuotaProviderEntrySchema),
  })
  .passthrough();

export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;
export type QuotaProviderStatus = z.infer<typeof QuotaProviderStatusSchema>;
export type QuotaProviderEntry = z.infer<typeof QuotaProviderEntrySchema>;
export type QuotaSnapshot = z.infer<typeof QuotaSnapshotSchema>;
export type QuotaFamily = 'opus' | 'sonnet';

export type ParseSnapshotResult =
  | { readonly ok: true; readonly snapshot: QuotaSnapshot }
  | { readonly ok: false; readonly reason: 'unknown_version' | 'invalid' };

/**
 * Parse an unknown value as a v1 snapshot. Rejects an unknown `version`
 * explicitly (so a future writer cannot be misread) and tolerates unknown keys
 * and unknown providers.
 */
export function parseQuotaSnapshot(raw: unknown): ParseSnapshotResult {
  if (
    typeof raw === 'object' &&
    raw !== null &&
    'version' in raw &&
    (raw as { version: unknown }).version !== QUOTA_SNAPSHOT_VERSION
  ) {
    return { ok: false, reason: 'unknown_version' };
  }
  const parsed = QuotaSnapshotSchema.safeParse(raw);
  return parsed.success
    ? { ok: true, snapshot: parsed.data }
    : { ok: false, reason: 'invalid' };
}

/**
 * Router-side view of quota state: the parsed file snapshot merged with
 * in-process lock hints. Produced by `QuotaSnapshotPort`.
 */
export interface QuotaView {
  readonly snapshot: QuotaSnapshot | null;
  /** provider → lock-hint expiry (from router-observed 429s). */
  readonly lockHints: ReadonlyMap<string, Date>;
}

/** Port the router reads quota state through (no network I/O). */
export interface QuotaSnapshotPort {
  current(): QuotaView | null;
}
