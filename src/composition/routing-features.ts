/**
 * Composition root for the opt-in routing features: the single place that
 * maps the user config to implementations. The smart-router extension and
 * `pi router explain` both call it, so explain reproduces live routing.
 *
 * With no config, or a config that enables nothing, `requestView` is `null`
 * and callers take the upstream routing path unchanged.
 *
 * Per routed request, `requestView` runs:
 *   1. quotes   = pipeline.quoteFleet(fleet, ctx)       single producer; quota
 *                 exclusions are lifted when no other model can take the turn
 *   2. fleet    = projected profiles (effective prices, excluded → unhealthy)
 *   3. resolver = QuotedPriceResolver over the same quotes
 *   4. fleet    = fleetFilters applied in order to the projected fleet
 */

import { createPricingPipeline } from '../domain/pricing/pipeline/create-pricing-pipeline.js';
import {
  buildPricedRequestView,
  type PricedRequestView,
} from '../domain/pricing/pipeline/request-view.js';
import { CatalogBaseStage } from '../domain/pricing/pipeline/stages/catalog-base-stage.js';
import { ForceExemptionStage } from '../domain/pricing/pipeline/stages/force-exemption-stage.js';
import { SubscriptionQuotaStage } from '../domain/pricing/pipeline/stages/subscription-quota-stage.js';
import { TieredRateStage } from '../domain/pricing/pipeline/stages/tiered-rate-stage.js';
import type { PriceContext, PricingPipeline, PricingStage } from '../domain/pricing/pipeline/types.js';
import { CatalogPriceResolver } from '../domain/pricing/resolver/catalog-price-resolver.js';
import { modelFitsContext, resolveSafetyMargin } from '../domain/routing/context-fit.js';
import type { FleetFilter } from '../domain/routing/fleet-filters/fleet-filter.js';
import { SoftLimitFilter } from '../domain/routing/fleet-filters/soft-limit-filter.js';
import { RuleBasedTierEligibility } from '../domain/routing/selection/eligibility.js';
import { QualityCostStrategy } from '../domain/routing/selection/strategies.js';
import type { TierSelectionPorts } from '../domain/routing/selection/tier-selector.js';
import type { ModelProfile, PriceCatalog, RoutingRequest } from '../domain/types/index.js';
import type { QuotaSnapshotPort } from '../domain/types/quota-snapshot.js';
import type { UserConfig } from '../domain/types/user-config.js';
import {
  classifyAuthError,
  classifyQuotaError,
  type AuthErrorClass,
  type QuotaErrorClass,
} from '../infrastructure/delegation/quota-error.js';

export interface RoutingFeaturePorts {
  /** Current price catalog; read on every request so cache refreshes apply. */
  readonly catalog?: (() => PriceCatalog | null) | undefined;
  /** Required for `anthropic_quota`; without it the quota stage is not wired. */
  readonly quotaSnapshot?: QuotaSnapshotPort | undefined;
  /** Subscription providers and model-id collisions from discovery. */
  readonly subscription?:
    | {
        readonly candidateProviders?: readonly string[] | undefined;
        readonly collisions?: ReadonlyMap<string, readonly string[]> | undefined;
      }
    | undefined;
  readonly onDuplicateModelId?: ((modelId: string) => void) | undefined;
}

export type RequestView = PricedRequestView;

export type RequestViewFn = (
  fleet: readonly ModelProfile[],
  request: RoutingRequest,
  now: Date,
) => RequestView;

/** Classifies a failed delegated call; wired only with `anthropic_quota`. */
export interface QuotaFailurePolicy {
  classify(errorMessage: string | undefined, provider: string, now: Date): QuotaErrorClass | null;
  /** A thrown delegation error that is a failed login refresh (any provider). */
  classifyThrown(error: unknown, provider: string): AuthErrorClass | null;
}

export interface RoutingFeatures {
  /** Stages after the catalog base, in pipeline order; `[]` when pricing is off. */
  readonly pricingStages: readonly PricingStage[];
  /** `[]` when no filter is enabled. */
  readonly fleetFilters: readonly FleetFilter[];
  /** Who may serve a tier and who wins it; `{}` → upstream's cheapest native model. */
  readonly tierSelectionPorts: TierSelectionPorts;
  /** Apply hard context-fit limits to Turn Envelope candidates. */
  readonly turnEnvelopeContextFit: boolean;
  /** `null` when there are no pricing stages and no filters. */
  readonly requestView: RequestViewFn | null;
  /** `null` when quota pricing is off: failover follows upstream rules. */
  readonly quotaFailure: QuotaFailurePolicy | null;
  /** Config problems to show the user once (never contains secrets). */
  readonly warnings: readonly string[];
}

const NONE: RoutingFeatures = Object.freeze({
  pricingStages: Object.freeze([]) as readonly PricingStage[],
  fleetFilters: Object.freeze([]) as readonly FleetFilter[],
  tierSelectionPorts: Object.freeze({}),
  turnEnvelopeContextFit: false,
  requestView: null,
  quotaFailure: null,
  warnings: Object.freeze([]) as readonly string[],
});

export function composeRoutingFeatures(
  config: UserConfig | null,
  ports: RoutingFeaturePorts = {},
): RoutingFeatures {
  if (!config) return NONE;
  const warnings: string[] = [];

  const pricingStages: PricingStage[] = [];
  let quotaFailure: QuotaFailurePolicy | null = null;
  if (config.pricing.tiered_pricing.enabled) pricingStages.push(new TieredRateStage());
  if (config.anthropic_quota.enabled) {
    if (ports.quotaSnapshot) {
      quotaFailure = makeQuotaFailurePolicy(
        ports.quotaSnapshot,
        ports.subscription?.candidateProviders,
        config.anthropic_quota.lock_default_s,
      );
      pricingStages.push(
        new SubscriptionQuotaStage(ports.quotaSnapshot, {
          multiplier: config.anthropic_quota.multiplier,
          stale_after_s: config.anthropic_quota.stale_after_s,
          candidateProviders: ports.subscription?.candidateProviders,
          collisions: ports.subscription?.collisions,
        }),
        new ForceExemptionStage(),
      );
    } else {
      warnings.push('anthropic_quota is enabled but no quota snapshot is available; quota pricing is off');
    }
  }

  if (config.calibration_log.enabled) {
    warnings.push('calibration_log is not implemented yet; ignored');
  }

  const fleetFilters: FleetFilter[] = [];
  if (config.pricing.soft_limit.enabled) {
    fleetFilters.push(
      new SoftLimitFilter({
        margin: config.pricing.soft_limit.margin,
        fromPriceTiers: config.pricing.soft_limit.from_price_tiers,
      }),
    );
  }

  const selection = config.tier_selection;
  const tierSelectionPorts: TierSelectionPorts = {
    ...(selection.mode === 'quality_cost'
      ? {
          tierSelection: new QualityCostStrategy({
            lambdaCost: selection.lambda_cost,
            qualityCapability: selection.quality_capability,
            costRefPer1M: selection.cost_ref_per_1m,
            tieBreak: selection.tie_break,
          }),
        }
      : {}),
    ...(config.model_overrides.some((r) => (r.also_eligible?.length ?? 0) > 0)
      ? { tierEligibility: new RuleBasedTierEligibility() }
      : {}),
  };

  const turnEnvelopeContextFit =
    config.pricing.soft_limit.enabled || config.tier_selection.mode === 'quality_cost';

  const requestView =
    pricingStages.length === 0 && fleetFilters.length === 0
      ? null
      : makeRequestView(pricingStages, fleetFilters, ports);

  return Object.freeze({
    pricingStages: Object.freeze(pricingStages),
    fleetFilters: Object.freeze(fleetFilters),
    tierSelectionPorts: Object.freeze(tierSelectionPorts),
    turnEnvelopeContextFit,
    requestView,
    quotaFailure,
    warnings: Object.freeze(warnings),
  });
}

/**
 * Subscription detection mirrors `SubscriptionQuotaStage`: the snapshot's
 * `subscription` flag when the provider has an entry, else the candidates.
 */
function makeQuotaFailurePolicy(
  quotaSnapshot: QuotaSnapshotPort,
  candidateProviders: readonly string[] | undefined,
  lockDefaultS: number,
): QuotaFailurePolicy {
  const candidates = new Set(candidateProviders ?? ['anthropic']);
  const isSubscriptionProvider = (provider: string): boolean => {
    const entry = quotaSnapshot.current()?.snapshot?.providers[provider];
    return entry ? entry.subscription : candidates.has(provider);
  };
  return {
    classify: (errorMessage, provider, now) =>
      classifyQuotaError(errorMessage, provider, { isSubscriptionProvider, now, lockDefaultS }),
    classifyThrown: classifyAuthError,
  };
}

function makeRequestView(
  stages: readonly PricingStage[],
  filters: readonly FleetFilter[],
  ports: RoutingFeaturePorts,
): RequestViewFn {
  const catalog = ports.catalog ?? (() => null);
  let pipelineFor: { catalog: PriceCatalog | null; pipeline: PricingPipeline } | null = null;

  return (fleet, request, now) => {
    const current = catalog();
    if (!pipelineFor || pipelineFor.catalog !== current) {
      pipelineFor = {
        catalog: current,
        pipeline: createPricingPipeline(new CatalogBaseStage(current), stages, {
          onDuplicateModelId: ports.onDuplicateModelId,
        }),
      };
    }
    const ctx: PriceContext = {
      now,
      estimatedInputTokens: estimatedInputTokens(request),
      forceModelId: request.force_model_id,
    };
    const margin = resolveSafetyMargin();
    const view = buildPricedRequestView(
      fleet,
      pipelineFor.pipeline,
      ctx,
      new CatalogPriceResolver(current),
      // A local model is no alternative: it only takes turns it is suited for.
      (model) =>
        model.tier !== 'zero-tier' && modelFitsContext(model, ctx.estimatedInputTokens, margin),
    );
    if (filters.length === 0) return view;
    let filtered = view.fleet;
    for (const f of filters) filtered = f.filter(filtered, { request, now, quotes: view.quotes });
    return { ...view, fleet: filtered };
  };
}

/** The extension always sets the estimate; chars/4 is the same fallback it uses. */
function estimatedInputTokens(request: RoutingRequest): number {
  return request.estimated_input_tokens ?? Math.ceil(request.prompt_text.length / 4);
}
