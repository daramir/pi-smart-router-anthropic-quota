/**
 * Import rule: the quota feed and the router side are
 * coupled ONLY through `src/domain/types/quota-snapshot.ts`, so the feed
 * can move to pi-anthropic-auth unchanged.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../../..');
const FEED = 'src/infrastructure/quota-feed';
const ROUTER_SIDE = ['src/domain/pricing', 'src/domain/routing', 'src/infrastructure/quota-read'];
const SHARED = 'src/domain/types/quota-snapshot.ts';

function tsFiles(dir: string): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return [];
  return readdirSync(abs).flatMap((name) => {
    const p = join(dir, name);
    return statSync(join(ROOT, p)).isDirectory() ? tsFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

/** Repo-relative targets of relative imports (`.js` specifiers mapped to `.ts`). */
function relativeImports(file: string): string[] {
  const src = readFileSync(join(ROOT, file), 'utf8');
  const specs = [...src.matchAll(/(?:import|export)[^'"]*?from\s+['"](\.[^'"]+)['"]/g)].map((m) => m[1]!);
  return specs.map((s) => relative(ROOT, resolve(ROOT, dirname(file), s)).replace(/\.js$/, '.ts'));
}

const under = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

describe('import boundaries', () => {
  it('the feed imports no router-side module (only the shared snapshot type from domain)', () => {
    const files = tsFiles(FEED);
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      for (const target of relativeImports(f)) {
        for (const forbidden of ROUTER_SIDE) {
          expect(under(target, forbidden), `${f} imports ${target}`).toBe(false);
        }
        if (target.startsWith('src/domain/')) expect(target, `${f} imports ${target}`).toBe(SHARED);
      }
    }
  });

  it('router-side modules never import the feed', () => {
    for (const dir of ROUTER_SIDE) {
      for (const f of tsFiles(dir)) {
        for (const target of relativeImports(f)) {
          expect(under(target, FEED), `${f} imports ${target}`).toBe(false);
        }
      }
    }
  });
});
