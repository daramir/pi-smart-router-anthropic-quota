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
  QUOTA_SNAPSHOT_FILE,
  SnapshotFileReader,
  bindQuotaReaderEvents,
  composeRoutingFeatures,
  loadUserConfig,
  type QuotaEventBus,
  type QuotaSnapshotPort,
} from '../../../src/index.js';

import type { SmartRouterRuntime } from './types.js';

export interface RoutingFeaturesDeps {
  readonly getAgentDir: () => string;
  /** `pi.events`; when absent the reader still notices file changes by stat. */
  readonly events?: QuotaEventBus | undefined;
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

  return {
    quotaSnapshot,
    quotaHints,
    loadForSession(runtime, ctx) {
      try {
        const loaded = loadUserConfig({
          agentDir: deps.getAgentDir(),
          cwd: ctx.cwd,
          trusted: ctx.isProjectTrusted(),
        });
        runtime.userConfig = loaded.config;
        runtime.userConfigSources = loaded.sources;
        runtime.routingFeatures = composeRoutingFeatures(loaded.config, {
          catalog: () => runtime.priceCatalog,
          quotaSnapshot,
          onDuplicateModelId,
        });
        runtime.streamDeps.requestView = runtime.routingFeatures.requestView;
        return runtime.routingFeatures.warnings;
      } catch (error) {
        // Fail open to upstream routing; a config problem must not break the session.
        runtime.userConfig = null;
        runtime.userConfigSources = [];
        runtime.routingFeatures = composeRoutingFeatures(null);
        runtime.streamDeps.requestView = null;
        log(`[smart-router] routing features disabled: ${error instanceof Error ? error.name : 'error'}`);
        return [];
      }
    },
  };
}
