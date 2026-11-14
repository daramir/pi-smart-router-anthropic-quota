/**
 * Polling cadence. Pure: no clock, no I/O.
 *
 *   due(now) := now ≥ backoff_until
 *            && (now − lastAttemptAt) ≥ min_interval_s           (floor, cross-process)
 *            && (assistantTurnsSince ≥ N_a || userTurnsSince ≥ N_u)  (activity, per process)
 *
 * lastAttemptAt = max(file.last_attempt_at, in-process last attempt).
 * Bootstrap (session start, provider has NO file entry): the activity
 * condition is waived; floor and backoff still apply.
 * There are no timers: `due` is only evaluated at the two check points
 * (`turn_end`, `before_agent_start`) and by `/anthropic-quota refresh`.
 */

export interface QuotaPollConfig {
  readonly min_interval_s: number;
  readonly assistant_turns: number;
  readonly user_turns: number;
  readonly await_on_prompt_ms: number;
  readonly bootstrap_on_session_start: boolean;
  readonly backoff_max_s: number;
}

/** Feature-internal defaults, used only when `anthropic_quota.enabled`. */
export const DEFAULT_QUOTA_POLL_CONFIG: Readonly<QuotaPollConfig> = Object.freeze({
  min_interval_s: 300,
  assistant_turns: 5,
  user_turns: 3,
  await_on_prompt_ms: 1500,
  bootstrap_on_session_start: true,
  backoff_max_s: 3600,
});

/** Per-process, per-provider counters. Immutable; reducers return new values. */
export interface CadenceState {
  readonly assistantTurnsSince: number;
  readonly userTurnsSince: number;
  /** Epoch ms of this process's last attempt, or null. */
  readonly lastAttemptAtMs: number | null;
  /** Consecutive failures since the last success (backoff exponent k). */
  readonly failureStreak: number;
}

export const INITIAL_CADENCE_STATE: CadenceState = Object.freeze({
  assistantTurnsSince: 0,
  userTurnsSince: 0,
  lastAttemptAtMs: null,
  failureStreak: 0,
});

/** What the shared file says about this provider (null fields = unknown). */
export interface FileCadenceView {
  readonly hasEntry: boolean;
  readonly lastAttemptAtMs: number | null;
  readonly backoffUntilMs: number | null;
}

export const NO_FILE_ENTRY: FileCadenceView = Object.freeze({
  hasEntry: false,
  lastAttemptAtMs: null,
  backoffUntilMs: null,
});

export type MessageType = 'user' | 'custom';

export const onTurnEnd = (s: CadenceState): CadenceState => ({
  ...s,
  assistantTurnsSince: s.assistantTurnsSince + 1,
});

/** Only real user prompts count; custom-message runs do not. */
export const onBeforeAgentStart = (s: CadenceState, messageType: MessageType): CadenceState =>
  messageType === 'user' ? { ...s, userTurnsSince: s.userTurnsSince + 1 } : s;

/** Called when THIS process attempts a fetch (success or not). */
export const onAttempt = (s: CadenceState, nowMs: number): CadenceState => ({
  ...s,
  assistantTurnsSince: 0,
  userTurnsSince: 0,
  lastAttemptAtMs: nowMs,
});

export const onSuccess = (s: CadenceState): CadenceState => ({ ...s, failureStreak: 0 });
export const onFailure = (s: CadenceState): CadenceState => ({ ...s, failureStreak: s.failureStreak + 1 });

export type DueReason =
  | 'due_activity'
  | 'due_bootstrap'
  | 'due_forced'
  | 'not_due_backoff'
  | 'not_due_floor'
  | 'not_due_activity'
  | 'not_due_bootstrap_disabled';

export interface DueDecision {
  readonly due: boolean;
  readonly reason: DueReason;
  /** Earliest epoch ms at which floor and backoff allow a fetch (activity aside). */
  readonly earliestMs: number;
}

export type CheckMode =
  /** `turn_end` / `before_agent_start`: full rule. */
  | 'activity'
  /** `session_start`: activity waived iff the file has no entry. */
  | 'bootstrap'
  /** `/anthropic-quota refresh`: activity waived, floor + backoff kept. */
  | 'refresh'
  /** `/anthropic-quota refresh --force`: everything waived. */
  | 'force';

export function lastAttemptMs(state: CadenceState, file: FileCadenceView): number | null {
  const a = state.lastAttemptAtMs;
  const b = file.lastAttemptAtMs;
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

export function isDue(
  nowMs: number,
  state: CadenceState,
  file: FileCadenceView,
  cfg: QuotaPollConfig,
  mode: CheckMode = 'activity',
): DueDecision {
  const last = lastAttemptMs(state, file);
  const floorAt = last === null ? -Infinity : last + cfg.min_interval_s * 1000;
  const backoffAt = file.backoffUntilMs ?? -Infinity;
  const earliestMs = Math.max(floorAt, backoffAt);

  if (mode === 'force') return { due: true, reason: 'due_forced', earliestMs };
  if (nowMs < backoffAt) return { due: false, reason: 'not_due_backoff', earliestMs };
  if (nowMs < floorAt) return { due: false, reason: 'not_due_floor', earliestMs };

  if (mode === 'refresh') return { due: true, reason: 'due_activity', earliestMs };
  if (mode === 'bootstrap') {
    if (!cfg.bootstrap_on_session_start) return { due: false, reason: 'not_due_bootstrap_disabled', earliestMs };
    if (!file.hasEntry) return { due: true, reason: 'due_bootstrap', earliestMs };
    // Entry exists → normal activity rule.
  }

  const active =
    state.assistantTurnsSince >= cfg.assistant_turns || state.userTurnsSince >= cfg.user_turns;
  return active
    ? { due: true, reason: 'due_activity', earliestMs }
    : { due: false, reason: 'not_due_activity', earliestMs };
}

/**
 * Backoff after a failed attempt:
 *   backoff_until = now + max(Retry-After, min(backoff_max_s, min_interval_s × 2^k))
 * where k is the failure streak BEFORE this failure (0 on the first failure).
 */
export function backoffSeconds(
  failureStreakBefore: number,
  cfg: QuotaPollConfig,
  retryAfterS?: number,
): number {
  const exp = Math.min(cfg.backoff_max_s, cfg.min_interval_s * 2 ** Math.max(0, failureStreakBefore));
  return Math.max(retryAfterS ?? 0, exp);
}
