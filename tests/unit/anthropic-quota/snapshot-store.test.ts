/** Snapshot store + lease, on a real tmpdir. */
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseQuotaSnapshot } from '../../../src/domain/types/quota-snapshot.js';
import { LEASE_FILE, SNAPSHOT_FILE, SnapshotStore } from '../../../src/infrastructure/quota-feed/snapshot-store.js';
import { emptyEntry } from '../../../src/infrastructure/quota-feed/quota-feed.js';

let root: string;
let stateDir: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aq-store-'));
  stateDir = join(root, 'state');
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const store = (pid: number, now?: () => Date, leaseTtlMs?: number) =>
  new SnapshotStore({ stateDir, writer: 'test@0', pid, ...(now ? { now } : {}), ...(leaseTtlMs ? { leaseTtlMs } : {}) });

describe('read / write', () => {
  it('absent → absent; write creates 0700 dir and 0600 file; round-trips', async () => {
    const s = store(1);
    expect(await s.read()).toEqual({ kind: 'absent' });
    await s.updateProvider('anthropic', () => ({ ...emptyEntry(), status: 'ok' }));
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(s.filePath).mode & 0o777).toBe(0o600);
    const r = await s.read();
    expect(r.kind).toBe('ok');
    expect(parseQuotaSnapshot(JSON.parse(readFileSync(s.filePath, 'utf8'))).ok).toBe(true);
  });

  it('updateProvider keeps other providers and passes the current entry', async () => {
    const s = store(1);
    await s.updateProvider('anthropic', () => ({ ...emptyEntry(), fetched_at: '2026-11-14T12:00:00.000Z' }));
    await s.updateProvider('anthropic-work', () => emptyEntry());
    let seen: unknown;
    await s.updateProvider('anthropic', (cur) => {
      seen = cur?.fetched_at;
      return cur!;
    });
    expect(seen).toBe('2026-11-14T12:00:00.000Z');
    const r = await s.read();
    expect(r.kind === 'ok' && Object.keys(r.snapshot.providers).sort()).toEqual(['anthropic', 'anthropic-work']);
  });

  it('an invalid or unknown-version file reads as invalid and is replaced on write', async () => {
    const s = store(1);
    await s.updateProvider('anthropic', () => emptyEntry());
    writeFileSync(s.filePath, '{"version": 2}');
    expect(await s.read()).toEqual({ kind: 'invalid', reason: 'unknown_version' });
    writeFileSync(s.filePath, '{torn');
    expect(await s.read()).toEqual({ kind: 'invalid', reason: 'json' });
    await s.updateProvider('anthropic', () => emptyEntry());
    expect((await s.read()).kind).toBe('ok');
  });

  it('a crash before rename (leftover tmp file) leaves the previous file intact', async () => {
    const s = store(1);
    await s.updateProvider('anthropic', () => ({ ...emptyEntry(), status: 'ok' }));
    const before = readFileSync(s.filePath, 'utf8');
    writeFileSync(`${s.filePath}.tmp-999-dead`, '{"half": ');
    expect(readFileSync(s.filePath, 'utf8')).toBe(before);
    expect((await s.read()).kind).toBe('ok');
  });

  it('parallel writers never produce torn JSON', async () => {
    const writers = Array.from({ length: 8 }, (_, i) => store(100 + i));
    await Promise.all(
      writers.flatMap((w, i) =>
        Array.from({ length: 10 }, (_, j) => w.updateProvider(`p${i}`, () => ({ ...emptyEntry(), status: j % 2 ? 'ok' : 'error' }))),
      ),
    );
    expect((await writers[0]!.read()).kind).toBe('ok');
    expect(readdirSync(stateDir).filter((f) => f.includes('.tmp-'))).toEqual([]);
  });
});

describe('lease', () => {
  it('second acquirer sees it held; released afterwards', async () => {
    const a = store(1);
    const b = store(2);
    const outcome = await a.withLease(async () => {
      const inner = await b.withLease(async () => 'b');
      return inner;
    });
    expect(outcome).toEqual({ acquired: true, value: { acquired: false, heldByPid: 1 } });
    expect(readdirSync(stateDir)).not.toContain(LEASE_FILE);
    expect(await b.withLease(async () => 'b')).toEqual({ acquired: true, value: 'b' });
  });

  it('released even when fn throws', async () => {
    const a = store(1);
    await expect(a.withLease(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(readdirSync(stateDir)).not.toContain(LEASE_FILE);
  });

  it('a stale lease (older than ttl) is taken over', async () => {
    const t = new Date('2026-11-14T12:00:00Z');
    const old = store(1, () => t);
    // Simulate a crashed holder: create the lease and never release it.
    await old.withLease(async () => {
      const fresh = store(2, () => new Date(t.getTime() + 31_000));
      const res = await fresh.withLease(async () => 'took-over');
      expect(res).toEqual({ acquired: true, value: 'took-over' });
    });
  });

  it('a lease younger than ttl is not taken over', async () => {
    const t = new Date('2026-11-14T12:00:00Z');
    await store(1, () => t).withLease(async () => {
      const res = await store(2, () => new Date(t.getTime() + 29_000)).withLease(async () => 'x');
      expect(res).toEqual({ acquired: false, heldByPid: 1 });
    });
  });

  it('a corrupt lease file is treated as stale', async () => {
    const s = store(3);
    await s.withLease(async () => undefined); // creates dir
    writeFileSync(join(stateDir, LEASE_FILE), 'garbage');
    expect(await s.withLease(async () => 'ok')).toEqual({ acquired: true, value: 'ok' });
  });

  it('the original holder does not delete a lease that was taken over from it', async () => {
    const t = new Date('2026-11-14T12:00:00Z');
    const slow = store(1, () => t);
    const thief = store(2, () => new Date(t.getTime() + 31_000));
    let openGate!: () => void;
    const gate = new Promise<void>((r) => (openGate = r));
    let markAcquired!: () => void;
    const thiefAcquired = new Promise<void>((r) => (markAcquired = r));
    let thiefRun!: Promise<unknown>;

    await slow.withLease(async () => {
      // "slow" is stuck past the ttl; "thief" takes the lease over and stays inside it.
      thiefRun = thief.withLease(async () => {
        markAcquired();
        await gate;
      });
      await thiefAcquired;
    });

    // "slow" has released: the thief's lease must still be there.
    const body = JSON.parse(readFileSync(join(stateDir, LEASE_FILE), 'utf8')) as { pid: number };
    expect(body.pid).toBe(2);
    openGate();
    expect(await thiefRun).toMatchObject({ acquired: true });
    expect(readdirSync(stateDir).filter((f) => f.startsWith(SNAPSHOT_FILE) || f.startsWith(LEASE_FILE))).toEqual([]);
  });

  it('only one of many concurrent acquirers wins', async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        store(200 + i).withLease(async () => {
          await new Promise((r) => setTimeout(r, 20));
          return i;
        }),
      ),
    );
    expect(results.filter((r) => r.acquired)).toHaveLength(1);
  });
});
