/**
 * Anthropic quota feed extension runtime.
 *
 * Opt-in: unless `anthropic_quota.enabled` is true in the smart-router
 * user config, every handler returns immediately and nothing touches the
 * network. `/anthropic-quota status` then prints "disabled".
 *
 * The config needs `cwd` and project trust, so it is read at `session_start`.
 * Handlers are therefore registered at load time but are inert while disabled.
 *
 * Event → feed mapping:
 *   session_start      load config, discover providers, background bootstrap check
 *   model_select       re-discover providers
 *   before_agent_start count user prompts; await a due fetch ≤ await_on_prompt_ms
 *   turn_end           count assistant turns; background check
 *   session_shutdown   abort in-flight fetch
 *   pi.events lock-hint → persist rate_limited + backoff (no HTTP)
 * Emits `anthropic-quota:updated` after every write.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';

import {
  QUOTA_EVENTS,
  QuotaFeed,
  SnapshotStore,
  discoverSubscriptionProviders,
  globalUserConfigPath,
  loadUserConfig,
  type AnthropicQuotaUserConfig,
  type CheckMode,
  type DiscoveryResult,
  type UsageResult,
} from '../../../src/index.js';
import { formatProviderStatus } from './format.js';

export const COMMAND = 'anthropic-quota';
export const EVENT_UPDATED = QUOTA_EVENTS.updated;
export const EVENT_LOCK_HINT = QUOTA_EVENTS.lockHint;
const SHUTDOWN_DRAIN_MS = 1000;

export interface QuotaExtensionDeps {
  readonly getAgentDir: () => string;
  readonly now?: () => Date;
  /** Test seam; defaults to the real client. */
  readonly fetchUsage?: (token: string, opts: { signal?: AbortSignal; now?: () => Date }) => Promise<UsageResult>;
  readonly writerVersion?: string;
}

interface Active {
  readonly cfg: AnthropicQuotaUserConfig;
  readonly feed: QuotaFeed;
  readonly stateDir: string;
  discovery: DiscoveryResult;
}

export interface QuotaExtensionState {
  loaded: boolean;
  configWarnings: readonly string[];
  active: Active | null;
}

function readWriterVersion(): string {
  try {
    const pkgUrl = new URL('../../../package.json', import.meta.url);
    const pkg = JSON.parse(readFileSync(pkgUrl, 'utf8')) as { version?: string };
    return pkg.version ?? 'dev';
  } catch {
    return 'dev';
  }
}

export function registerAnthropicQuotaExtension(pi: ExtensionAPI, deps: QuotaExtensionDeps): QuotaExtensionState {
  const now = deps.now ?? (() => new Date());
  const state: QuotaExtensionState = { loaded: false, configWarnings: [], active: null };

  const notify = (ctx: ExtensionContext, message: string, type: 'info' | 'warning' | 'error' = 'info') => {
    if (ctx.hasUI) ctx.ui.notify(message, type);
  };

  const discover = async (ctx: ExtensionContext): Promise<DiscoveryResult> =>
    discoverSubscriptionProviders({
      agentDir: deps.getAgentDir(),
      cwd: ctx.cwd,
      trusted: ctx.isProjectTrusted(),
      registry: ctx.modelRegistry,
    });

  const runInBackground = (p: Promise<unknown>) => {
    p.catch((err: unknown) => {
      // Never surface details that could include paths with identifiers; one line is enough.
      console.error(`[anthropic-quota] background check failed: ${err instanceof Error ? err.name : 'error'}`);
    });
  };

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  pi.on('session_start', async (_event, ctx) => {
    const agentDir = deps.getAgentDir();
    const loaded = loadUserConfig({ agentDir, cwd: ctx.cwd, trusted: ctx.isProjectTrusted() });
    state.loaded = true;
    state.configWarnings = loaded.warnings;
    for (const w of loaded.warnings) notify(ctx, `smart-router config: ${w}`, 'warning');

    state.active?.feed.abort();
    state.active = null;
    const cfg = loaded.config?.anthropic_quota;
    if (!cfg?.enabled) return;

    const discovery = await discover(ctx);
    const stateDir = join(agentDir, 'state');
    const store = new SnapshotStore({
      stateDir,
      writer: `pi-smart-router-anthropic-quota@${deps.writerVersion ?? readWriterVersion()}`,
      now,
    });
    const feed = new QuotaFeed(
      {
        store,
        poll: cfg.poll,
        now,
        getToken: (p) => ctx.modelRegistry.getApiKeyForProvider(p),
        ...(deps.fetchUsage ? { fetchUsage: deps.fetchUsage } : {}),
        onUpdated: (provider) => pi.events.emit(EVENT_UPDATED, { provider }),
      },
      discovery.subscription,
    );
    state.active = { cfg, feed, stateDir, discovery };
    for (const w of discovery.warnings) notify(ctx, `anthropic-quota: ${w}`, 'warning');

    runInBackground(feed.checkAll('bootstrap'));
  });

  pi.on('model_select', async (_event, ctx) => {
    const active = state.active;
    if (!active) return;
    active.discovery = await discover(ctx);
    active.feed.setProviders(active.discovery.subscription);
  });

  pi.on('before_agent_start', async (event) => {
    const active = state.active;
    if (!active) return;
    active.feed.noteBeforeAgentStart(event.messageType === 'user' ? 'user' : 'custom');
    // Awaited (bounded) so this prompt's first routing sees fresh data. Never
    // calls pi.sendMessage here: the session is busy while handlers run.
    await active.feed.checkAllWithDeadline('activity', active.cfg.poll.await_on_prompt_ms);
  });

  pi.on('turn_end', async () => {
    const active = state.active;
    if (!active) return;
    active.feed.noteTurnEnd();
    runInBackground(active.feed.checkAll('activity'));
  });

  pi.on('session_shutdown', async () => {
    const active = state.active;
    if (!active) return;
    active.feed.abort();
    await Promise.race([active.feed.drain(), new Promise((r) => setTimeout(r, SHUTDOWN_DRAIN_MS))]);
  });

  // ─── Router observations over pi.events ──────────────────────────────────

  pi.events.on(EVENT_LOCK_HINT, (data: unknown) => {
    const active = state.active;
    if (!active || typeof data !== 'object' || data === null) return;
    const { provider, until } = data as { provider?: unknown; until?: unknown };
    if (typeof provider !== 'string' || !active.feed.getProviders().includes(provider)) return;
    const untilDate = typeof until === 'string' || typeof until === 'number' ? new Date(until) : null;
    if (!untilDate || !Number.isFinite(untilDate.getTime())) return;
    runInBackground(active.feed.recordLockHint(provider, untilDate));
  });

  // ─── Command ─────────────────────────────────────────────────────────────

  pi.registerCommand(COMMAND, {
    description: 'Anthropic subscription quota feed: status | refresh [--force]',
    getArgumentCompletions: (prefix) =>
      ['status', 'refresh', 'refresh --force']
        .filter((v) => v.startsWith(prefix.trim()))
        .map((v) => ({ value: v, label: v })),
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const sub = parts[0] ?? 'status';
      const force = parts.includes('--force');

      if (sub !== 'status' && sub !== 'refresh') {
        ctx.ui.notify(`Usage: /${COMMAND} status | refresh [--force]`, 'error');
        return;
      }

      const active = state.active;
      if (!active) {
        const where = globalUserConfigPath(deps.getAgentDir());
        const extra = state.configWarnings.length ? `\nconfig warnings:\n  ${state.configWarnings.join('\n  ')}` : '';
        ctx.ui.notify(
          `anthropic-quota: disabled. To opt in, set "anthropic_quota": { "enabled": true } in ${where} and start a new session.${extra}`,
          'info',
        );
        return;
      }

      if (sub === 'refresh') {
        const mode: CheckMode = force ? 'force' : 'refresh';
        if (force) ctx.ui.notify('anthropic-quota: --force ignores the 5-minute floor and backoff', 'warning');
        const outcomes = await active.feed.checkAll(mode);
        const summary = outcomes
          .map((o) =>
            o.fetched
              ? `${o.provider}: ${o.ok ? 'fetched' : `failed (${o.errorKind ?? 'error'})`}`
              : `${o.provider}: skipped (${o.reason})`,
          )
          .join(' · ');
        ctx.ui.notify(`anthropic-quota refresh: ${summary || 'no subscription providers'}`, 'info');
      }

      ctx.ui.notify(await formatStatus(active, now()), 'info');
    },
  });

  return state;
}

export async function formatStatus(active: Active, now: Date): Promise<string> {
  const lines = [`anthropic-quota: enabled · snapshot ${join(active.stateDir, 'anthropic-quota.json')}`];
  const providers = active.feed.getProviders();
  if (providers.length === 0) {
    lines.push('no subscription providers found: log in with /login (Anthropic Pro/Max) so `anthropic` has an OAuth token');
  }
  for (const p of providers) {
    lines.push(...formatProviderStatus(await active.feed.status(p), active.cfg, now));
  }
  const d = active.discovery;
  if (d.shapedWithoutOAuth.length) lines.push(`not subscription (no OAuth token): ${d.shapedWithoutOAuth.join(', ')}`);
  for (const w of d.warnings) lines.push(`warning: ${w}`);
  return lines.join('\n');
}
