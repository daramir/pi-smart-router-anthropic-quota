/** Snapshot schema v1 parsing (router side). */
import { describe, expect, it } from 'vitest';

import { parseQuotaSnapshot } from '../../../src/domain/types/quota-snapshot.js';
import { entry, snapshot } from './fixtures.js';

describe('parseQuotaSnapshot', () => {
  it('accepts a full example snapshot', () => {
    const raw = JSON.parse(JSON.stringify(snapshot({ anthropic: entry() })));
    const r = parseQuotaSnapshot(raw);
    expect(r.ok).toBe(true);
  });

  it('rejects an unknown version explicitly', () => {
    expect(parseQuotaSnapshot({ ...snapshot({}), version: 2 })).toEqual({ ok: false, reason: 'unknown_version' });
  });

  it('tolerates unknown top-level keys, unknown providers and unknown entry keys', () => {
    const raw = {
      ...snapshot({ 'anthropic-work': { ...entry(), source: 'headers', future_field: 1 } as never }),
      extra: true,
    };
    expect(parseQuotaSnapshot(raw).ok).toBe(true);
  });

  it('rejects malformed data', () => {
    expect(parseQuotaSnapshot(null)).toEqual({ ok: false, reason: 'invalid' });
    expect(parseQuotaSnapshot({ version: 1 })).toEqual({ ok: false, reason: 'invalid' });
    const bad = snapshot({ anthropic: entry({ five_hour: { u: 2, resets_at: null, locked: false } }) });
    expect(parseQuotaSnapshot(bad).ok).toBe(false);
  });
});
