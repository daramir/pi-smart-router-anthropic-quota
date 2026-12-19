/**
 * Opt-in routing features for the smart-router extension.
 *
 * Built once at extension load: the quota snapshot reader, the in-process
 * lock hints and the port that merges them, with the reader re-read on the
 * feed's `updated` event. Constructing them does no I/O.
 *
 * At `session_start` (the first point with `cwd` and project trust) the user
 * config is loaded and `composeRoutingFeatures` maps it onto
 * `runtime.routingFeatures`. With no config file this is the inert result
 * (`requestView === null`), so routing is unchanged.
 */

import { join } from 'node:path';

import {
  CompositeQuotaSnapshotPort,
  InProcessQuotaHints,
  QUOTA_EVENTS,
  QUOTA_SNAPSHOT_FILE,
  SnapshotFileReader,
  bindQuotaReaderEvents,
  composeRoutingFeatures,
  loadUserConfig,
  userConfigFingerprint,
  type QuotaEventBus,
  type QuotaFailurePolicy,
  type QuotaSnapshotPort,
} from '../../../src/index.js';

import type { QuotaFailureHandling, SmartRouterRuntime, UserConfigWatch } from './types.js';

export interface RoutingFeaturesDeps {
  readonly getAgentDir: () => string;
  /**
   * `pi.events`; when absent the reader still notices file changes by stat,
   * and lock hints stay in this process.
   */
  readonly events?: (QuotaEventBus & { emit?(channel: string, data: unknown): void }) | undefined;
  /** Diagnostics that are not user-facing; defaults to `console.warn`. */
  readonly log?: ((message: string) => void) | undefined;
}

export interface SessionConfigContext {
  readonly cwd: string;
  isProjectTrusted(): boolean;
}

export interface RoutingFeaturesBinding {
  readonly quotaSnapshot: QuotaSnapshotPort;
  readonly quotaHints: InProcessQuotaHints;
  /**
   * Load the user config for this session and compose the features onto
   * `runtime`. Returns the composition warnings to show the user. Never throws.
   * Also sets `runtime.userConfigWatch`, so an edit to a config file is
   * picked up before the next routed turn.
   */
  loadForSession(runtime: SmartRouterRuntime, ctx: SessionConfigContext): readonly string[];
}

export function createRoutingFeaturesBinding(deps: RoutingFeaturesDeps): RoutingFeaturesBinding {
  const log = deps.log ?? ((message: string) => console.warn(message));

  const reader = new SnapshotFileReader({
    filePath: join(deps.getAgentDir(), 'state', QUOTA_SNAPSHOT_FILE),
    onInvalid: (reason) => log(`[smart-router] quota snapshot ignored: ${reason}`),
  });
  const quotaHints = new InProcessQuotaHints();
  const quotaSnapshot = new CompositeQuotaSnapshotPort(reader, quotaHints);
  if (deps.events) bindQuotaReaderEvents(deps.events, reader);

  // The pipeline reports a duplicate on every request; log each id once.
  const duplicateIds = new Set<string>();
  const onDuplicateModelId = (modelId: string) => {
    if (duplicateIds.has(modelId)) return;
    duplicateIds.add(modelId);
    log(`[smart-router] duplicate model id in fleet, pricing the first: ${modelId}`);
  };

  // Process-wide, like the hints: one warning per provider.
  const unshapedWarned = new Set<string>();
  const authWarned = new Set<string>();
  const quotaFailureHandling = (runtime: SmartRouterRuntime): QuotaFailureHandling | null => {
    const policy = runtime.routingFeatures?.quotaFailure;
    if (!policy) return null;
    return createQuotaFailureHandling({
      policy,
      hints: quotaHints,
      events: deps.events,
      log,
      notify: (message) => runtime.streamDeps.notify?.(message, 'warning'),
      unshapedWarned,
      authWarned,
    });
  };

  const loadConfig = (
    runtime: SmartRouterRuntime,
    files: Parameters<typeof loadUserConfig>[0],
  ): { readonly loader: readonly string[]; readonly features: readonly string[] } => {
    try {
      const loaded = loadUserConfig(files);
      const features = composeRoutingFeatures(loaded.config, {
        catalog: () => runtime.priceCatalog,
        quotaSnapshot,
        onDuplicateModelId,
      });
      runtime.userConfig = loaded.config;
      runtime.userConfigSources = loaded.sources;
      runtime.routingFeatures = features;
      runtime.streamDeps.requestView = features.requestView;
      runtime.streamDeps.tierSelectionPorts = features.tierSelectionPorts;
      runtime.streamDeps.quotaFailure = quotaFailureHandling(runtime);
      return { loader: loaded.warnings, features: features.warnings };
    } catch (error) {
      disableFeatures(runtime, error);
      return { loader: [], features: [] };
    }
  };

  /** Fail open to upstream routing; a config problem must not break the session. */
  const disableFeatures = (runtime: SmartRouterRuntime, error: unknown): void => {
    runtime.userConfig = null;
    runtime.userConfigSources = [];
    runtime.routingFeatures = composeRoutingFeatures(null);
    runtime.streamDeps.requestView = null;
    runtime.streamDeps.tierSelectionPorts = {};
    runtime.streamDeps.quotaFailure = null;
    log(`[smart-router] routing features disabled: ${error instanceof Error ? error.name : 'error'}`);
  };

  return {
    quotaSnapshot,
    quotaHints,
    loadForSession(runtime, ctx) {
      let files: Parameters<typeof loadUserConfig>[0];
      try {
        // Read once per session: pi rejects calls on a context it has replaced.
        files = { agentDir: deps.getAgentDir(), cwd: ctx.cwd, trusted: ctx.isProjectTrusted() };
      } catch (error) {
        delete runtime.userConfigWatch;
        disableFeatures(runtime, error);
        return [];
      }
      const watch: UserConfigWatch = {
        current: () => userConfigFingerprint(files),
        // Taken before the read, so a write during the load is seen next turn.
        loaded: userConfigFingerprint(files),
        reload: () => {
          runtime.userConfigWatch = { ...watch, loaded: userConfigFingerprint(files) };
          const warnings = loadConfig(runtime, files);
          return [...warnings.loader, ...warnings.features];
        },
      };
      runtime.userConfigWatch = watch;
      // The quota feed shows the loader's own warnings at session start.
      return loadConfig(runtime, files).features;
    },
  };
}

export interface QuotaFailureHandlingDeps {
  readonly policy: QuotaFailurePolicy;
  readonly hints: Pick<InProcessQuotaHints, 'set'>;
  readonly events?: { emit?(channel: string, data: unknown): void } | undefined;
  readonly log: (message: string) => void;
  readonly notify: (message: string) => void;
  /** Providers already warned about; share it to warn once per process. */
  readonly unshapedWarned?: Set<string> | undefined;
  /** Providers already warned about an expired login; share it likewise. */
  readonly authWarned?: Set<string> | undefined;
}

/** The quota policy plus its side effects: in-process hint, feed event, one warning. */
export function createQuotaFailureHandling(deps: QuotaFailureHandlingDeps): QuotaFailureHandling {
  const warned = deps.unshapedWarned ?? new Set<string>();
  const authWarned = deps.authWarned ?? new Set<string>();
  return {
    classify: (errorMessage, provider, now) => deps.policy.classify(errorMessage, provider, now),
    classifyThrown: (error, provider) => deps.policy.classifyThrown(error, provider),
    // Not a quota state: no hint, no feed event (the feed has its own `unauthorized`).
    authExpired: (provider) => {
      if (authWarned.has(provider)) return;
      authWarned.add(provider);
      deps.log(`[smart-router] ${provider} login expired; run /login ${provider}. Skipping ${provider} meanwhile`);
      deps.notify(`smart-router: ${provider} login expired; run /login ${provider}`);
    },
    lock: (provider, until) => deps.hints.set(provider, until),
    announce: (provider, until) =>
      deps.events?.emit?.(QUOTA_EVENTS.lockHint, { provider, until: until.toISOString() }),
    unshaped: (provider) => {
      if (warned.has(provider)) return;
      warned.add(provider);
      deps.log(`[smart-router] ${provider} was billed as extra usage and refused; skipping it this turn`);
      deps.notify(
        `smart-router: ${provider} is not covered by the subscription (out of extra usage); using another provider`,
      );
    },
  };
}
