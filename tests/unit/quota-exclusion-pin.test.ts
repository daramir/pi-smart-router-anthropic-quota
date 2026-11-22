/**
 * A session pinned to a model that turns unhealthy must not keep using it.
 *
 * The quota view marks an over-quota subscription model `healthy: false`
 * (an `exclude` adjustment), so the pinner's existing health filter is the
 * only thing that stops a pinned session from retrying it. Each branch of
 * `SessionPinner.lookupPin` is driven twice: once with the pinned model
 * healthy (control: proves the branch is reached and would use the pin) and
 * once with it unhealthy (no lookup result may route to it, and the pin must
 * not survive the lookup).
 */
import { describe, expect, it } from 'vitest';

import { RouterPipeline } from '../../src/domain/pipeline/router-pipeline.js';
import { FlipFlopGuard } from '../../src/domain/pinning/flip-flop-guard.js';
import {
  FORCE_REJECTED_UNHEALTHY,
  PINNED_MODEL_UNHEALTHY,
  SessionPinner,
  type PinLookupResult,
} from '../../src/domain/pinning/session-pinner.js';
import type { ModelProfile, RoutingRequest } from '../../src/domain/types/index.js';
import { DEFAULT_SAAR_CONFIG } from '../../src/domain/types/schemas.js';
import { GatewayDispatch } from '../../src/infrastructure/gateway/gateway-dispatch.js';
import { MemoryStore } from '../../src/infrastructure/persistence/memory-store.js';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const SESSION = 'sess-1';
const PINNED = 'sonnet-sub';

function makeModel(
  overrides: Partial<ModelProfile> & { id: string; tier: ModelProfile['tier'] },
): ModelProfile {
  return {
    provider: 'anthropic-sub',
    capabilities: { reasoning: 0.5, code_gen: 0.5, tool_use: 0.5 },
    pricing: { fallback_cost_per_1m: 1.0 },
    ...overrides,
  };
}

function makeRequest(overrides?: Partial<RoutingRequest>): RoutingRequest {
  return {
    request_id: '00000000-0000-0000-0000-000000000001',
    session_id: SESSION,
    prompt_text: 'Hello world',
    ...overrides,
  };
}

/** Fleet with the pinned model at the given tier, plus healthy alternatives. */
function makeFleet(options: {
  pinnedHealthy: boolean;
  pinnedTier?: ModelProfile['tier'];
  sameTierAlternative?: boolean;
}): ModelProfile[] {
  const pinnedTier = options.pinnedTier ?? 'frontier-cloud';
  const fleet: ModelProfile[] = [
    makeModel({
      id: PINNED,
      tier: pinnedTier,
      pricing: { fallback_cost_per_1m: 15.0 },
      ...(options.pinnedHealthy ? {} : { healthy: false }),
    }),
    makeModel({
      id: 'haiku-sub',
      tier: 'economical-cloud',
      pricing: { fallback_cost_per_1m: 1.0 },
    }),
    makeModel({
      id: 'gpt-mini',
      tier: 'economical-cloud',
      provider: 'openai',
      pricing: { fallback_cost_per_1m: 0.5 },
    }),
  ];
  if (options.sameTierAlternative ?? true) {
    fleet.push(
      makeModel({
        id: pinnedTier === 'frontier-cloud' ? 'gpt-frontier' : 'gpt-econ-2',
        tier: pinnedTier,
        provider: 'openai',
        pricing: { fallback_cost_per_1m: 10.0 },
      }),
    );
  }
  return fleet;
}

function routedModelIds(result: PinLookupResult): string[] {
  const ids: string[] = [];
  if (result.action === 'use_pin' && result.pinnedModel) {
    ids.push(result.pinnedModel.id);
  }
  if (result.action === 'saar_route' && result.saarRouteModel) {
    ids.push(result.saarRouteModel.id);
  }
  if (result.action === 'sub_route' && result.subRouteModel) {
    ids.push(result.subRouteModel.id);
  }
  return ids;
}

/** No lookup result routes to the unhealthy pinned model. */
function expectNotRoutedToPinned(result: PinLookupResult): void {
  expect(routedModelIds(result)).not.toContain(PINNED);
  // The pinner never hands back the unhealthy profile as the session's model.
  if (result.pinnedModel) {
    expect(result.pinnedModel.healthy).not.toBe(false);
  }
}

/**
 * The session is no longer pinned to the unhealthy model, and (unless the
 * user moved it) the pinner reports the drop once with the generic reason.
 */
function expectPinDropped(pinner: SessionPinner, opts: { reported?: boolean } = {}): void {
  expect(pinner.getPin(SESSION)?.pinned_model_id).not.toBe(PINNED);
  expect(pinner.takePinBreak(SESSION)).toEqual(
    (opts.reported ?? true) ? { reason: PINNED_MODEL_UNHEALTHY, modelId: PINNED } : null,
  );
  expect(pinner.takePinBreak(SESSION)).toBeNull();
}

function pinnerWithPin(
  config?: ConstructorParameters<typeof SessionPinner>[0],
): SessionPinner {
  const pinner = new SessionPinner(config);
  pinner.recordPin(SESSION, PINNED, 'initial');
  return pinner;
}

// ─── SessionPinner branches ──────────────────────────────────────────────────

describe('pinned model turns unhealthy: SessionPinner.lookupPin', () => {
  describe('default path', () => {
    it('control: uses the healthy pin', () => {
      const pinner = pinnerWithPin();
      const result = pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: true }));
      expect(result.action).toBe('use_pin');
      expect(result.pinnedModel?.id).toBe(PINNED);
    });

    it('drops the unhealthy pin', () => {
      const pinner = pinnerWithPin();
      const result = pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: false }));
      expect(result.action).toBe('no_pin');
      expect(result.breakReason).toBe(PINNED_MODEL_UNHEALTHY);
      expectNotRoutedToPinned(result);
      expectPinDropped(pinner);
    });

    it('drops the pin when the model is missing from the fleet', () => {
      const pinner = pinnerWithPin();
      const fleet = makeFleet({ pinnedHealthy: true }).filter((m) => m.id !== PINNED);
      const result = pinner.lookupPin(makeRequest(), fleet);
      expect(result.action).toBe('no_pin');
      expectPinDropped(pinner);
    });
  });

  describe('pin-only fallback', () => {
    it('control: uses the healthy pin', () => {
      const pinner = pinnerWithPin({ pinOnlyFallback: true });
      const result = pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: true }));
      expect(result.action).toBe('use_pin');
      expect(result.pinnedModel?.id).toBe(PINNED);
    });

    it('drops the unhealthy pin', () => {
      const pinner = pinnerWithPin({ pinOnlyFallback: true });
      const result = pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: false }));
      expect(result.action).toBe('no_pin');
      expectNotRoutedToPinned(result);
      expectPinDropped(pinner);
    });
  });

  describe('flip-flop tier pin', () => {
    /** Guard with the frontier tier already pinned for the session. */
    function frontierPinnedGuard(): FlipFlopGuard {
      const guard = new FlipFlopGuard({ threshold: 1 });
      guard.observeTier(SESSION, 'economical-cloud');
      guard.observeTier(SESSION, 'frontier-cloud');
      expect(guard.isTierPinned(SESSION)).toBe('frontier-cloud');
      return guard;
    }

    it('control: uses the healthy pin in the pinned tier', () => {
      const pinner = pinnerWithPin({ flipFlopGuard: frontierPinnedGuard() });
      const result = pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: true }));
      expect(result.action).toBe('use_pin');
      expect(result.pinnedModel?.id).toBe(PINNED);
      expect(result.flipFlopReason).toBe('flip_flop_tier_pinned');
    });

    it('re-pins to a healthy model in the pinned tier', () => {
      const pinner = pinnerWithPin({ flipFlopGuard: frontierPinnedGuard() });
      const result = pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: false }));
      expect(result.action).toBe('use_pin');
      expect(result.pinnedModel?.id).toBe('gpt-frontier');
      expectNotRoutedToPinned(result);
      expectPinDropped(pinner);
    });

    it('drops the pin when the pinned tier has no healthy model', () => {
      const pinner = pinnerWithPin({ flipFlopGuard: frontierPinnedGuard() });
      const result = pinner.lookupPin(
        makeRequest(),
        makeFleet({ pinnedHealthy: false, sameTierAlternative: false }),
      );
      expect(result.action).toBe('no_pin');
      expectNotRoutedToPinned(result);
      expectPinDropped(pinner);
    });
  });

  describe('SAAR buffer window', () => {
    // Pinned in the economical tier; the candidate is a frontier upgrade.
    const request = makeRequest({ candidate_model_id: 'gpt-frontier' });
    const fleetOptions = { pinnedTier: 'economical-cloud' as const, sameTierAlternative: false };
    function fleetWith(pinnedHealthy: boolean): ModelProfile[] {
      return [
        ...makeFleet({ ...fleetOptions, pinnedHealthy }),
        makeModel({
          id: 'gpt-frontier',
          tier: 'frontier-cloud',
          provider: 'openai',
          pricing: { fallback_cost_per_1m: 10.0 },
        }),
      ];
    }

    it('control: routes the upgrade while keeping the healthy pin', () => {
      const pinner = pinnerWithPin({ saarConfig: DEFAULT_SAAR_CONFIG });
      const result = pinner.lookupPin(request, fleetWith(true));
      expect(result.action).toBe('saar_route');
      expect(result.saarReason).toBe('saar_buffer_active');
      expect(result.pinnedModel?.id).toBe(PINNED);
    });

    it('drops the unhealthy pin instead of reporting it as the session model', () => {
      const pinner = pinnerWithPin({ saarConfig: DEFAULT_SAAR_CONFIG });
      const result = pinner.lookupPin(request, fleetWith(false));
      expect(result.action).toBe('no_pin');
      expectNotRoutedToPinned(result);
      expectPinDropped(pinner);
    });
  });

  describe('SAAR hard lock', () => {
    const request = makeRequest({ candidate_model_id: 'gpt-frontier' });
    function hardLockedPinner(): SessionPinner {
      const pinner = pinnerWithPin({ saarConfig: DEFAULT_SAAR_CONFIG });
      for (let i = 0; i < DEFAULT_SAAR_CONFIG.planning_turn_buffer; i++) {
        pinner.recordSaarTurn(SESSION);
      }
      expect(pinner.getSaarState(SESSION)?.hard_lock).toBe(true);
      return pinner;
    }

    it('control: hard-locks to the healthy pin', () => {
      const pinner = hardLockedPinner();
      const result = pinner.lookupPin(request, makeFleet({ pinnedHealthy: true }));
      expect(result.action).toBe('use_pin');
      expect(result.saarReason).toBe('saar_hard_lock');
      expect(result.pinnedModel?.id).toBe(PINNED);
    });

    it('drops the unhealthy pin', () => {
      const pinner = hardLockedPinner();
      const result = pinner.lookupPin(request, makeFleet({ pinnedHealthy: false }));
      expect(result.action).toBe('no_pin');
      expectNotRoutedToPinned(result);
      expectPinDropped(pinner);
    });
  });

  describe('SAAR tier upgrade', () => {
    const request = makeRequest({
      candidate_model_id: 'gpt-frontier',
      turn_type: 'main_loop',
    });
    function hardLockedPinner(): SessionPinner {
      const pinner = pinnerWithPin({ saarConfig: DEFAULT_SAAR_CONFIG });
      for (let i = 0; i < DEFAULT_SAAR_CONFIG.planning_turn_buffer; i++) {
        pinner.recordSaarTurn(SESSION);
      }
      return pinner;
    }
    function fleetWith(pinnedHealthy: boolean): ModelProfile[] {
      return [
        ...makeFleet({
          pinnedHealthy,
          pinnedTier: 'economical-cloud',
          sameTierAlternative: false,
        }),
        makeModel({
          id: 'gpt-frontier',
          tier: 'frontier-cloud',
          provider: 'openai',
          pricing: { fallback_cost_per_1m: 10.0 },
        }),
      ];
    }

    it('control: upgrades the healthy pin', () => {
      const pinner = hardLockedPinner();
      const result = pinner.lookupPin(request, fleetWith(true));
      expect(result.action).toBe('use_pin');
      expect(result.saarReason).toBe('saar_tier_upgrade');
      expect(result.pinnedModel?.id).toBe('gpt-frontier');
    });

    it('drops the unhealthy pin', () => {
      const pinner = hardLockedPinner();
      const result = pinner.lookupPin(request, fleetWith(false));
      expectNotRoutedToPinned(result);
      expectPinDropped(pinner);
    });
  });

  describe('tool-result sub-route', () => {
    const request = makeRequest({ turn_type: 'tool_result', estimated_input_tokens: 50 });

    it('control: sub-routes to the cheap same-provider model, keeping the pin', () => {
      const pinner = pinnerWithPin();
      const result = pinner.lookupPin(request, makeFleet({ pinnedHealthy: true }));
      expect(result.action).toBe('sub_route');
      expect(result.subRouteModel?.id).toBe('haiku-sub');
      expect(pinner.getPin(SESSION)?.pinned_model_id).toBe(PINNED);
    });

    it('does not route to the unhealthy pinned model', () => {
      const pinner = pinnerWithPin();
      const result = pinner.lookupPin(request, makeFleet({ pinnedHealthy: false }));
      expect(routedModelIds(result)).not.toContain(PINNED);
    });

    it('drops the unhealthy pin', () => {
      const pinner = pinnerWithPin();
      const result = pinner.lookupPin(request, makeFleet({ pinnedHealthy: false }));
      expect(result.action).toBe('no_pin');
      expectNotRoutedToPinned(result);
      expectPinDropped(pinner);
    });
  });

  describe('break rules see an unhealthy pin as absent', () => {
    it('context overflow does not inspect the unhealthy model; the pin is still dropped', () => {
      const pinner = pinnerWithPin();
      const fleet = makeFleet({ pinnedHealthy: false }).map((m) =>
        m.id === PINNED ? { ...m, limits: { max_input_tokens: 1000 } } : m,
      );
      const result = pinner.lookupPin(makeRequest({ estimated_input_tokens: 5000 }), fleet);
      expect(result.action).toBe('no_pin');
      expectPinDropped(pinner);
    });

    it('cache economics does not inspect the unhealthy model; the pin is still dropped', () => {
      const pinner = pinnerWithPin();
      const result = pinner.lookupPin(
        makeRequest({ candidate_model_id: 'gpt-frontier', estimated_input_tokens: 200_000 }),
        makeFleet({ pinnedHealthy: false }),
      );
      expect(result.action).toBe('no_pin');
      expectPinDropped(pinner);
    });
  });

  describe('force override', () => {
    it('control: honors a force to the healthy pinned model', () => {
      const pinner = pinnerWithPin();
      const result = pinner.lookupPin(
        makeRequest({ force_model_id: PINNED }),
        makeFleet({ pinnedHealthy: true }),
      );
      expect(result.action).toBe('use_pin');
      expect(result.pinnedModel?.id).toBe(PINNED);
    });

    it('rejects a force to the unhealthy pinned model, then drops the pin on the next turn', () => {
      const pinner = pinnerWithPin();
      const fleet = makeFleet({ pinnedHealthy: false });

      const forced = pinner.lookupPin(makeRequest({ force_model_id: PINNED }), fleet);
      expect(forced.action).toBe('force_rejected');
      expect(forced.forceRejectionReason).toBe(FORCE_REJECTED_UNHEALTHY);
      expectNotRoutedToPinned(forced);

      const next = pinner.lookupPin(makeRequest(), fleet);
      expect(next.action).toBe('no_pin');
      expectPinDropped(pinner);
    });

    it('a force to another model moves the pin off the unhealthy one', () => {
      const pinner = pinnerWithPin();
      const result = pinner.lookupPin(
        makeRequest({ force_model_id: 'gpt-frontier' }),
        makeFleet({ pinnedHealthy: false }),
      );
      expect(result.action).toBe('use_pin');
      expect(result.pinnedModel?.id).toBe('gpt-frontier');
      // The user moved the pin; the pinner did not drop it.
      expectPinDropped(pinner, { reported: false });
    });
  });

  describe('pin restored after a restart', () => {
    async function restoredPinner(): Promise<{ pinner: SessionPinner; store: MemoryStore }> {
      const store = new MemoryStore();
      const writer = new SessionPinner({ store });
      writer.recordPin(SESSION, PINNED, 'initial');
      expect((await store.getSessionPin(SESSION))?.pinned_model_id).toBe(PINNED);

      const pinner = new SessionPinner({ store });
      await pinner.restoreSessionPin(SESSION);
      expect(pinner.getPin(SESSION)?.pinned_model_id).toBe(PINNED);
      return { pinner, store };
    }

    it('control: uses the restored healthy pin', async () => {
      const { pinner } = await restoredPinner();
      const result = pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: true }));
      expect(result.action).toBe('use_pin');
      expect(result.pinnedModel?.id).toBe(PINNED);
    });

    it('drops the restored unhealthy pin, in memory and in the store', async () => {
      const { pinner, store } = await restoredPinner();
      const result = pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: false }));
      expect(result.action).toBe('no_pin');
      expectPinDropped(pinner);
      expect(await store.getSessionPin(SESSION)).toBeNull();
    });
  });
});

// ─── Reporting a dropped pin ─────────────────────────────────────────────────

describe('SessionPinner.takePinBreak', () => {
  it('control: nothing is reported while the pin is used', () => {
    const pinner = pinnerWithPin();
    pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: true }));
    expect(pinner.takePinBreak(SESSION)).toBeNull();
  });

  it('an untaken report is cleared by the next lookup of the session', () => {
    const pinner = pinnerWithPin();
    pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: false }));
    pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: true }));
    expect(pinner.takePinBreak(SESSION)).toBeNull();
  });

  it('reports are per session', () => {
    const pinner = pinnerWithPin();
    pinner.recordPin('other', PINNED, 'initial');
    pinner.lookupPin(makeRequest(), makeFleet({ pinnedHealthy: false }));
    pinner.lookupPin(makeRequest({ session_id: 'other' }), makeFleet({ pinnedHealthy: true }));
    expect(pinner.takePinBreak('other')).toBeNull();
    expect(pinner.takePinBreak(SESSION)?.reason).toBe(PINNED_MODEL_UNHEALTHY);
  });

  it('break rules report their own reason', () => {
    const pinner = pinnerWithPin();
    const result = pinner.lookupPin(
      makeRequest({ compaction_flag: true }),
      makeFleet({ pinnedHealthy: false }),
    );
    expect(result).toEqual({ action: 'break', breakReason: 'compaction' });
    expect(pinner.takePinBreak(SESSION)).toEqual({ reason: 'compaction', modelId: PINNED });
  });
});

// ─── The pinner sees the dispatched fleet, not the construction fleet ─────────

describe('pinned model turns unhealthy: the session-pin stage sees the routed fleet', () => {
  const constructionFleet = makeFleet({ pinnedHealthy: true });
  const viewFleet = makeFleet({ pinnedHealthy: false });

  it('control: RouterPipeline.route with the construction fleet uses the pin', async () => {
    const pinner = pinnerWithPin();
    const pipeline = new RouterPipeline(constructionFleet, { sessionPinner: pinner });
    const decision = await pipeline.route(makeRequest());
    expect(decision.stage).toBe('session_pin');
    expect(decision.selected_model_id).toBe(PINNED);
  });

  it('RouterPipeline.route with a fleet override drops the pin it marks unhealthy', async () => {
    const pinner = pinnerWithPin();
    const pipeline = new RouterPipeline(constructionFleet, { sessionPinner: pinner });
    const decision = await pipeline.route(makeRequest(), viewFleet);
    expect(decision.selected_model_id).not.toBe(PINNED);
    expectPinDropped(pinner);
  });

  it('GatewayDispatch.dispatch passes effectiveFleet through to the pinner', async () => {
    const pinner = pinnerWithPin();
    const gateway = new GatewayDispatch(constructionFleet, { sessionPinner: pinner });
    const decision = await gateway.dispatch(makeRequest(), { effectiveFleet: viewFleet });
    expect(decision.selected_model_id).not.toBe(PINNED);
    expectPinDropped(pinner);
  });

  it('control: GatewayDispatch.dispatch without effectiveFleet uses the pin', async () => {
    const pinner = pinnerWithPin();
    const gateway = new GatewayDispatch(constructionFleet, { sessionPinner: pinner });
    const decision = await gateway.dispatch(makeRequest());
    expect(decision.selected_model_id).toBe(PINNED);
  });
});
