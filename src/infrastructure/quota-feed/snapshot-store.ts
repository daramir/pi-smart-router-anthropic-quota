/**
 * Snapshot file store + cross-process lease. Feed only;
 * the router never writes this file.
 *
 *   <agentDir>/state/anthropic-quota.json   schema v1, mode 0600, dir 0700
 *   <agentDir>/state/anthropic-quota.lock   lease: O_EXCL, {pid, at, token}, stale after 30 s
 *
 * Writes are atomic: `*.tmp-<pid>-<rand>` → fsync → rename. A crash before the
 * rename leaves the previous file intact. The lease serializes
 * read-modify-write (and the fetch between them) across pi processes. It is a
 * mutex, NOT the 5-minute floor; the floor comes from `last_attempt_at`.
 */

import { randomBytes } from 'node:crypto';
import { constants as fsc, promises as fs } from 'node:fs';
import { join } from 'node:path';

import {
  QUOTA_SNAPSHOT_FILE,
  QUOTA_SNAPSHOT_VERSION,
  parseQuotaSnapshot,
  type QuotaProviderEntry,
  type QuotaSnapshot,
} from '../../domain/types/quota-snapshot.js';

export const SNAPSHOT_FILE = QUOTA_SNAPSHOT_FILE;
export const LEASE_FILE = 'anthropic-quota.lock';
export const DEFAULT_LEASE_TTL_MS = 30_000;

export interface SnapshotStoreOptions {
  /** `<agentDir>/state` */
  readonly stateDir: string;
  /** e.g. `pi-smart-router-anthropic-quota@1.3.0` */
  readonly writer: string;
  readonly pid?: number;
  readonly now?: () => Date;
  readonly leaseTtlMs?: number;
}

export type ReadResult =
  | { readonly kind: 'ok'; readonly snapshot: QuotaSnapshot }
  | { readonly kind: 'absent' }
  /** Unparseable or unknown version: treated as absent for reads; overwritten on the next write. */
  | { readonly kind: 'invalid'; readonly reason: string };

export type LeaseOutcome<T> =
  | { readonly acquired: true; readonly value: T }
  | { readonly acquired: false; readonly heldByPid: number | null };

interface LeaseBody {
  readonly pid: number;
  readonly at: string;
  readonly token: string;
}

function isErrno(e: unknown, code: string): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === code;
}

export class SnapshotStore {
  readonly filePath: string;
  readonly leasePath: string;
  private readonly pid: number;
  private readonly now: () => Date;
  private readonly ttlMs: number;

  constructor(private readonly opts: SnapshotStoreOptions) {
    this.filePath = join(opts.stateDir, SNAPSHOT_FILE);
    this.leasePath = join(opts.stateDir, LEASE_FILE);
    this.pid = opts.pid ?? process.pid;
    this.now = opts.now ?? (() => new Date());
    this.ttlMs = opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  }

  // ─── Read ────────────────────────────────────────────────────────────────

  async read(): Promise<ReadResult> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (e) {
      if (isErrno(e, 'ENOENT')) return { kind: 'absent' };
      throw e;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return { kind: 'invalid', reason: 'json' };
    }
    const parsed = parseQuotaSnapshot(raw);
    return parsed.ok ? { kind: 'ok', snapshot: parsed.snapshot } : { kind: 'invalid', reason: parsed.reason };
  }

  async readEntry(provider: string): Promise<QuotaProviderEntry | undefined> {
    const r = await this.read();
    return r.kind === 'ok' ? r.snapshot.providers[provider] : undefined;
  }

  // ─── Lease ───────────────────────────────────────────────────────────────

  /**
   * Run `fn` while holding the lease. Never waits: if another live process
   * holds it, returns `{acquired:false}` (that process is already fetching).
   */
  async withLease<T>(fn: () => Promise<T>): Promise<LeaseOutcome<T>> {
    await this.ensureDir();
    const token = randomBytes(8).toString('hex');
    const acquired = await this.tryAcquire(token);
    if (!acquired.ok) return { acquired: false, heldByPid: acquired.heldByPid };
    try {
      return { acquired: true, value: await fn() };
    } finally {
      await this.release(token);
    }
  }

  private async tryAcquire(token: string): Promise<{ ok: true } | { ok: false; heldByPid: number | null }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      // Publish a COMPLETE lease atomically: write a private temp file, then
      // hard-link it into place (link fails with EEXIST if a lease exists).
      // Readers therefore never observe a half-written lease.
      const body: LeaseBody = { pid: this.pid, at: this.now().toISOString(), token };
      const tmp = `${this.leasePath}.new-${this.pid}-${token}`;
      await fs.writeFile(tmp, JSON.stringify(body), { mode: 0o600, flag: 'wx' });
      try {
        await fs.link(tmp, this.leasePath);
        return { ok: true };
      } catch (e) {
        if (!isErrno(e, 'EEXIST')) throw e;
      } finally {
        await fs.unlink(tmp).catch(() => undefined);
      }

      const held = await this.readLease();
      if (held && !this.isStale(held)) return { ok: false, heldByPid: held.pid };
      if (attempt === 1) return { ok: false, heldByPid: held?.pid ?? null };
      await this.takeOverStale(held);
    }
    return { ok: false, heldByPid: null };
  }

  /**
   * Remove a stale lease without deleting a FRESH one another process may have
   * created in the meantime: move it aside under a unique name, then verify we
   * moved the stale body we saw. If not, put it back with `link` (which fails
   * if yet another lease now exists, in which case that one wins).
   */
  private async takeOverStale(seen: LeaseBody | null): Promise<void> {
    const aside = `${this.leasePath}.stale-${this.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await fs.rename(this.leasePath, aside);
    } catch (e) {
      if (isErrno(e, 'ENOENT')) return; // someone else took it over; retry create
      throw e;
    }
    const moved = await readLeaseFile(aside);
    const sameAsSeen =
      seen === null ? moved === null || this.isStale(moved) : moved?.token === seen.token;
    if (!sameAsSeen) {
      try {
        await fs.link(aside, this.leasePath);
      } catch {
        /* another lease exists now; it wins */
      }
    }
    await fs.unlink(aside).catch(() => undefined);
  }

  private async release(token: string): Promise<void> {
    const held = await this.readLease();
    if (held?.token !== token) return; // taken over after we went stale; not ours
    await fs.unlink(this.leasePath).catch(() => undefined);
  }

  private async readLease(): Promise<LeaseBody | null> {
    return readLeaseFile(this.leasePath);
  }

  private isStale(lease: LeaseBody): boolean {
    const at = Date.parse(lease.at);
    return !Number.isFinite(at) || this.now().getTime() - at > this.ttlMs;
  }

  // ─── Write (call inside withLease) ───────────────────────────────────────

  /**
   * Read-modify-write one provider entry. `patch` receives the current entry
   * (undefined if none) and returns the new one. Other providers are kept.
   * An invalid existing file is replaced.
   */
  async updateProvider(
    provider: string,
    patch: (current: QuotaProviderEntry | undefined) => QuotaProviderEntry,
  ): Promise<QuotaSnapshot> {
    const current = await this.read();
    const providers = current.kind === 'ok' ? { ...current.snapshot.providers } : {};
    providers[provider] = patch(providers[provider]);
    const next: QuotaSnapshot = {
      version: QUOTA_SNAPSHOT_VERSION,
      written_at: this.now().toISOString(),
      writer: this.opts.writer,
      providers,
    };
    await this.writeAtomic(next);
    return next;
  }

  async writeAtomic(snapshot: QuotaSnapshot): Promise<void> {
    await this.ensureDir();
    const tmp = `${this.filePath}.tmp-${this.pid}-${randomBytes(4).toString('hex')}`;
    const fh = await fs.open(tmp, fsc.O_CREAT | fsc.O_EXCL | fsc.O_WRONLY, 0o600);
    try {
      await fh.writeFile(`${JSON.stringify(snapshot, null, 2)}\n`);
      await fh.sync();
    } catch (e) {
      await fh.close();
      await fs.unlink(tmp).catch(() => undefined);
      throw e;
    }
    await fh.close();
    await fs.rename(tmp, this.filePath);
    await fs.chmod(this.filePath, 0o600).catch(() => undefined);
  }

  private async ensureDir(): Promise<void> {
    await fs.mkdir(this.opts.stateDir, { recursive: true, mode: 0o700 });
  }
}

async function readLeaseFile(path: string): Promise<LeaseBody | null> {
  try {
    const raw: unknown = JSON.parse(await fs.readFile(path, 'utf8'));
    if (
      typeof raw === 'object' && raw !== null &&
      typeof (raw as LeaseBody).pid === 'number' &&
      typeof (raw as LeaseBody).at === 'string' &&
      typeof (raw as LeaseBody).token === 'string'
    ) {
      return raw as LeaseBody;
    }
    return null;
  } catch {
    return null; // missing or torn → treated as stale
  }
}
