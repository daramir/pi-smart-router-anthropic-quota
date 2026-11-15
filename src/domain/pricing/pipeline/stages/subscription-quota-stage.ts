/**
 * `SubscriptionQuotaStage`.
 *
 * | Condition                                              | Effect              | reason_code      |
 * |--------------------------------------------------------|---------------------|------------------|
 * | provider not `subscription:true` in the snapshot       | unchanged           | —                |
 * | no snapshot / provider absent / both windows null      | unchanged (m = 1)   | quota_no_data    |
 * | locked (incl. in-process hint)                         | excluded            | quota_locked     |
 * | x ≥ exclude_at                                         | excluded            | quota_excluded   |
 * | otherwise                                              | effective ×= m      | quota_multiplier |
 *
 * With `multiplier.pace`, m also reflects how fast a window is filling;
 * exclusion still compares RAW x with `exclude_at`.
 *
 * `api_per_1m` is never changed. Stale data (`stale_after_s`) behaves as "no
 * data", except active lock hints still exclude.
 *
 * Note on "provider absent": a provider that is not in the snapshot at all is
 * not known to be a subscription provider, so the quote is unchanged. To keep
 * the `quota_no_data` provenance visible, the stage records it only for
 * providers the composition root declared as subscription candidates.
 */

import type { ModelProfile } from '../../../types/index.js';
import type {
  QuotaProviderEntry,
  QuotaSnapshotPort,
  QuotaView,
} from '../../../types/quota-snapshot.js';
import {
  familyOf,
  quotaEntryHasData,
  quotaLocked,
  quotaPace,
  quotaPressure,
  type PaceReading,
  stepMultiplier,
  type QuotaMultiplierConfig,
} from '../../quota-multiplier.js';
import { withAdjustment, type PriceContext, type PriceQuote, type PricingStage } from '../types.js';

export interface SubscriptionQuotaStageOptions {
  readonly multiplier: QuotaMultiplierConfig;
  /** `null` = off (default). */
  readonly stale_after_s?: number | null | undefined;
  /**
   * Providers that may be subscription providers (e.g. `anthropic` plus the
   * pi-anthropic-auth shaped list). Used only to label `quota_no_data` when the
   * snapshot is missing. Defaults to `['anthropic']`.
   */
  readonly candidateProviders?: readonly string[] | undefined;
  /**
   * Model id → subscription providers exposing that same id.
   * When a model id collides, the HIGHEST pressure across those providers is
   * used and `detail.collision = true`.
   */
  readonly collisions?: ReadonlyMap<string, readonly string[]> | undefined;
}

export class SubscriptionQuotaStage implements PricingStage {
  readonly id = 'subscription-quota';
  private readonly candidates: ReadonlySet<string>;

  constructor(
    private readonly quota: QuotaSnapshotPort,
    private readonly opts: SubscriptionQuotaStageOptions,
  ) {
    this.candidates = new Set(opts.candidateProviders ?? ['anthropic']);
  }

  apply(quote: PriceQuote, model: ModelProfile, ctx: PriceContext): PriceQuote {
    const view = this.quota.current();
    const entry = view?.snapshot?.providers[model.provider];

    if (entry && !entry.subscription) return quote;
    if (!entry && !this.candidates.has(model.provider)) return quote;

    const now = ctx.now;
    const family = familyOf(model.id);
    const providers = this.providersFor(model);
    const entries = providers
      .map((p) => ({ provider: p, entry: view?.snapshot?.providers[p] }))
      .filter((e): e is { provider: string; entry: QuotaProviderEntry } =>
        !!e.entry && e.entry.subscription,
      );
    const collision = providers.length > 1;

    // Lock check first: hints exclude even when data is missing or stale.
    const locked = providers.some((p) =>
      quotaLocked(
        this.isFresh(view?.snapshot?.providers[p], now) ? view?.snapshot?.providers[p] : undefined,
        family,
        now,
        lockHint(view, p),
      ),
    );
    if (locked) {
      return withAdjustment(quote, { excluded: true }, {
        stage: this.id,
        kind: 'exclude',
        reason_code: 'quota_locked',
        detail: { provider: model.provider, ...(collision ? { collision: true } : {}) },
      });
    }

    const usable = entries.filter((e) => quotaEntryHasData(e.entry) && this.isFresh(e.entry, now));
    if (usable.length === 0) {
      return withAdjustment(quote, {}, {
        stage: this.id,
        kind: 'multiply',
        value: 1,
        reason_code: 'quota_no_data',
        detail: { provider: model.provider },
      });
    }

    let x = 0;
    let pace: PaceReading | null = null;
    for (const e of usable) {
      x = Math.max(x, quotaPressure(e.entry, family, now));
      const r = quotaPace(e.entry, family, now, this.opts.multiplier.pace);
      if (r && (!pace || r.y > pace.y || (r.y === pace.y && r.pace > pace.pace))) pace = r;
    }

    const detailBase = {
      provider: model.provider,
      x: round6(x),
      ...(collision ? { collision: true } : {}),
    };

    if (x >= this.opts.multiplier.exclude_at) {
      return withAdjustment(quote, { excluded: true }, {
        stage: this.id,
        kind: 'exclude',
        reason_code: 'quota_excluded',
        detail: detailBase,
      });
    }

    const m = stepMultiplier(x, this.opts.multiplier, pace?.y ?? 0);
    const paceDetail = pace
      ? { pace_window: pace.window, pace: round6(pace.pace), pace_y: round6(pace.y) }
      : {};
    return withAdjustment(
      quote,
      { effective_per_1m: quote.effective_per_1m * m },
      {
        stage: this.id,
        kind: 'multiply',
        value: m,
        reason_code: 'quota_multiplier',
        detail: { ...detailBase, m, ...paceDetail },
      },
    );
  }

  private providersFor(model: ModelProfile): readonly string[] {
    const colliding = this.opts.collisions?.get(model.id);
    if (!colliding || colliding.length === 0) return [model.provider];
    return colliding.includes(model.provider) ? colliding : [model.provider, ...colliding];
  }

  private isFresh(entry: QuotaProviderEntry | undefined, now: Date): boolean {
    const staleAfter = this.opts.stale_after_s;
    if (staleAfter === null || staleAfter === undefined || !entry) return true;
    if (entry.fetched_at === null) return false;
    return (now.getTime() - Date.parse(entry.fetched_at)) / 1000 <= staleAfter;
  }
}

function lockHint(view: QuotaView | null, provider: string): Date | undefined {
  return view?.lockHints.get(provider);
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
