/**
 * The router's `QuotaSnapshotPort`: the file snapshot merged with in-process
 * lock hints. `null` when there is neither, so pricing treats it as no data.
 */

import type {
  QuotaSnapshot,
  QuotaSnapshotPort,
  QuotaView,
} from '../../domain/types/quota-snapshot.js';
import { QUOTA_EVENTS } from '../../domain/types/quota-snapshot.js';

import type { InProcessQuotaHints } from './in-process-hints.js';
import type { SnapshotFileReader } from './snapshot-file-reader.js';

export class CompositeQuotaSnapshotPort implements QuotaSnapshotPort {
  constructor(
    private readonly reader: Pick<SnapshotFileReader, 'current'>,
    private readonly hints: Pick<InProcessQuotaHints, 'active'>,
  ) {}

  current(): QuotaView | null {
    const snapshot: QuotaSnapshot | null = this.reader.current();
    const lockHints = this.hints.active();
    if (snapshot === null && lockHints.size === 0) return null;
    return { snapshot, lockHints };
  }
}

/** The slice of `pi.events` the reader needs. */
export interface QuotaEventBus {
  on(channel: string, handler: (data: unknown) => void): unknown;
}

/** Re-read the snapshot whenever the feed reports a write. */
export function bindQuotaReaderEvents(
  events: QuotaEventBus,
  reader: Pick<SnapshotFileReader, 'invalidate'>,
): void {
  events.on(QUOTA_EVENTS.updated, () => reader.invalidate());
}
