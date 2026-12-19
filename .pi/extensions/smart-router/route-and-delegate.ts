import type {
  Api,
  AssistantMessage,
  AssistantMessageEventStream,
  Context,
  Model,
  SimpleStreamOptions,
} from '@earendil-works/pi-ai/compat';

import {
  safeCloudDefault,
  computeOutputHeadroom,
  resolvePeakPricingAdjustment,
  CONTEXT_OVERFLOW_NO_FIT,
  resolveContextOverflowFallback,
  assertRoutableFleetAfterGeminiToolHistoryGuard,
  GEMINI_TOOL_HISTORY_EXCLUDED,
  isGoogleGeminiProfile,
  resolveEffectiveFleet,
  isGeminiThoughtSignatureAssistantError,
  GEMINI_REPLAY_INCOMPATIBLE,
  shouldFailoverOnProviderError,
  FORCE_HONORED_REASON,
  NO_ALTERNATIVE_REASON,
  CatalogPriceResolver,
  TierSelector,
  attributePinBreak,
  isQuotaPinBreakReason,
} from '../../../src/index.js';
import type {
  ModelProfile,
  QuotaErrorClass,
  RequestView,
  RoutingDecision,
  RoutingRequest,
  GeminiToolHistoryGuardResult,
} from '../../../src/index.js';

import {
  commitPipedTerminal,
  delegateWithOutcome,
  resolveFailoverProviderError,
  type PipedDelegatedStreamResult,
} from './delegate-stream.js';
import {
  DEGENERATE_OUTPUT,
  DEGENERATE_OUTPUT_ERROR_CODE,
  isDegenerateOutput,
} from '../../../src/index.js';
import {
  createErrorMessage,
  findFleetProfile,
  flushDelegatedEvents,
  type FailoverNoticeInfo,
  resolveRegistryModel,
} from './delegation-runtime.js';
import { buildRoutingRequest } from './routing-context.js';
import { capturePreRouteOutcomes, updateSessionRoutingSnapshot } from './routing-outcomes.js';
import {
  isPlanningDelegateActive,
  resolvePlanningDelegatePath,
} from './planning-delegate.js';
import type { QuotaFailureHandling, StreamDelegationDeps } from './types.js';
import { isAbortError, throwIfAborted } from './utils.js';

function isPipedResult(
  result: Awaited<ReturnType<typeof delegateWithOutcome>>,
): result is PipedDelegatedStreamResult {
  return 'heldTerminal' in result;
}

/** Fail-open reason codes (SP-226) — emitted in telemetry and SMART_ROUTER_LOG_ROUTING=1. */
export const NO_REGISTRY_MODEL = 'no_registry_model';
export const FAILOVER_EXHAUSTED = 'failover_exhausted';
export const DELEGATION_ABORTED = 'delegation_aborted';

function isRoutingLogEnabled(): boolean {
  return process.env.SMART_ROUTER_LOG_ROUTING === '1';
}

function logRoutingDecision(
  decision: RoutingDecision,
  delegate?: { provider: string; modelId: string; api: Api },
): void {
  if (!isRoutingLogEnabled()) {
    return;
  }

  // SP-244 / #165: surface peak vs off-peak pricing rationale for the selected
  // model (Z.ai GLM Coding Plan / DeepSeek API windows; multiplier 1 + window
  // 'none' for non-target providers — fail open).
  const peakPricing = resolvePeakPricingAdjustment({
    id: delegate?.modelId ?? decision.selected_model_id,
    ...(delegate?.provider !== undefined ? { provider: delegate.provider } : {}),
  });

  console.warn(
    '[smart-router] routing decision',
    JSON.stringify({
      request_id: decision.request_id,
      selected_model_id: decision.selected_model_id,
      tier: decision.tier,
      stage: decision.stage,
      reason_code: decision.reason_code,
      routing_latency_ms: decision.routing_latency_ms,
      pricing_window: peakPricing.window,
      peak_pricing: {
        window: peakPricing.window,
        cost_multiplier: peakPricing.cost_multiplier,
        adapter_id: peakPricing.adapter_id,
      },
      features: decision.features ?? null,
      delegate,
    }),
  );
}

export function resolveTargetModel(
  deps: StreamDelegationDeps,
  decision: RoutingDecision,
): Model<Api> | undefined {
  const profile = findFleetProfile(deps.fleet, decision.selected_model_id);
  if (!profile) {
    return undefined;
  }
  return resolveRegistryModel(deps.modelRegistry, profile);
}

function resolveFallbackModel(
  deps: StreamDelegationDeps,
  effectiveFleet?: readonly ModelProfile[],
): Model<Api> | undefined {
  const fallbackProfile = safeCloudDefault(effectiveFleet ?? deps.fleet);
  if (!fallbackProfile) {
    return undefined;
  }
  return resolveRegistryModel(deps.modelRegistry, fallbackProfile);
}

function createContextOverflowErrorMessage(
  model: Model<Api>,
  reasonCode: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    errorMessage: `Context overflow: no model can fit input with required output headroom (${reasonCode})`,
    timestamp: Date.now(),
  };
}

function emitContextOverflowNoFit(
  outer: AssistantMessageEventStream,
  model: Model<Api>,
  reasonCode: string,
): void {
  const errorMessage = createContextOverflowErrorMessage(model, reasonCode);
  outer.push({ type: 'error', reason: 'error', error: errorMessage });
  outer.end(errorMessage);
}

function isZeroOutputLengthStop(message: AssistantMessage): boolean {
  return message.stopReason === 'length' && message.usage.output === 0;
}

type DelegationProviderError = NonNullable<ReturnType<typeof resolveFailoverProviderError>>;

/**
 * Fail over off a provider whose subscription quota refused the call.
 *
 * Order matters: the lock hint is set before failover (so the next turn's
 * view already excludes the provider and drops a pin on it), every model of
 * the provider is excluded from this turn's failover, and the feed is told
 * last. An extra-usage refusal is not a lock: no hint, one warning.
 */
function selectQuotaFailover(
  deps: StreamDelegationDeps,
  quota: QuotaFailureHandling,
  quotaError: QuotaErrorClass,
  decision: RoutingDecision,
  targetModel: Model<Api>,
  failedModelIds: string[],
  effectiveFleet: readonly ModelProfile[],
): { decision: RoutingDecision; model: Model<Api> } | undefined {
  if (quotaError.kind === 'quota_locked') {
    quota.lock(quotaError.provider, quotaError.until);
  } else {
    quota.unshaped(quotaError.provider);
  }

  for (const id of [
    targetModel.id,
    ...effectiveFleet.filter((p) => p.provider === quotaError.provider).map((p) => p.id),
  ]) {
    if (!failedModelIds.includes(id)) failedModelIds.push(id);
  }
  const failover = deps.router.dispatch.selectFailover(decision, failedModelIds, effectiveFleet);

  if (quotaError.kind === 'quota_locked') {
    quota.announce(quotaError.provider, quotaError.until);
  }

  const model = failover ? resolveTargetModel(deps, failover) : undefined;
  if (!failover || !model || model.id === targetModel.id) {
    return undefined;
  }
  console.warn(
    '[smart-router] subscription quota error, failing over to another provider',
    JSON.stringify({
      quota_error: quotaError.kind,
      provider: quotaError.provider,
      failed_model_id: targetModel.id,
      selected_model_id: model.id,
    }),
  );
  return { decision: failover, model };
}

/**
 * A delegated call threw because the provider's login could not be refreshed:
 * every model of that provider would fail the same way. Exclude them all from
 * this turn's failover and, when the login is refused, tell the user to log in
 * again. Returns the provider, or `undefined` when the error is anything else.
 */
function excludeFailedLoginProvider(
  deps: StreamDelegationDeps,
  error: unknown,
  targetModel: Model<Api>,
  failedModelIds: string[],
  effectiveFleet: readonly ModelProfile[],
): string | undefined {
  const quota = deps.quotaFailure;
  if (!quota) {
    return undefined;
  }
  const provider = findFleetProfile(effectiveFleet, targetModel.id)?.provider ?? targetModel.provider;
  const authError = quota.classifyThrown(error, provider);
  if (!authError) {
    return undefined;
  }
  for (const p of effectiveFleet) {
    if (p.provider === authError.provider && !failedModelIds.includes(p.id)) failedModelIds.push(p.id);
  }
  if (authError.kind === 'auth_expired') quota.authExpired(authError.provider);
  return authError.provider;
}

function isSameRequestCaused4xx(
  current: DelegationProviderError,
  previous: DelegationProviderError,
): boolean {
  return (
    current.statusCode !== undefined &&
    current.statusCode === previous.statusCode &&
    current.statusCode >= 400 &&
    current.statusCode < 500 &&
    current.statusCode !== 429
  );
}

/** Minimal model identity for degraded terminal messages when no Model resolved. */
interface DegradedModelRef {
  readonly api: Api;
  readonly provider: string;
  readonly id: string;
}

function createDegradedErrorMessage(
  model: DegradedModelRef,
  reasonCode: string,
  detail: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    errorMessage: `Smart router degraded response (${reasonCode}): ${detail}`,
    timestamp: Date.now(),
  };
}

/**
 * Fail-open terminal (SP-226): never throw to the host on exhaustion paths.
 * Emit a structured warning with the reason code and end the outer stream with
 * a degraded error message so the pi host receives an actionable response.
 */
function emitDegradedFailure(
  outer: AssistantMessageEventStream,
  model: DegradedModelRef | undefined,
  selectedModelId: string,
  reasonCode: string,
  detail: string,
): void {
  console.warn(
    '[smart-router] fail-open degraded response',
    JSON.stringify({
      reason_code: reasonCode,
      selected_model_id: selectedModelId,
      detail,
    }),
  );
  const ref: DegradedModelRef = model ?? {
    api: 'unknown',
    provider: 'unknown',
    id: selectedModelId,
  };
  const errorMessage = createDegradedErrorMessage(ref, reasonCode, detail);
  outer.push({ type: 'error', reason: 'error', error: errorMessage });
  outer.end(errorMessage);
}

function buildOverflowRoutingDecision(
  base: RoutingDecision,
  fallback: ReturnType<typeof resolveContextOverflowFallback>,
): RoutingDecision {
  if (fallback.kind === 'no_fit' || !fallback.model) {
    return {
      ...base,
      selected_model_id: 'unknown',
      reason_code: fallback.reasonCode,
    };
  }

  return {
    ...base,
    selected_model_id: fallback.model.id,
    tier: fallback.model.tier,
    reason_code: fallback.reasonCode,
  };
}

function resolveHeadroomFallbackTarget(
  deps: StreamDelegationDeps,
  request: RoutingRequest,
  effectiveFleet: readonly ModelProfile[],
  targetModel: Model<Api>,
  targetProfile: ModelProfile,
  estimatedInputTokens: number,
  excludeModelIds: readonly string[],
  view: RequestView | null,
):
  | { kind: 'fit'; model: Model<Api>; profile: ModelProfile; decision: RoutingDecision }
  | { kind: 'no_fit'; reasonCode: typeof CONTEXT_OVERFLOW_NO_FIT } {
  const overflow = resolveContextOverflowFallback(
    effectiveFleet,
    request,
    targetProfile.provider,
    undefined,
    new TierSelector(
      deps.tierSelectionPorts ?? {},
      view?.priceResolver ?? new CatalogPriceResolver(null),
      request.turn_type ?? 'unknown',
    ),
  );

  if (overflow.kind === 'no_fit' || !overflow.model) {
    return { kind: 'no_fit', reasonCode: CONTEXT_OVERFLOW_NO_FIT };
  }

  if (excludeModelIds.includes(overflow.model.id)) {
    return { kind: 'no_fit', reasonCode: CONTEXT_OVERFLOW_NO_FIT };
  }

  const alternateModel = resolveRegistryModel(deps.modelRegistry, overflow.model);
  if (!alternateModel) {
    return { kind: 'no_fit', reasonCode: CONTEXT_OVERFLOW_NO_FIT };
  }

  const headroom = computeOutputHeadroom(
    overflow.model,
    estimatedInputTokens,
    undefined,
    alternateModel,
  );
  if (headroom.kind === 'no_fit') {
    return { kind: 'no_fit', reasonCode: CONTEXT_OVERFLOW_NO_FIT };
  }

  return {
    kind: 'fit',
    model: alternateModel,
    profile: overflow.model,
    decision: buildOverflowRoutingDecision(
      {
        request_id: request.request_id,
        selected_model_id: overflow.model.id,
        tier: overflow.model.tier,
        stage: 'fallback',
        reason_code: overflow.reasonCode,
        routing_latency_ms: 0,
        pin_reason: 'context_overflow',
      },
      overflow,
    ),
  };
}

/** Notices already shown, per router runtime, keyed by kind, session and model. */
const noticesShown = new WeakMap<StreamDelegationDeps, Set<string>>();

/** True the first time a notice of this kind is due for the session and model. */
function firstNotice(
  deps: StreamDelegationDeps,
  kind: string,
  sessionId: string,
  modelId: string,
): boolean {
  let shown = noticesShown.get(deps);
  if (!shown) {
    shown = new Set();
    noticesShown.set(deps, shown);
  }
  const key = `${kind}\0${sessionId}\0${modelId}`;
  if (shown.has(key)) {
    return false;
  }
  shown.add(key);
  return true;
}

/**
 * The priced view of the fleet for this request, or `null` for the upstream
 * path: no routing feature is enabled, or building the view failed. A pricing
 * problem never blocks a turn; it routes on catalog prices instead.
 */
function resolveRequestView(
  deps: StreamDelegationDeps,
  fleet: readonly ModelProfile[],
  request: RoutingRequest,
): RequestView | null {
  if (!deps.requestView) {
    return null;
  }
  try {
    return deps.requestView(fleet, request, new Date());
  } catch (error) {
    console.warn(
      '[smart-router] priced fleet view failed, routing on catalog prices (fail open)',
      error instanceof Error ? error.name : 'error',
    );
    return null;
  }
}

/**
 * A forced model that quota pricing would exclude is still used (an explicit
 * choice wins). Say so once per session and model.
 */
function noticeForceExemption(
  deps: StreamDelegationDeps,
  view: RequestView,
  request: RoutingRequest,
): void {
  const forced = request.force_model_id;
  if (forced === undefined) {
    return;
  }
  const honored = view.quotes
    .get(forced)
    ?.adjustments.some((adjustment) => adjustment.reason_code === FORCE_HONORED_REASON);
  if (!honored || !firstNotice(deps, 'force', request.session_id, forced)) {
    return;
  }
  console.warn(
    '[smart-router] forced model is over its subscription quota, using it anyway',
    JSON.stringify({ reason_code: FORCE_HONORED_REASON, model_id: forced }),
  );
  deps.notify?.(
    `smart-router: ${forced} is over its subscription quota limit; using it because it was selected explicitly`,
    'warning',
  );
}

/**
 * Every model that could take the turn is over its quota, so the view lifted
 * the exclusions. Say so once per session and model.
 */
function noticeNoAlternative(
  deps: StreamDelegationDeps,
  view: RequestView,
  request: RoutingRequest,
  selectedModelId: string,
): void {
  const lifted = view.quotes
    .get(selectedModelId)
    ?.adjustments.some((adjustment) => adjustment.reason_code === NO_ALTERNATIVE_REASON);
  if (!lifted || !firstNotice(deps, 'no_alternative', request.session_id, selectedModelId)) {
    return;
  }
  console.warn(
    '[smart-router] no model outside the exhausted subscription quota, using it anyway',
    JSON.stringify({ reason_code: NO_ALTERNATIVE_REASON, model_id: selectedModelId }),
  );
  deps.notify?.(
    `smart-router: ${selectedModelId} is over its subscription quota limit; using it because no other model can take this turn`,
    'warning',
  );
}

/**
 * Report a pin the router dropped on this turn. A pin dropped because its
 * model is over its subscription quota (attributed from the view) is always
 * logged, with one TUI notice per session and model; any other drop is
 * logged only with routing logs on. The routing decision is not changed.
 */
function reportPinBreak(
  deps: StreamDelegationDeps,
  view: RequestView | null,
  sessionId: string,
): void {
  const pinBreak = deps.sessionPinner?.takePinBreak(sessionId);
  if (!pinBreak) {
    return;
  }
  const reason = view
    ? attributePinBreak(pinBreak.reason, view.quotes.get(pinBreak.modelId))
    : pinBreak.reason;
  const detail = JSON.stringify({ reason_code: reason, model_id: pinBreak.modelId });
  if (!isQuotaPinBreakReason(reason)) {
    if (isRoutingLogEnabled()) {
      console.warn('[smart-router] session pin dropped', detail);
    }
    return;
  }
  console.warn('[smart-router] session pin dropped: model is over its subscription quota', detail);
  if (firstNotice(deps, 'pin_break', sessionId, pinBreak.modelId)) {
    deps.notify?.(
      `smart-router: pin on ${pinBreak.modelId} dropped: over its subscription quota`,
      'warning',
    );
  }
}

/**
 * Route a request and delegate to the selected provider with failover.
 * Kept as one module to preserve the atomic failover state machine (#33).
 *
 * Abort checks run at phase boundaries (entry, fleet refresh, dispatch,
 * planning delegate, each failover iteration). HyDRA/ONNX embedding inference
 * cannot cancel mid-run — fail-fast only before/after that stage (SP-171).
 */
export async function routeAndDelegate(
  context: Context,
  options: SimpleStreamOptions | undefined,
  deps: StreamDelegationDeps,
  outer: AssistantMessageEventStream,
): Promise<void> {
  // Phase boundary: abort before any long work (fleet refresh, HyDRA dispatch, delegate).
  throwIfAborted(options);

  const sessionId = options?.sessionId;
  if (deps.ensureFleetFresh) {
    throwIfAborted(options);
    await deps.ensureFleetFresh();
  }
  let decision: RoutingDecision;
  let request: RoutingRequest;
  let effectiveFleet: readonly ModelProfile[] = deps.fleet;
  let guardResult: GeminiToolHistoryGuardResult | undefined;
  let view: RequestView | null = null;
  const priorSnapshot =
    sessionId !== undefined ? deps.sessionRouting?.get(sessionId) : undefined;
  const hadPin =
    sessionId !== undefined && deps.sessionPinner
      ? deps.sessionPinner.getPin(sessionId) !== null
      : false;

  try {
    request = buildRoutingRequest(
      context,
      options,
      deps.lifecycleHookState,
    );
    guardResult = resolveEffectiveFleet(deps.fleet, request, context.messages);
    effectiveFleet = guardResult.effectiveFleet;
    assertRoutableFleetAfterGeminiToolHistoryGuard(guardResult);
    // Priced view: projected fleet (channel A) and its price resolver
    // (channel B). Built on the guarded fleet, so it knows which alternatives
    // are left. Without a view, routing runs exactly as upstream.
    view = resolveRequestView(deps, effectiveFleet, request);
    if (view) {
      effectiveFleet = view.fleet;
      noticeForceExemption(deps, view, request);
    }
    if (guardResult.excluded) {
      console.warn(
        '[smart-router] gemini tool history guard applied',
        JSON.stringify({
          reason_code: GEMINI_TOOL_HISTORY_EXCLUDED,
          session_id: request.session_id,
          excluded_providers: ['google', 'gemini'],
        }),
      );
    }
    capturePreRouteOutcomes(request, deps, priorSnapshot, hadPin);
    // Phase boundary: abort before HyDRA/dispatch (mid-ONNX cancel unsupported).
    throwIfAborted(options);
    decision = await deps.router.dispatch.dispatch(
      request,
      view ? { effectiveFleet, priceResolver: view.priceResolver } : { effectiveFleet },
    );
  } catch (error) {
    // Do not treat abort as a routing failure — never failover on cancel.
    if (isAbortError(error, options)) {
      throw error;
    }
    const fallbackModel = resolveFallbackModel(deps, effectiveFleet);
    if (!fallbackModel) {
      throw error;
    }
    console.warn(
      '[smart-router] routing failed, using safe cloud default',
      error instanceof Error ? error.message : String(error),
    );
    const fallbackResult = await delegateWithOutcome(
      fallbackModel,
      context,
      deps,
      options,
      sessionId,
      undefined,
      {
        outer,
        contextWindow: fallbackModel.contextWindow,
      },
    );
    if (isPipedResult(fallbackResult)) {
      commitPipedTerminal(fallbackResult);
    } else {
      flushDelegatedEvents(outer, fallbackResult.events, {
        contextWindow: fallbackModel.contextWindow,
      });
    }
    return;
  }

  reportPinBreak(deps, view, request.session_id);
  if (view) {
    noticeNoAlternative(deps, view, request, decision.selected_model_id);
  }
  deps.onRoutingDecision?.(decision);
  deps.datasetRecorder?.record(request, decision);
  updateSessionRoutingSnapshot(deps, sessionId, request, decision);

  let delegationContext: Context = context;

  if (isPlanningDelegateActive(decision)) {
    // Phase boundary: abort before planning-delegate sub-call.
    throwIfAborted(options);
    const planningResolution = await resolvePlanningDelegatePath(
      context,
      decision,
      options,
      deps,
    );
    delegationContext = planningResolution.context;
    decision = planningResolution.decision;
    if (!planningResolution.usedDelegatePath) {
      deps.onRoutingDecision?.(decision);
    }
  }

  let targetModel = resolveTargetModel(deps, decision);
  if (!targetModel) {
    console.warn(
      '[smart-router] routed model not found in registry',
      decision.selected_model_id,
    );
    targetModel = resolveFallbackModel(deps, effectiveFleet);
  }

  if (!targetModel) {
    if (decision.selected_model_id === 'unknown' && guardResult) {
      assertRoutableFleetAfterGeminiToolHistoryGuard(guardResult);
    }
    // SP-226 fail-open: no registry model resolved — degrade instead of throwing.
    deps.router.dispatch.recordOutcome(decision.selected_model_id, {
      code: 'NO_REGISTRY_MODEL',
    });
    emitDegradedFailure(
      outer,
      undefined,
      decision.selected_model_id,
      NO_REGISTRY_MODEL,
      `No registry model available for routing decision ${decision.selected_model_id}`,
    );
    return;
  }

  logRoutingDecision(decision, {
    provider: targetModel.provider,
    modelId: targetModel.id,
    api: targetModel.api,
  });

  const failedModelIds: string[] = [];
  const failedAttempts: Array<{ modelId: string; error: DelegationProviderError }> = [];
  const headroomExcludedModelIds: string[] = [];
  let geminiReplayFailoverAttempted = false;
  let degenerateOutputFailoverAttempted = false;
  const estimatedInputTokens =
    request.estimated_input_tokens ?? request.prompt_text.length;
  let pendingFailoverInfo: FailoverNoticeInfo | undefined;
  /** Providers whose login failed this turn; the safe default skips them too. */
  const failedLoginProviders = new Set<string>();

  while (true) {
    // Phase boundary: abort before each failover / delegation attempt.
    throwIfAborted(options);
    try {
      const targetProfile =
        findFleetProfile(effectiveFleet, targetModel.id) ??
        findFleetProfile(deps.fleet, targetModel.id);

      if (targetProfile) {
        const headroom = computeOutputHeadroom(
          targetProfile,
          estimatedInputTokens,
          undefined,
          targetModel,
        );
        if (headroom.kind === 'no_fit') {
          if (!headroomExcludedModelIds.includes(targetModel.id)) {
            headroomExcludedModelIds.push(targetModel.id);
          }
          const fallbackTarget = resolveHeadroomFallbackTarget(
            deps,
            request,
            effectiveFleet,
            targetModel,
            targetProfile,
            estimatedInputTokens,
            headroomExcludedModelIds,
            view,
          );
          if (fallbackTarget.kind === 'no_fit') {
            emitContextOverflowNoFit(outer, targetModel, fallbackTarget.reasonCode);
            return;
          }

          console.warn(
            '[smart-router] output headroom exceeded, escalating to larger model',
            fallbackTarget.model.id,
          );
          pendingFailoverInfo = {
            failedModelId: targetModel.id,
            alternateModelId: fallbackTarget.model.id,
            errorObj: { message: 'insufficient output headroom' },
          };
          decision = fallbackTarget.decision;
          deps.onRoutingDecision?.(decision);
          targetModel = fallbackTarget.model;
          continue;
        }
      }

      const headroomContext = targetProfile
        ? { profile: targetProfile, estimatedInputTokens }
        : undefined;

      const failoverNotice = pendingFailoverInfo;
      pendingFailoverInfo = undefined;

      const result = await delegateWithOutcome(
        targetModel,
        delegationContext,
        deps,
        options,
        sessionId,
        headroomContext,
        {
          outer,
          ...(failoverNotice !== undefined ? { failoverNotice } : {}),
          contextWindow: targetModel.contextWindow,
        },
        decision.request_id,
        // SP-245 (#166): adaptive reasoning policy — effective thinking level
        // from this turn's envelope + routing decision (recomputed per
        // failover iteration so escalation targets re-evaluate).
        {
          turnType: request.turn_type,
          decision,
          ...(targetProfile !== undefined ? { profile: targetProfile } : {}),
        },
      );

      if (!isPipedResult(result)) {
        flushDelegatedEvents(outer, result.events, {
          sanitizeErrors: result.failed,
          contextWindow: targetModel.contextWindow,
        });
        return;
      }

      if (result.finalMessage && isZeroOutputLengthStop(result.finalMessage)) {
        const lengthStopProfile =
          findFleetProfile(effectiveFleet, targetModel.id) ??
          findFleetProfile(deps.fleet, targetModel.id);
        if (lengthStopProfile) {
          if (!headroomExcludedModelIds.includes(targetModel.id)) {
            headroomExcludedModelIds.push(targetModel.id);
          }
          const fallbackTarget = resolveHeadroomFallbackTarget(
            deps,
            request,
            effectiveFleet,
            targetModel,
            lengthStopProfile,
            estimatedInputTokens,
            headroomExcludedModelIds,
            view,
          );
          if (fallbackTarget.kind === 'fit') {
            console.warn(
              '[smart-router] zero-output length stop, escalating to larger model',
              fallbackTarget.model.id,
            );
            pendingFailoverInfo = {
              failedModelId: targetModel.id,
              alternateModelId: fallbackTarget.model.id,
              errorObj: { message: 'zero-output length stop' },
            };
            decision = fallbackTarget.decision;
            deps.onRoutingDecision?.(decision);
            targetModel = fallbackTarget.model;
            continue;
          }
          emitContextOverflowNoFit(outer, targetModel, fallbackTarget.reasonCode);
          return;
        }
      }

      if (result.finalMessage && isDegenerateOutput(result.finalMessage)) {
        // SP-325 / #181: discard the repetitive terminal, count it through the
        // SP-322 model-failure policy (in recordDelegateOutcome), and retry the
        // original context. The bad assistant turn was never added to that context.
        if (!failedModelIds.includes(targetModel.id)) {
          failedModelIds.push(targetModel.id);
        }
        const selectedFailover = degenerateOutputFailoverAttempted
          ? undefined
          : deps.router.dispatch.selectFailover(
              decision,
              failedModelIds,
              effectiveFleet,
            );
        // Bound this post-stream retry independently of selector behavior. A
        // repetitive alternate must terminate instead of cycling indefinitely.
        degenerateOutputFailoverAttempted = true;
        const failover = selectedFailover
          ? { ...selectedFailover, reason_code: DEGENERATE_OUTPUT }
          : undefined;
        const alternateModel = failover ? resolveTargetModel(deps, failover) : undefined;

        if (failover && alternateModel && alternateModel.id !== targetModel.id) {
          console.warn(
            '[smart-router] degenerate output, failing over to alternate model',
            JSON.stringify({
              reason_code: DEGENERATE_OUTPUT,
              failed_model_id: targetModel.id,
              selected_model_id: alternateModel.id,
            }),
          );
          pendingFailoverInfo = {
            failedModelId: targetModel.id,
            alternateModelId: alternateModel.id,
            errorObj: {
              code: DEGENERATE_OUTPUT_ERROR_CODE,
              message: 'Model produced degenerate output',
            },
          };
          decision = failover;
          deps.onRoutingDecision?.(decision);
          targetModel = alternateModel;
          continue;
        }

        decision = { ...decision, reason_code: DEGENERATE_OUTPUT };
        deps.onRoutingDecision?.(decision);
        emitDegradedFailure(
          outer,
          targetModel,
          targetModel.id,
          DEGENERATE_OUTPUT,
          'Model produced degenerate output; no failover model available',
        );
        return;
      }

      if (
        result.failed &&
        result.finalMessage &&
        isGeminiThoughtSignatureAssistantError(result.finalMessage)
      ) {
        // SP-233 residual safety net: a thought_signature 400 that survived
        // repair/guard means the session replay state is incompatible with
        // Gemini — fail over ONCE to a non-Google fleet member so the agent
        // loop continues. Never counted as provider infra failure; never
        // Gemini↔Gemini.
        if (!geminiReplayFailoverAttempted) {
          geminiReplayFailoverAttempted = true;
          if (!failedModelIds.includes(targetModel.id)) {
            failedModelIds.push(targetModel.id);
          }
          const nonGoogleFleet = effectiveFleet.filter(
            (profile) => !isGoogleGeminiProfile(profile),
          );
          const replayFailover =
            nonGoogleFleet.length > 0
              ? deps.router.dispatch.selectFailover(
                  decision,
                  failedModelIds,
                  nonGoogleFleet,
                )
              : undefined;
          const failover = replayFailover
            ? { ...replayFailover, reason_code: GEMINI_REPLAY_INCOMPATIBLE }
            : undefined;
          const alternateModel = failover ? resolveTargetModel(deps, failover) : undefined;

          if (failover && alternateModel && alternateModel.id !== targetModel.id) {
            console.warn(
              '[smart-router] gemini replay incompatible, failing over to non-Google model',
              alternateModel.id,
            );
            if (isRoutingLogEnabled()) {
              console.warn(
                '[smart-router] routing decision',
                JSON.stringify({
                  reason_code: GEMINI_REPLAY_INCOMPATIBLE,
                  failed_model_id: targetModel.id,
                  selected_model_id: alternateModel.id,
                }),
              );
            }
            pendingFailoverInfo = {
              failedModelId: targetModel.id,
              alternateModelId: alternateModel.id,
              errorObj: resolveFailoverProviderError(result.finalMessage),
            };
            decision = failover;
            deps.onRoutingDecision?.(decision);
            targetModel = alternateModel;
            continue;
          }
        }
        // No non-Google candidate (or one-shot already used): actionable
        // terminal guidance — never a silent loop.
        commitPipedTerminal(result, { sanitizeErrors: true });
        return;
      }

      if (result.failed && result.finalMessage) {
        const providerError = resolveFailoverProviderError(result.finalMessage);
        const failedProfile = findFleetProfile(effectiveFleet, targetModel.id);
        // Subscription quota errors leave the whole provider, before the
        // request-caused check: another model on the same exhausted quota
        // would fail the same way.
        const quotaError = deps.quotaFailure?.classify(
          result.finalMessage.errorMessage,
          failedProfile?.provider ?? targetModel.provider,
          new Date(),
        );
        if (quotaError && deps.quotaFailure) {
          const alternate = selectQuotaFailover(
            deps,
            deps.quotaFailure,
            quotaError,
            decision,
            targetModel,
            failedModelIds,
            effectiveFleet,
          );
          if (!alternate) {
            commitPipedTerminal(result, { sanitizeErrors: true });
            return;
          }
          pendingFailoverInfo = {
            failedModelId: targetModel.id,
            alternateModelId: alternate.model.id,
            errorObj: providerError ?? { message: 'subscription quota error' },
          };
          decision = alternate.decision;
          targetModel = alternate.model;
          deps.onRoutingDecision?.(decision);
          continue;
        }
        if (providerError) {
          const currentTargetModelId = targetModel.id;
          if (
            failedAttempts.some(
              (attempt) =>
                attempt.modelId !== currentTargetModelId &&
                isSameRequestCaused4xx(providerError, attempt.error),
            )
          ) {
            // The same status on a distinct alternate points to the request,
            // not either model. Undo all non-infra counts from this request.
            deps.router.dispatch.recordRequestCausedFailure(decision.request_id);
            console.warn(
              '[smart-router] matching alternate 4xx, treating failure as request-caused',
              JSON.stringify({
                request_id: request.request_id,
                status_code: providerError.statusCode,
              }),
            );
            commitPipedTerminal(result, { sanitizeErrors: true });
            return;
          }
          failedAttempts.push({ modelId: currentTargetModelId, error: providerError });
        }
        if (
          providerError &&
          shouldFailoverOnProviderError(providerError, failedProfile)
        ) {
          if (!failedModelIds.includes(targetModel.id)) {
            failedModelIds.push(targetModel.id);
          }
          const failover = deps.router.dispatch.selectFailover(
            decision,
            failedModelIds,
            effectiveFleet,
          );
          if (!failover) {
            commitPipedTerminal(result, { sanitizeErrors: true });
            return;
          }

          const alternateModel = resolveTargetModel(deps, failover);
          if (!alternateModel || alternateModel.id === targetModel.id) {
            commitPipedTerminal(result, { sanitizeErrors: true });
            return;
          }

          console.warn(
            failover.reason_code === 'model_repeated_failure'
              ? '[smart-router] repeated model failure, failing over to alternate model'
              : '[smart-router] infra error, failing over to alternate model',
            alternateModel.id,
          );
          // Discard held terminal from the failed attempt — do not forward to outer.
          pendingFailoverInfo = {
            failedModelId: targetModel.id,
            alternateModelId: alternateModel.id,
            errorObj: providerError,
          };
          decision = failover;
          targetModel = alternateModel;
          deps.onRoutingDecision?.(decision);
          continue;
        }
      }

      commitPipedTerminal(result, {
        sanitizeErrors: result.failed,
        contextWindow: targetModel.contextWindow,
      });
      return;
    } catch (error) {
      if (isAbortError(error, options)) {
        // SP-226: telemetry for phase-boundary aborts (previously silent).
        if (isRoutingLogEnabled()) {
          console.warn(
            '[smart-router] delegation aborted',
            JSON.stringify({
              reason_code: DELEGATION_ABORTED,
              model_id: targetModel.id,
            }),
          );
        }
        const abortMessage = createErrorMessage(targetModel, options, error);
        outer.push({ type: 'error', reason: 'aborted', error: abortMessage });
        outer.end(abortMessage);
        return;
      }

      deps.router.dispatch.recordOutcome(targetModel.id, { code: 'STREAM_DELEGATION_ERROR' });

      if (!failedModelIds.includes(targetModel.id)) {
        failedModelIds.push(targetModel.id);
      }
      const failedLogin = excludeFailedLoginProvider(
        deps,
        error,
        targetModel,
        failedModelIds,
        effectiveFleet,
      );
      if (failedLogin !== undefined) {
        failedLoginProviders.add(failedLogin);
      }

      const failover = deps.router.dispatch.selectFailover(
        decision,
        failedModelIds,
        effectiveFleet,
      );
      const alternateModel = failover ? resolveTargetModel(deps, failover) : undefined;

      if (failover && alternateModel && alternateModel.id !== targetModel.id) {
        console.warn(
          '[smart-router] stream delegation failed, failing over',
          error instanceof Error ? error.message : String(error),
        );
        pendingFailoverInfo = {
          failedModelId: targetModel.id,
          alternateModelId: alternateModel.id,
          errorObj: { message: error instanceof Error ? error.message : String(error) },
        };
        decision = failover;
        targetModel = alternateModel;
        continue;
      }

      const fallbackModel = resolveFallbackModel(
        deps,
        failedLoginProviders.size > 0
          ? effectiveFleet.filter((p) => !failedLoginProviders.has(p.provider))
          : effectiveFleet,
      );
      if (!fallbackModel || fallbackModel.id === targetModel.id) {
        // SP-226 fail-open: fleet/failover exhausted and no distinct safe
        // default — degrade instead of throwing to the host.
        emitDegradedFailure(
          outer,
          targetModel,
          decision.selected_model_id,
          FAILOVER_EXHAUSTED,
          error instanceof Error ? error.message : String(error),
        );
        return;
      }

      console.warn(
        '[smart-router] stream delegation failed, using safe cloud default',
        error instanceof Error ? error.message : String(error),
      );
      pendingFailoverInfo = {
        failedModelId: targetModel.id,
        alternateModelId: fallbackModel.id,
        errorObj: { message: error instanceof Error ? error.message : String(error) },
      };

      const failoverNotice = pendingFailoverInfo;
      pendingFailoverInfo = undefined;
      const fallbackResult = await delegateWithOutcome(
        fallbackModel,
        context,
        deps,
        options,
        sessionId,
        undefined,
        {
          outer,
          ...(failoverNotice !== undefined ? { failoverNotice } : {}),
          contextWindow: fallbackModel.contextWindow,
        },
        decision.request_id,
      );
      if (isPipedResult(fallbackResult)) {
        commitPipedTerminal(fallbackResult);
      } else {
        flushDelegatedEvents(outer, fallbackResult.events, {
          contextWindow: fallbackModel.contextWindow,
        });
      }
      return;
    }
  }
}
