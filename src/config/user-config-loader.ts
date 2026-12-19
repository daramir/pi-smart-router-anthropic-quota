/**
 * User config loader.
 *
 *   global : <agentDir>/extensions/smart-router/config.json
 *   project: <cwd>/.pi/extensions/smart-router/config.json   (only if trusted)
 *
 * Merge: `model_overrides` concatenated (global first); every other section
 * deep-merged per key with project winning; arrays are replaced, not merged.
 * Each layer is validated on its own (strict), so a faulty layer is reported
 * and ignored while the other still applies. Never throws.
 */

import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { UserConfigSchema, type UserConfig } from '../domain/types/user-config.js';

export const USER_CONFIG_DIR = 'smart-router';
export const USER_CONFIG_FILE = 'config.json';

export function globalUserConfigPath(agentDir: string): string {
  return join(agentDir, 'extensions', USER_CONFIG_DIR, USER_CONFIG_FILE);
}

export function projectUserConfigPath(cwd: string): string {
  return join(cwd, '.pi', 'extensions', USER_CONFIG_DIR, USER_CONFIG_FILE);
}

export interface UserConfigSource {
  readonly layer: 'global' | 'project';
  readonly path: string;
  readonly mtimeMs: number;
}

export interface LoadedUserConfig {
  /** `null` when no valid layer exists (feature-wise identical to all defaults). */
  readonly config: UserConfig | null;
  readonly warnings: readonly string[];
  /** Valid layers that contributed, each with its `path:mtime`. */
  readonly sources: readonly UserConfigSource[];
}

export interface LoadUserConfigOptions {
  readonly agentDir: string;
  readonly cwd: string;
  readonly trusted: boolean;
  readonly readFile?: (path: string) => string;
  readonly stat?: (path: string) => { mtimeMs: number };
}

type Json = Record<string, unknown>;

const isPlainObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

function deepMerge(a: Json, b: Json): Json {
  const out: Json = { ...a };
  for (const [k, v] of Object.entries(b)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k] as Json, v) : v;
  }
  return out;
}

function isMissing(e: unknown): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 'ENOENT';
}

function formatIssues(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): string {
  return error.issues
    .slice(0, 3)
    .map((i) => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`)
    .join('; ');
}

function readLayer(
  layer: 'global' | 'project',
  path: string,
  opts: LoadUserConfigOptions,
  warnings: string[],
): { raw: Json; source: UserConfigSource } | null {
  const readFile = opts.readFile ?? ((p: string) => readFileSync(p, 'utf8'));
  const stat = opts.stat ?? ((p: string) => statSync(p));
  let text: string;
  try {
    text = readFile(path);
  } catch (e) {
    if (!isMissing(e)) warnings.push(`${path}: could not be read; ignored`);
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    warnings.push(`${path}: invalid JSON; ignored`);
    return null;
  }
  const parsed = UserConfigSchema.safeParse(raw);
  if (!parsed.success || !isPlainObject(raw)) {
    warnings.push(`${path}: invalid config (${parsed.success ? 'not an object' : formatIssues(parsed.error)}); ignored`);
    return null;
  }
  let mtimeMs = 0;
  try {
    mtimeMs = stat(path).mtimeMs;
  } catch {
    /* raced with a delete; keep 0 */
  }
  return { raw, source: { layer, path, mtimeMs } };
}

/**
 * `path:mtime` for every config file `loadUserConfig` would read, `path:-`
 * when it is absent or cannot be stat'ed. Any change to it (an edit, a new
 * file, a deleted one) means the config has to be loaded again.
 */
export function userConfigFingerprint(
  opts: Pick<LoadUserConfigOptions, 'agentDir' | 'cwd' | 'trusted' | 'stat'>,
): string {
  const stat = opts.stat ?? ((p: string) => statSync(p));
  const paths = [globalUserConfigPath(opts.agentDir)];
  if (opts.trusted) paths.push(projectUserConfigPath(opts.cwd));
  return paths
    .map((path) => {
      try {
        return `${path}:${stat(path).mtimeMs}`;
      } catch {
        return `${path}:-`;
      }
    })
    .join('\n');
}

export function loadUserConfig(opts: LoadUserConfigOptions): LoadedUserConfig {
  const warnings: string[] = [];
  const layers = [readLayer('global', globalUserConfigPath(opts.agentDir), opts, warnings)];
  if (opts.trusted) layers.push(readLayer('project', projectUserConfigPath(opts.cwd), opts, warnings));
  const valid = layers.filter((l): l is NonNullable<typeof l> => l !== null);
  if (valid.length === 0) return { config: null, warnings, sources: [] };

  let merged: Json = {};
  const overrides: unknown[] = [];
  for (const { raw } of valid) {
    const { model_overrides: mo, ...rest } = raw;
    if (Array.isArray(mo)) overrides.push(...mo);
    merged = deepMerge(merged, rest);
  }
  merged.model_overrides = overrides;

  // Layers were valid alone; a merged re-parse applies defaults. A cross-layer
  // constraint (e.g. project floor vs global steps) can still fail here.
  const parsed = UserConfigSchema.safeParse(merged);
  if (!parsed.success) {
    warnings.push(`merged config invalid (${formatIssues(parsed.error)}); using the global layer only`);
    const globalOnly = valid.find((l) => l.source.layer === 'global');
    if (!globalOnly) return { config: null, warnings, sources: [] };
    return { config: UserConfigSchema.parse(globalOnly.raw), warnings, sources: [globalOnly.source] };
  }

  const config = parsed.data;
  if (config.pricing.soft_limit.enabled && !config.pricing.tiered_pricing.enabled) {
    warnings.push('pricing.soft_limit is enabled without tiered_pricing: last-resort models will be priced at base rate');
  }
  return { config, warnings, sources: valid.map((l) => l.source) };
}
