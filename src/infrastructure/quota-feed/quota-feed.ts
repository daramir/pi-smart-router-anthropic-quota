/**
 * Quota feed coordinator.
 *
 * Owns, per subscription provider: the in-process cadence counters, the
 * lease-guarded fetch-and-write, backoff, the single 401 retry, and lock-hint
 * persistence. Has NO timers: work happens only when the pi extension entry
 * calls a `note*` / `check*` method from a lifecycle event.
 *
 * Fetch sequence for one provider (all under the lease):
 *   1. re-read the file entry and re-check `isDue` (another process may have
 *      just attempted)
 *   2. persist `last_attempt_at = now` FIRST (a crash mid-fetch still counts
 *      toward the 300 s floor)
 *   3. token → fetch → on `unauthorized`, re-read the token (pi refreshes it,
 *      when needed) and retry once
 *   4. persist the result (success: windows + `fetched_at`; failure: status +
 *      `backoff_until`) and call `onUpdated`
 */

import type { QuotaProviderEntry } from '../../domain/types/quota-snapshot.js';
import {
  fetchAnthropicUsage,
  type FetchUsageOptions,
  type UsageErrorKind,
  type UsageResult,
} from './anthropic-usage-client.js';
import {
  INITIAL_CADENCE_STATE,
  NO_FILE_ENTRY,
  backoffSeconds,
  isDue,
  onAttempt,
  onBeforeAgentStart,
  onFailure,
  onSuccess,
  onTurnEnd,
  type CadenceState,
  type CheckMode,
  type DueReason,
  type FileCadenceView,
  type MessageType,
  type QuotaPollConfig,
} from './cadence.js';
import type { SnapshotStore } from './snapshot-store.js';

export interface QuotaFeedDeps {
  readonly store: SnapshotStore;
  readonly poll: QuotaPollConfig;
  /** `ctx.modelRegistry.getApiKeyForProvider`, which refreshes OAuth tokens. */
  readonly getToken: (provider: string) => Promise<string | undefined>;
  readonly fetchUsage?: (token: string, opts: FetchUsageOptions) => Promise<UsageResult>;
  readonly now?: () => Date;
  /** Emit `anthropic-quota:updated` (router reader invalidates its cache). */
  readonly onUpdated?: (provider: string) => void;
}

export type CheckOutcome =
  | { readonly provider: string; readonly fetched: false; readonly reason: DueReason | 'lease_held' | 'aborted' }
  | {
      readonly provider: string;
      readonly fetched: true;
      readonly ok: boolean;
      readonly errorKind?: UsageErrorKind | 'no_token';
      readonly retried401: boolean;
    };

export interface ProviderFeedStatus {
  readonly provider: string;
  readonly cadence: CadenceState;
  readonly entry: QuotaProviderEntry | undefined;
  readonly next: { readonly due: boolean; readonly reason: DueReason; readonly earliestMs: number };
}

const toMs = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

export function fileView(entry: QuotaProviderEntry | undefined): FileCadenceView {
  if (!entry) return NO_FILE_ENTRY;
  return {
    hasEntry: true,
    lastAttemptAtMs: toMs(entry.last_attempt_at),
    backoffUntilMs: toMs(entry.backoff_until),
  };
}

export function emptyEntry(): QuotaProviderEntry {
  return {
    subscription: true,
    fetched_at: null,
    last_attempt_at: null,
    status: 'ok',
    backoff_until: null,
    five_hour: null,
    seven_day: null,
    families: { opus: null, sonnet: null },
    extra_usage_enabled: null,
  };
}

/** Permissiveness order for coalescing queued checks. */
const MODE_RANK: Readonly<Record<CheckMode, number>> = { activity: 0, bootstrap: 1, refresh: 2, force: 3 };

function statusFor(kind: UsageErrorKind | 'no_token'): QuotaProviderEntry['status'] {
  if (kind === 'rate_limited') return 'rate_limited';
  if (kind === 'unauthorized' || kind === 'no_token') return 'unauthorized';
  return 'error';
}

interface QueuedCheck {
  mode: CheckMode;
  /** Of the latest caller, so a check queued after an abort still runs. */
  signal: AbortSignal;
  promise: Promise<CheckOutcome>;
}

export class QuotaFeed {
  private readonly cadence = new Map<string, CadenceState>();
  private readonly inflight = new Map<string, Promise<CheckOutcome>>();
  private readonly queued = new Map<string, QueuedCheck>();
  private abortController = new AbortController();
  private readonly now: () => Date;
  private readonly fetchUsage: (token: string, opts: FetchUsageOptions) => Promise<UsageResult>;

  constructor(
    private readonly deps: QuotaFeedDeps,
    private providers: readonly string[],
  ) {
    this.now = deps.now ?? (() => new Date());
    this.fetchUsage = deps.fetchUsage ?? fetchAnthropicUsage;
  }

  /** Re-discovery (`model_select`): keep counters for providers that remain. */
  setProviders(providers: readonly string[]): void {
    this.providers = [...providers];
    for (const p of [...this.cadence.keys()]) if (!providers.includes(p)) this.cadence.delete(p);
  }

  getProviders(): readonly string[] {
    return this.providers;
  }

  // ─── Counters (cheap, sync) ──────────────────────────────────────────────

  noteTurnEnd(): void {
    for (const p of this.providers) this.cadence.set(p, onTurnEnd(this.stateOf(p)));
  }

  noteBeforeAgentStart(messageType: MessageType): void {
    for (const p of this.providers) this.cadence.set(p, onBeforeAgentStart(this.stateOf(p), messageType));
  }

  // ─── Checks ──────────────────────────────────────────────────────────────

  /** Check every provider; fetch those that are due. */
  async checkAll(mode: CheckMode): Promise<CheckOutcome[]> {
    return Promise.all(this.providers.map((p) => this.check(p, mode)));
  }

  /**
   * `before_agent_start`: await the checks for at most `await_on_prompt_ms`.
   * On timeout returns `null`; the checks keep running in the background and
   * routing proceeds with the previous snapshot.
   */
  async checkAllWithDeadline(mode: CheckMode, deadlineMs = this.deps.poll.await_on_prompt_ms): Promise<CheckOutcome[] | null> {
    const work = this.checkAll(mode);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), deadlineMs);
    });
    try {
      return await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  check(provider: string, mode: CheckMode): Promise<CheckOutcome> {
    // Taken now, not when the work starts: `abort()` replaces the controller,
    // and a check made before it must not fetch after it.
    const signal = this.abortController.signal;
    const running = this.inflight.get(provider);
    if (!running) return this.start(provider, mode, signal);

    // A check is already running, but it was evaluated with OLDER counters, so
    // its answer is not ours (e.g. the 5th turn_end arriving while the 4th's
    // check still reads the file). Queue exactly one follow-up per provider;
    // later callers join it, and the most permissive mode wins.
    const queued = this.queued.get(provider);
    if (queued) {
      if (MODE_RANK[mode] > MODE_RANK[queued.mode]) queued.mode = mode;
      queued.signal = signal;
      return queued.promise;
    }
    const entry: QueuedCheck = { mode, signal, promise: Promise.resolve(null as never) };
    entry.promise = running
      .catch(() => undefined)
      .then(() => {
        this.queued.delete(provider);
        return this.start(provider, entry.mode, entry.signal);
      });
    this.queued.set(provider, entry);
    return entry.promise;
  }

  private start(provider: string, mode: CheckMode, signal: AbortSignal): Promise<CheckOutcome> {
    const p: Promise<CheckOutcome> = this.runCheck(provider, mode, signal).finally(() => {
      if (this.inflight.get(provider) === p) this.inflight.delete(provider);
    });
    this.inflight.set(provider, p);
    return p;
  }

  /**
   * `session_shutdown`: abort every check made so far, whether it is fetching,
   * still reading the file or queued. Leases are released by `finally`.
   */
  abort(): void {
    this.abortController.abort();
    this.abortController = new AbortController();
  }

  /** Wait for in-flight checks (tests, shutdown). */
  async drain(): Promise<void> {
    while (this.inflight.size > 0 || this.queued.size > 0) {
      await Promise.allSettled([...this.inflight.values(), ...[...this.queued.values()].map((q) => q.promise)]);
    }
  }

  async status(provider: string): Promise<ProviderFeedStatus> {
    const entry = await this.deps.store.readEntry(provider);
    const cadence = this.stateOf(provider);
    return {
      provider,
      cadence,
      entry,
      next: isDue(this.now().getTime(), cadence, fileView(entry), this.deps.poll),
    };
  }

  /**
   * Persist a router lock hint (`anthropic-quota:lock-hint`): no HTTP.
   * Sets `status: rate_limited` and extends `backoff_until` to `until`.
   * Returns false if another process holds the lease (the router has already
   * applied the hint in-process, so nothing is lost for this process).
   */
  async recordLockHint(provider: string, until: Date): Promise<boolean> {
    const out = await this.deps.store.withLease(async () => {
      await this.deps.store.updateProvider(provider, (cur) => {
        const base = cur ?? emptyEntry();
        const curBackoff = toMs(base.backoff_until) ?? -Infinity;
        const untilMs = Math.max(curBackoff, until.getTime());
        return { ...base, status: 'rate_limited', backoff_until: new Date(untilMs).toISOString() };
      });
    });
    if (out.acquired) this.deps.onUpdated?.(provider);
    return out.acquired;
  }

  // ─── Internals ───────────────────────────────────────────────────────────

  private stateOf(provider: string): CadenceState {
    return this.cadence.get(provider) ?? INITIAL_CADENCE_STATE;
  }

  private async runCheck(provider: string, mode: CheckMode, signal: AbortSignal): Promise<CheckOutcome> {
    const { store, poll } = this.deps;
    const aborted: CheckOutcome = { provider, fetched: false, reason: 'aborted' };

    // Cheap pre-check without the lease.
    const pre = isDue(this.now().getTime(), this.stateOf(provider), fileView(await store.readEntry(provider)), poll, mode);
    if (signal.aborted) return aborted;
    if (!pre.due) return { provider, fetched: false, reason: pre.reason };

    const leased = await store.withLease<CheckOutcome>(async () => {
      // Authoritative re-check under the lease.
      const entry = await store.readEntry(provider);
      if (signal.aborted) return aborted;
      const nowMs = this.now().getTime();
      const decision = isDue(nowMs, this.stateOf(provider), fileView(entry), poll, mode);
      if (!decision.due) return { provider, fetched: false, reason: decision.reason };

      const attemptIso = new Date(nowMs).toISOString();
      this.cadence.set(provider, onAttempt(this.stateOf(provider), nowMs));
      await store.updateProvider(provider, (cur) => ({ ...(cur ?? emptyEntry()), last_attempt_at: attemptIso }));

      const { result, retried401 } = await this.fetchWithRetry(provider, signal);
      if (signal.aborted) return aborted;

      const doneMs = this.now().getTime();
      if (result.ok) {
        const u = result.usage;
        this.cadence.set(provider, onSuccess(this.stateOf(provider)));
        await store.updateProvider(provider, (cur) => ({
          ...(cur ?? emptyEntry()),
          subscription: true,
          fetched_at: new Date(doneMs).toISOString(),
          last_attempt_at: attemptIso,
          status: 'ok',
          backoff_until: null,
          five_hour: u.five_hour,
          seven_day: u.seven_day,
          families: { opus: u.families.opus, sonnet: u.families.sonnet },
          extra_usage_enabled: u.extra_usage_enabled,
        }));
      } else {
        const streakBefore = this.stateOf(provider).failureStreak;
        this.cadence.set(provider, onFailure(this.stateOf(provider)));
        const backoffS = backoffSeconds(streakBefore, poll, result.retryAfterS);
        await store.updateProvider(provider, (cur) => ({
          ...(cur ?? emptyEntry()),
          last_attempt_at: attemptIso,
          status: statusFor(result.kind),
          backoff_until: new Date(doneMs + backoffS * 1000).toISOString(),
        }));
      }
      this.deps.onUpdated?.(provider);
      return {
        provider,
        fetched: true,
        ok: result.ok,
        retried401,
        ...(result.ok ? {} : { errorKind: result.kind }),
      };
    });

    return leased.acquired ? leased.value : { provider, fetched: false, reason: 'lease_held' };
  }

  private async fetchWithRetry(
    provider: string,
    signal: AbortSignal,
  ): Promise<{
    result: UsageResult | { ok: false; kind: 'no_token'; retryAfterS?: undefined };
    retried401: boolean;
  }> {
    // Once aborted the caller ignores the result; only the request matters.
    const cancelled: UsageResult = { ok: false, kind: 'network' };
    const token = await this.deps.getToken(provider);
    if (signal.aborted) return { result: cancelled, retried401: false };
    if (!token) return { result: { ok: false, kind: 'no_token' }, retried401: false };
    const first = await this.fetchUsage(token, { signal, now: this.now });
    if (first.ok || first.kind !== 'unauthorized') return { result: first, retried401: false };

    // One immediate retry with a re-read (refreshed) token.
    const token2 = await this.deps.getToken(provider);
    if (signal.aborted) return { result: cancelled, retried401: true };
    if (!token2) return { result: { ok: false, kind: 'no_token' }, retried401: true };
    return { result: await this.fetchUsage(token2, { signal, now: this.now }), retried401: true };
  }
}
