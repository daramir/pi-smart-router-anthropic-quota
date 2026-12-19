/** Tier selection strategies. */

import { selectLowestCostModel } from '../../pinning/sub-route-policy.js';
import { quotaMultiplierOf } from '../../pricing/pipeline/types.js';
import type { ModelCapabilities, ModelProfile, TurnType } from '../../types/index.js';
import type { SelectionContext, TierSelectionStrategy } from './types.js';

/** Upstream behaviour: the cheapest healthy model; the first one wins a tie. */
export class CheapestStrategy implements TierSelectionStrategy {
  readonly id = 'cheapest';

  select(candidates: readonly ModelProfile[]): ModelProfile | undefined {
    return selectLowestCostModel(candidates);
  }
}

/** Turn types with their own setting; every other turn uses `default`. */
export interface PerTurnType<T> {
  readonly planning: T;
  readonly tool_result: T;
  readonly subagent: T;
  readonly default: T;
}

export interface QualityCostOptions {
  /** How much a full-price model loses against a free one, per turn type. */
  readonly lambdaCost: PerTurnType<number>;
  /** The capability that stands for quality, per turn type. */
  readonly qualityCapability: PerTurnType<keyof ModelCapabilities>;
  /** Rate (USD per 1M) that counts as full price; higher rates are capped. */
  readonly costRefPer1M: number;
  readonly tieBreak: 'prefer_subscription' | 'prefer_pay_per_token';
}

const SCORE_EPSILON = 1e-6;

function forTurn<T>(values: PerTurnType<T>, turnType: TurnType): T {
  switch (turnType) {
    case 'planning':
    case 'tool_result':
    case 'subagent':
      return values[turnType];
    default:
      return values.default;
  }
}

/**
 * `score = capability + quality_bias − λ · min(1, rate / cost_ref)`, highest wins.
 *
 * The cost term is absolute, not scaled to the candidates: min-max scaling
 * would map any two prices to 0 and 1 and hide how cheap the quota makes both.
 * Scores within epsilon of the best are ties: billing preference, then the
 * lower rate, then the model id, so the result never depends on fleet order.
 */
export class QualityCostStrategy implements TierSelectionStrategy {
  readonly id = 'quality_cost';

  constructor(private readonly options: QualityCostOptions) {}

  score(model: ModelProfile, ctx: SelectionContext): number {
    const capability = forTurn(this.options.qualityCapability, ctx.turnType);
    const quality = model.capabilities[capability] + (model.routing?.quality_bias ?? 0);
    const rate = ctx.prices.rate(model).cost_per_1m_tokens;
    const cost = Math.min(1, rate / this.options.costRefPer1M);
    return quality - forTurn(this.options.lambdaCost, ctx.turnType) * cost;
  }

  select(
    candidates: readonly ModelProfile[],
    ctx: SelectionContext,
  ): ModelProfile | undefined {
    const scored = candidates
      .filter((model) => model.healthy !== false)
      .map((model) => ({ model, score: this.score(model, ctx) }));
    if (scored.length === 0) return undefined;

    const best = scored.reduce((max, s) => Math.max(max, s.score), -Infinity);
    const ties = scored.filter((s) => best - s.score < SCORE_EPSILON).map((s) => s.model);
    return ties.sort((a, b) => this.compareTied(a, b, ctx))[0];
  }

  private compareTied(a: ModelProfile, b: ModelProfile, ctx: SelectionContext): number {
    const onQuota = (model: ModelProfile): number =>
      quotaMultiplierOf(ctx.prices.quoteFor?.(model.id)) !== undefined ? 1 : 0;
    const billing =
      this.options.tieBreak === 'prefer_subscription'
        ? onQuota(b) - onQuota(a)
        : onQuota(a) - onQuota(b);
    if (billing !== 0) return billing;

    const rate =
      ctx.prices.rate(a).cost_per_1m_tokens - ctx.prices.rate(b).cost_per_1m_tokens;
    if (rate !== 0) return rate;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }
}
