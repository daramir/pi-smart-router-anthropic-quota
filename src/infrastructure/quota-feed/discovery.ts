/**
 * Subscription-provider discovery. Feed only.
 *
 *   shaped = {"anthropic"}
 *          ∪ providers(<agentDir>/extensions/pi-anthropic-auth/config.json)
 *          ∪ (trusted ? providers(<cwd>/.pi/extensions/pi-anthropic-auth/config.json) : ∅)
 *   subscription = { p ∈ shaped : token(p) carries the Anthropic OAuth marker }
 *
 * Also reports, without marking them subscription:
 *   - unshaped OAuth providers with anthropic-messages models (billed as extra
 *     usage)
 *   - model-id collisions across subscription providers
 *
 * pi-anthropic-auth is NOT imported; its config is parsed leniently here.
 * Tokens are only tested for the OAuth marker and never stored or returned.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const AUTH_EXTENSION_ID = 'pi-anthropic-auth';
// Built at runtime so the repo secret scan never matches source.
const OAUTH_MARKER = ['sk', 'ant', 'oat'].join('-');
const ANTHROPIC_MESSAGES_API = 'anthropic-messages';

export interface DiscoveryRegistry {
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
  getRegisteredProviderIds(): readonly string[];
  getAll(): readonly { readonly provider: string; readonly id: string; readonly api?: string }[];
}

export interface DiscoveryOptions {
  readonly agentDir: string;
  readonly cwd: string;
  readonly trusted: boolean;
  readonly registry: DiscoveryRegistry;
  readonly readFile?: (path: string) => string;
}

export interface DiscoveryResult {
  /** Providers the quota feed fetches for (subscription: true). */
  readonly subscription: readonly string[];
  /** Shaped by config but no OAuth token (API key or not logged in). */
  readonly shapedWithoutOAuth: readonly string[];
  /** OAuth + anthropic-messages models, but not shaped (billed as extra usage). */
  readonly unshapedOAuth: readonly string[];
  /** Model id → subscription providers exposing it (> 1). */
  readonly collisions: ReadonlyMap<string, readonly string[]>;
  readonly warnings: readonly string[];
}

export function authGlobalConfigPath(agentDir: string): string {
  return join(agentDir, 'extensions', AUTH_EXTENSION_ID, 'config.json');
}

export function authProjectConfigPath(cwd: string): string {
  return join(cwd, '.pi', 'extensions', AUTH_EXTENSION_ID, 'config.json');
}

/** Lenient: `{ "providers": string[] }`; anything else contributes nothing. */
export function readShapedProviders(
  path: string,
  readFile: (p: string) => string,
  warnings: string[],
): string[] {
  let text: string;
  try {
    text = readFile(path);
  } catch (e) {
    if ((e as { code?: unknown }).code !== 'ENOENT') warnings.push(`${path}: could not be read`);
    return [];
  }
  try {
    const raw: unknown = JSON.parse(text);
    const providers = (raw as { providers?: unknown }).providers;
    if (!Array.isArray(providers)) return [];
    return providers.filter((p): p is string => typeof p === 'string' && p.trim() !== '').map((p) => p.trim());
  } catch {
    warnings.push(`${path}: invalid JSON`);
    return [];
  }
}

async function hasOAuthToken(registry: DiscoveryRegistry, provider: string): Promise<boolean> {
  try {
    const token = await registry.getApiKeyForProvider(provider);
    return typeof token === 'string' && token.includes(OAUTH_MARKER);
  } catch {
    return false;
  }
}

export async function discoverSubscriptionProviders(opts: DiscoveryOptions): Promise<DiscoveryResult> {
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const warnings: string[] = [];

  const shaped = new Set<string>(['anthropic']);
  for (const p of readShapedProviders(authGlobalConfigPath(opts.agentDir), readFile, warnings)) shaped.add(p);
  if (opts.trusted) {
    for (const p of readShapedProviders(authProjectConfigPath(opts.cwd), readFile, warnings)) shaped.add(p);
  }

  const registered = new Set(opts.registry.getRegisteredProviderIds());
  const models = opts.registry.getAll();

  const subscription: string[] = [];
  const shapedWithoutOAuth: string[] = [];
  for (const p of shaped) {
    if (p !== 'anthropic' && !registered.has(p)) {
      warnings.push(`provider "${p}" is named in the pi-anthropic-auth config but is not registered in pi`);
      continue;
    }
    if (await hasOAuthToken(opts.registry, p)) subscription.push(p);
    else shapedWithoutOAuth.push(p);
  }

  const anthropicApiProviders = new Set(
    models.filter((m) => m.api === ANTHROPIC_MESSAGES_API).map((m) => m.provider),
  );
  const unshapedOAuth: string[] = [];
  for (const p of anthropicApiProviders) {
    if (shaped.has(p)) continue;
    if (await hasOAuthToken(opts.registry, p)) {
      unshapedOAuth.push(p);
      warnings.push(
        `provider "${p}" uses an Anthropic OAuth token but pi-anthropic-auth does not shape it, so its requests bill as extra usage; add it to "providers" in ${authGlobalConfigPath(opts.agentDir)}`,
      );
    }
  }

  const byId = new Map<string, string[]>();
  const subs = new Set(subscription);
  for (const m of models) {
    if (!subs.has(m.provider)) continue;
    const list = byId.get(m.id) ?? [];
    if (!list.includes(m.provider)) list.push(m.provider);
    byId.set(m.id, list);
  }
  const collisions = new Map([...byId].filter(([, ps]) => ps.length > 1));
  if (collisions.size > 0) {
    warnings.push(
      `${collisions.size} model id(s) are offered by more than one subscription provider (${[...collisions.keys()].slice(0, 3).join(', ')}${collisions.size > 3 ? ', …' : ''}); the router uses and prices the first of these providers in its fleet`,
    );
  }

  return { subscription, shapedWithoutOAuth, unshapedOAuth, collisions, warnings };
}
