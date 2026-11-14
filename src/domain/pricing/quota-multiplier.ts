/**
 * Quota pressure and multiplier math. Pure.
 *
 *   window_u(w) = 0 if w == null or now ≥ w.resets_at   (local reset inference)
 *               = w.u otherwise
 *   x(model)    = max(window_u(5h), window_u(7d), window_u(families[family]))
 *   m           = smallest step ≥ max(floor, x^exponent)   (rounded UP)
 */

import type {
  QuotaFamily,
  QuotaProviderEntry,
  QuotaWindow,
} from '../types/quota-snapshot.js';

export interface QuotaMultiplierConfig {
  readonly exponent: number;
  readonly floor: number;
  /** Strictly ascending, all in (0, 1] (enforced by the config schema). */
  readonly steps: readonly number[];
  readonly exclude_at: number;
}

/** Feature-internal defaults, used only when `anthropic_quota.enabled`. */
export const DEFAULT_QUOTA_MULTIPLIER_CONFIG: Readonly<QuotaMultiplierConfig> = Object.freeze({
  exponent: 7,
  floor: 0.1,
  steps: Object.freeze([0.1, 0.25, 0.5, 1]),
  exclude_at: 0.95,
});

export function familyOf(modelId: string): QuotaFamily | undefined {
  if (/opus/i.test(modelId)) return 'opus';
  if (/sonnet/i.test(modelId)) return 'sonnet';
  return undefined;
}

function hasReset(w: QuotaWindow, now: Date): boolean {
  return w.resets_at !== null && now.getTime() >= Date.parse(w.resets_at);
}

export function windowUtilization(w: QuotaWindow | null | undefined, now: Date): number {
  if (!w || hasReset(w, now)) return 0;
  return w.u;
}

function windowLocked(w: QuotaWindow | null | undefined, now: Date): boolean {
  return !!w && w.locked && !hasReset(w, now);
}

function familyWindow(
  entry: QuotaProviderEntry,
  family: QuotaFamily | undefined,
): QuotaWindow | null | undefined {
  return family ? entry.families[family] : undefined;
}

/** Pressure x for one provider entry and model family. */
export function quotaPressure(
  entry: QuotaProviderEntry,
  family: QuotaFamily | undefined,
  now: Date,
): number {
  return Math.max(
    windowUtilization(entry.five_hour, now),
    windowUtilization(entry.seven_day, now),
    windowUtilization(familyWindow(entry, family), now),
  );
}

/** True if any relevant window is locked and not yet reset, or a lock hint is active. */
export function quotaLocked(
  entry: QuotaProviderEntry | undefined,
  family: QuotaFamily | undefined,
  now: Date,
  lockHintUntil?: Date | undefined,
): boolean {
  if (lockHintUntil && lockHintUntil.getTime() > now.getTime()) return true;
  if (!entry) return false;
  return (
    windowLocked(entry.five_hour, now) ||
    windowLocked(entry.seven_day, now) ||
    windowLocked(familyWindow(entry, family), now)
  );
}

/** "No data": both primary windows null (family caps alone are not enough). */
export function quotaEntryHasData(entry: QuotaProviderEntry | undefined): boolean {
  return !!entry && (entry.five_hour !== null || entry.seven_day !== null);
}

/**
 * Step multiplier for pressure `x`. Does NOT decide exclusion; callers compare
 * `x` with `exclude_at` first. Rounds UP to the smallest step ≥ y, so a rising
 * x can only raise m within a window (no oscillation).
 */
export function stepMultiplier(x: number, cfg: QuotaMultiplierConfig): number {
  const clamped = Math.max(0, x);
  const y = Math.max(cfg.floor, clamped ** cfg.exponent);
  for (const step of cfg.steps) {
    if (step >= y) return step;
  }
  // y above every step (only possible above parity): parity is the ceiling.
  return cfg.steps[cfg.steps.length - 1] ?? 1;
}
