/**
 * The benchmark artifact path is resolved relative to the
 * module, not `process.cwd()`. Before the fix, pi started in any directory other
 * than the repo root silently fell back to pattern defaults for every model.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const originalCwd = process.cwd();
let scratch: string | undefined;

afterEach(() => {
  process.chdir(originalCwd);
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
  vi.resetModules();
});

describe('DEFAULT_BENCHMARK_PROFILES_PATH', () => {
  it('is absolute and points at the checked-in artifact in the package root', async () => {
    const m = await import('../../src/config/pi-model-mapper.js');
    expect(isAbsolute(m.DEFAULT_BENCHMARK_PROFILES_PATH)).toBe(true);
    expect(m.DEFAULT_BENCHMARK_PROFILES_PATH).toBe(join(REPO_ROOT, 'config', 'benchmark-profiles.json'));
    expect(existsSync(m.DEFAULT_BENCHMARK_PROFILES_PATH)).toBe(true);
  });

  it('from a cwd outside the repo, claude-sonnet-5-5 is benchmark-grounded (via the SP-311 alias)', async () => {
    scratch = mkdtempSync(join(tmpdir(), 'bench-path-'));
    process.chdir(scratch);
    vi.resetModules();
    const m = await import('../../src/config/pi-model-mapper.js');
    m.resetBenchmarkProfilesCacheForTests();
    expect(m.DEFAULT_BENCHMARK_PROFILES_PATH.startsWith(REPO_ROOT)).toBe(true);
    for (const id of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5']) {
      const profile = m.mapPiModelToProfile({ provider: 'anthropic', id });
      expect(profile.capability_source, id).toBe('benchmark');
    }
  });
});
