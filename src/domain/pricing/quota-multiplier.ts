/**
 * Quota pressure and multiplier math. Pure.
 *
 *   window_u(w) = 0 if w == null or now ≥ w.resets_at   (local reset inference)
 *               = w.u otherwise
 *   x(model)    = max(window_u(5h), window_u(7d), window_u(families[family]))
 *   m           = smallest step ≥ max(floor, x^exponent)   (rounded UP)
 *
 * Pace (opt-in per window kind):
 *   e(w)        = clamp(1 − (w.resets_at − entry.fetched_at) / L(w), 0, 1)
 *   pace(w)     = w.u / max(e(w), min_elapsed)        1.0 = on track for 100% at reset
 *   pace_y(w)   = clamp(gain · (pace(w) − 1 − tolerance), 0, 1)
 *   m           = smallest step ≥ max(floor, x^exponent, max_w pace_y(w))
 *
 * Pace only ever raises m; exclusion and locks stay on raw u.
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
  /** Absent = no pace term. */
  readonly pace?: QuotaPaceConfig | undefined;
}

export interface QuotaPaceWindowConfig {
  readonly enabled: boolean;
  readonly gain: number;
  readonly tolerance: number;
  /** Floor on the elapsed share, in (0, 1]; damps the start of a window. */
  readonly min_elapsed: number;
}

/** `seven_day` settings also apply to the weekly family windows. */
export interface QuotaPaceConfig {
  readonly five_hour: QuotaPaceWindowConfig;
  readonly seven_day: QuotaPaceWindowConfig;
}

export type QuotaWindowKey = 'five_hour' | 'seven_day' | QuotaFamily;

/** Window lengths; the usage API returns only `resets_at`. */
export function windowLengthS(key: QuotaWindowKey): number {
  return key === 'five_hour' ? 5 * 3600 : 7 * 86400;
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

/** Elapsed share of a window at measurement time, or null if unknown. */
export function elapsedShare(
  w: QuotaWindow,
  fetchedAt: string | null,
  lengthS: number,
): number | null {
  if (w.resets_at === null || fetchedAt === null) return null;
  const leftS = (Date.parse(w.resets_at) - Date.parse(fetchedAt)) / 1000;
  if (!Number.isFinite(leftS)) return null;
  return clamp(1 - leftS / lengthS, 0, 1);
}

export function paceOf(u: number, e: number, cfg: QuotaPaceWindowConfig): number {
  return u / Math.max(e, cfg.min_elapsed);
}

/** Linear in pace; 0 while within `tolerance` of an even burn. */
export function pacePressure(pace: number, cfg: QuotaPaceWindowConfig): number {
  return clamp(cfg.gain * (pace - 1 - cfg.tolerance), 0, 1);
}

export interface PaceReading {
  readonly window: QuotaWindowKey;
  readonly pace: number;
  /** Pace pressure, compared with `x^exponent` before stepping. */
  readonly y: number;
}

/**
 * The window with the highest pace pressure (ties: higher pace), or null when
 * pace is off or no window has usable timing. Windows that already reset
 * (`now ≥ resets_at`) are skipped. Measured at `fetched_at`, so constant between
 * snapshots.
 */
export function quotaPace(
  entry: QuotaProviderEntry,
  family: QuotaFamily | undefined,
  now: Date,
  cfg: QuotaPaceConfig | undefined,
): PaceReading | null {
  if (!cfg) return null;
  const candidates: [QuotaWindowKey, QuotaWindow | null | undefined, QuotaPaceWindowConfig][] = [
    ['five_hour', entry.five_hour, cfg.five_hour],
    ['seven_day', entry.seven_day, cfg.seven_day],
  ];
  if (family) candidates.push([family, entry.families[family], cfg.seven_day]);

  let best: PaceReading | null = null;
  for (const [key, w, wc] of candidates) {
    if (!wc.enabled || !w || hasReset(w, now)) continue;
    const e = elapsedShare(w, entry.fetched_at, windowLengthS(key));
    if (e === null) continue;
    const pace = paceOf(w.u, e, wc);
    const y = pacePressure(pace, wc);
    if (!best || y > best.y || (y === best.y && pace > best.pace)) best = { window: key, pace, y };
  }
  return best;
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
 * x can only raise m within a window. `paceY` can only raise m too.
 */
export function stepMultiplier(x: number, cfg: QuotaMultiplierConfig, paceY = 0): number {
  const clamped = Math.max(0, x);
  const y = Math.max(cfg.floor, clamped ** cfg.exponent, paceY);
  for (const step of cfg.steps) {
    if (step >= y) return step;
  }
  // y above every step (only possible above parity): parity is the ceiling.
  return cfg.steps[cfg.steps.length - 1] ?? 1;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}
