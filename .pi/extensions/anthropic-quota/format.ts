/**
 * `/anthropic-quota status` formatting. Pure.
 * Prints utilization, resets, x, m, status, ages, backoff, counters and the
 * earliest next fetch, plus the pace term when pace is on. Never
 * prints tokens, uuids or emails.
 */

import {
  quotaEntryHasData,
  quotaLocked,
  quotaPace,
  quotaPressure,
  stepMultiplier,
  type AnthropicQuotaUserConfig,
  type ProviderFeedStatus,
  type PaceReading,
  type QuotaWindow,
} from '../../../src/index.js';

const WINDOW_LABEL: Record<PaceReading['window'], string> = {
  five_hour: '5h',
  seven_day: '7d',
  opus: 'opus 7d',
  sonnet: 'sonnet 7d',
};

/** ` · pace 7d 1.58 (+0.38)`; the surcharge only when the term is above 0. */
function paceText(r: PaceReading | null): string {
  if (!r) return '';
  const extra = r.y > 0 ? ` (+${r.y.toFixed(2)})` : '';
  return ` · pace ${WINDOW_LABEL[r.window]} ${r.pace.toFixed(2)}${extra}`;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h${String(m % 60).padStart(2, '0')}m`;
  const d = Math.floor(h / 24);
  return `${d}d${String(h % 24).padStart(2, '0')}h`;
}

function pct(u: number): string {
  return `${Math.round(u * 100)}%`;
}

function windowText(label: string, w: QuotaWindow | null, now: Date): string {
  if (!w) return `${label} —`;
  const resetMs = w.resets_at ? Date.parse(w.resets_at) - now.getTime() : null;
  const lock = w.locked ? ' LOCKED' : '';
  if (resetMs !== null && resetMs <= 0) return `${label} ${pct(w.u)}${lock} (reset passed → 0%)`;
  const resets = resetMs === null ? '' : ` (resets in ${formatDuration(resetMs)})`;
  return `${label} ${pct(w.u)}${lock}${resets}`;
}

function priceText(
  status: ProviderFeedStatus,
  family: 'opus' | 'sonnet' | undefined,
  cfg: AnthropicQuotaUserConfig,
  now: Date,
): string {
  const e = status.entry;
  if (!e || !quotaEntryHasData(e)) return 'no data → m=1 (fail-open)';
  if (quotaLocked(e, family, now)) return 'locked → excluded';
  const x = quotaPressure(e, family, now);
  if (x >= cfg.multiplier.exclude_at) return `x=${x.toFixed(2)} → excluded (≥ ${cfg.multiplier.exclude_at})`;
  const pace = quotaPace(e, family, now, cfg.multiplier.pace);
  const m = stepMultiplier(x, cfg.multiplier, pace?.y ?? 0);
  return `x=${x.toFixed(2)}${paceText(pace)} → m=${m}`;
}

export function formatProviderStatus(
  status: ProviderFeedStatus,
  cfg: AnthropicQuotaUserConfig,
  now: Date,
): string[] {
  const e = status.entry;
  const lines: string[] = [];
  const name = status.provider;

  if (!e) {
    lines.push(`${name}: no data yet`);
  } else {
    lines.push(
      `${name}: ${windowText('5h', e.five_hour, now)} · ${windowText('7d', e.seven_day, now)}` +
        ` · ${windowText('opus 7d', e.families.opus, now)} · ${windowText('sonnet 7d', e.families.sonnet, now)}`,
    );
    const priced = [`price: ${priceText(status, undefined, cfg, now)}`];
    for (const fam of ['opus', 'sonnet'] as const) {
      if (e.families[fam]) priced.push(`${fam}: ${priceText(status, fam, cfg, now)}`);
    }
    lines.push(`  ${priced.join(' · ')}`);
    const fetched = e.fetched_at ? `${formatDuration(now.getTime() - Date.parse(e.fetched_at))} ago` : 'never';
    const backoffMs = e.backoff_until ? Date.parse(e.backoff_until) - now.getTime() : 0;
    const backoff = backoffMs > 0 ? `backoff ${formatDuration(backoffMs)}` : 'no backoff';
    const extra = e.extra_usage_enabled === null ? '' : ` · extra usage ${e.extra_usage_enabled ? 'on' : 'off'}`;
    lines.push(`  status ${e.status} · fetched ${fetched} · ${backoff}${extra}`);
  }

  const c = status.cadence;
  const p = cfg.poll;
  const waitMs = status.next.earliestMs - now.getTime();
  const gate = waitMs > 0 ? `in ≥ ${formatDuration(waitMs)}` : 'allowed now';
  const next = status.next.due
    ? 'next fetch: at the next check point'
    : `next fetch: ${gate}, then after ${p.assistant_turns} assistant or ${p.user_turns} user turns`;
  lines.push(`  turns since last attempt: ${c.assistantTurnsSince}/${p.assistant_turns} assistant · ${c.userTurnsSince}/${p.user_turns} user · ${next}`);
  return lines;
}
