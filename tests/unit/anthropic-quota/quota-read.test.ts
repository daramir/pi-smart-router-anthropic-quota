/** Router-side quota reading: snapshot file reader, in-process hints, composite port. */
import { mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_QUOTA_MULTIPLIER_CONFIG } from '../../../src/domain/pricing/quota-multiplier.js';
import {
  CatalogBaseStage,
  SubscriptionQuotaStage,
  createPricingPipeline,
} from '../../../src/domain/pricing/pipeline/index.js';
import { QUOTA_EVENTS, QUOTA_SNAPSHOT_FILE } from '../../../src/domain/types/quota-snapshot.js';
import {
  CompositeQuotaSnapshotPort,
  InProcessQuotaHints,
  SnapshotFileReader,
  bindQuotaReaderEvents,
} from '../../../src/infrastructure/quota-read/index.js';
import { NOW, SONNET_SUB, entry, snapshot, win } from './fixtures.js';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'quota-read-'));
  file = join(dir, QUOTA_SNAPSHOT_FILE);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Write the way the feed does: temp file, then rename over the target. */
function writeAtomic(body: unknown): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, typeof body === 'string' ? body : JSON.stringify(body));
  renameSync(tmp, file);
}

describe('SnapshotFileReader', () => {
  it('absent file → null', () => {
    expect(new SnapshotFileReader({ filePath: file }).current()).toBeNull();
  });

  it('parses a valid file and serves it from cache while unchanged', () => {
    writeAtomic(snapshot({ anthropic: entry() }));
    const r = new SnapshotFileReader({ filePath: file });
    const a = r.current();
    expect(a?.providers['anthropic']?.five_hour?.u).toBe(0.46);
    expect(r.current()).toBe(a); // same object: not re-parsed
  });

  it('picks up an atomic replace', () => {
    writeAtomic(snapshot({ anthropic: entry() }));
    const r = new SnapshotFileReader({ filePath: file });
    r.current();
    writeAtomic(snapshot({ anthropic: entry({ five_hour: win(0.8) }) }));
    expect(r.current()?.providers['anthropic']?.five_hour?.u).toBe(0.8);
  });

  it('an in-place rewrite with the same size and mtime needs invalidate()', () => {
    const mtime = new Date('2026-11-14T11:00:00Z'); // whole second: utimes can't restore sub-ms
    writeFileSync(file, JSON.stringify(snapshot({ anthropic: entry({ five_hour: win(0.41) }) })));
    utimesSync(file, mtime, mtime);
    const r = new SnapshotFileReader({ filePath: file });
    expect(r.current()?.providers['anthropic']?.five_hour?.u).toBe(0.41);
    writeFileSync(file, JSON.stringify(snapshot({ anthropic: entry({ five_hour: win(0.42) }) })));
    utimesSync(file, mtime, mtime);
    expect(r.current()?.providers['anthropic']?.five_hour?.u).toBe(0.41); // identity unchanged
    r.invalidate();
    expect(r.current()?.providers['anthropic']?.five_hour?.u).toBe(0.42);
  });

  it('invalid JSON or unknown version → null, reported once per file version; recovers', () => {
    const onInvalid = vi.fn();
    const r = new SnapshotFileReader({ filePath: file, onInvalid });
    writeAtomic('{not json');
    expect(r.current()).toBeNull();
    expect(r.current()).toBeNull();
    expect(onInvalid).toHaveBeenCalledTimes(1);
    expect(onInvalid).toHaveBeenLastCalledWith('not JSON');
    writeAtomic({ ...snapshot({}), version: 2 });
    expect(r.current()).toBeNull();
    expect(onInvalid).toHaveBeenLastCalledWith('unknown_version');
    writeAtomic(snapshot({ anthropic: entry() }));
    expect(r.current()).not.toBeNull();
    expect(onInvalid).toHaveBeenCalledTimes(2);
  });

  it('a deleted file reads as null again', () => {
    writeAtomic(snapshot({ anthropic: entry() }));
    const r = new SnapshotFileReader({ filePath: file });
    expect(r.current()).not.toBeNull();
    rmSync(file);
    expect(r.current()).toBeNull();
  });

  it('warm current() p99 < 0.2 ms', () => {
    writeAtomic(snapshot({ anthropic: entry(), other: entry() }));
    const r = new SnapshotFileReader({ filePath: file });
    r.current();
    const samples: number[] = [];
    for (let i = 0; i < 2000; i++) {
      const t = performance.now();
      r.current();
      samples.push(performance.now() - t);
    }
    samples.sort((a, b) => a - b);
    expect(samples[Math.floor(samples.length * 0.99)]!).toBeLessThan(0.2);
  });
});

describe('InProcessQuotaHints', () => {
  it('keeps the latest expiry per provider and drops expired hints', () => {
    let t = NOW.getTime();
    const h = new InProcessQuotaHints(() => new Date(t));
    h.set('anthropic', new Date(t + 60_000));
    h.set('anthropic', new Date(t + 30_000)); // earlier: ignored
    h.set('other', new Date(t + 10_000));
    h.set('bad', new Date(Number.NaN));
    expect([...h.active().keys()].sort()).toEqual(['anthropic', 'other']);
    expect(h.active().get('anthropic')!.getTime()).toBe(t + 60_000);
    t += 10_000;
    expect([...h.active().keys()]).toEqual(['anthropic']);
    t += 50_000;
    expect(h.active().size).toBe(0);
  });

  it('active() returns a copy', () => {
    const h = new InProcessQuotaHints(() => NOW);
    h.set('anthropic', new Date(NOW.getTime() + 1000));
    (h.active() as Map<string, Date>).clear();
    expect(h.active().size).toBe(1);
  });
});

describe('CompositeQuotaSnapshotPort', () => {
  it('null when there is no file and no hint', () => {
    const port = new CompositeQuotaSnapshotPort(new SnapshotFileReader({ filePath: file }), new InProcessQuotaHints(() => NOW));
    expect(port.current()).toBeNull();
  });

  it('merges the file snapshot with active hints', () => {
    writeAtomic(snapshot({ anthropic: entry() }));
    const hints = new InProcessQuotaHints(() => NOW);
    const port = new CompositeQuotaSnapshotPort(new SnapshotFileReader({ filePath: file }), hints);
    expect(port.current()).toMatchObject({ snapshot: { providers: { anthropic: { subscription: true } } } });
    expect(port.current()!.lockHints.size).toBe(0);
    hints.set('anthropic', new Date(NOW.getTime() + 60_000));
    expect(port.current()!.lockHints.get('anthropic')).toBeInstanceOf(Date);
  });

  it('a hint alone excludes the model in the quota stage', () => {
    const hints = new InProcessQuotaHints(() => NOW);
    hints.set('anthropic', new Date(NOW.getTime() + 60_000));
    const port = new CompositeQuotaSnapshotPort(new SnapshotFileReader({ filePath: file }), hints);
    const pipeline = createPricingPipeline(new CatalogBaseStage(null), [
      new SubscriptionQuotaStage(port, { multiplier: DEFAULT_QUOTA_MULTIPLIER_CONFIG }),
    ]);
    const q = pipeline.quote(SONNET_SUB, { now: NOW, estimatedInputTokens: 1000 });
    expect(q.excluded).toBe(true);
  });

  it('the updated event invalidates the reader', () => {
    const handlers = new Map<string, (d: unknown) => void>();
    const bus = { on: (ch: string, fn: (d: unknown) => void) => handlers.set(ch, fn) };
    const reader = { invalidate: vi.fn() };
    bindQuotaReaderEvents(bus, reader);
    handlers.get(QUOTA_EVENTS.updated)!({ provider: 'anthropic' });
    expect(reader.invalidate).toHaveBeenCalledTimes(1);
    expect(handlers.has(QUOTA_EVENTS.lockHint)).toBe(false);
  });
});
