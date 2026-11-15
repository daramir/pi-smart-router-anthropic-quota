/**
 * Router-side reader for the quota snapshot file the feed writes.
 *
 * `current()` costs one `statSync` while the file is unchanged. It re-reads
 * and re-parses only when the file's identity (mtime, size, inode) changes or
 * after `invalidate()`. The feed replaces the file by atomic rename, so a new
 * write always gets a new inode; `invalidate()` (bound to the feed's
 * `updated` event) also covers filesystems with coarse timestamps.
 *
 * Absent, unreadable, unparseable or unknown-version files read as `null`
 * (fail-open: no quota data means no quota pricing). Never writes.
 */

import { readFileSync, statSync } from 'node:fs';

import { parseQuotaSnapshot, type QuotaSnapshot } from '../../domain/types/quota-snapshot.js';

export interface SnapshotFileReaderOptions {
  /** `<agentDir>/state/anthropic-quota.json` */
  readonly filePath: string;
  /** Called once per file version that fails to parse, with a short reason. */
  readonly onInvalid?: ((reason: string) => void) | undefined;
}

export class SnapshotFileReader {
  private key: string | null = null;
  private cached: QuotaSnapshot | null = null;
  private dirty = true;

  constructor(private readonly opts: SnapshotFileReaderOptions) {}

  current(): QuotaSnapshot | null {
    let key: string;
    try {
      const st = statSync(this.opts.filePath, { throwIfNoEntry: false });
      if (!st) return this.store(null, null);
      key = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      return this.store(null, null);
    }
    if (!this.dirty && key === this.key) return this.cached;

    let text: string;
    try {
      text = readFileSync(this.opts.filePath, 'utf8');
    } catch {
      // Raced with a rename or lost permission: try again on the next call.
      return this.store(null, null);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      this.opts.onInvalid?.('not JSON');
      return this.store(key, null);
    }
    const parsed = parseQuotaSnapshot(raw);
    if (!parsed.ok) {
      this.opts.onInvalid?.(parsed.reason);
      return this.store(key, null);
    }
    return this.store(key, parsed.snapshot);
  }

  /** Force a re-read on the next `current()`. */
  invalidate(): void {
    this.dirty = true;
  }

  private store(key: string | null, snap: QuotaSnapshot | null): QuotaSnapshot | null {
    this.key = key;
    this.cached = snap;
    this.dirty = key === null;
    return snap;
  }
}
