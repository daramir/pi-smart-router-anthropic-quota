/**
 * Lock hints the router applies to itself immediately, before the feed has
 * persisted anything: after a subscription call is rate limited, the provider
 * counts as locked until `until`, in this process only.
 */
export class InProcessQuotaHints {
  private readonly hints = new Map<string, Date>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Record a hint. A later expiry extends it; an earlier one is ignored. */
  set(provider: string, until: Date): void {
    if (!Number.isFinite(until.getTime())) return;
    const cur = this.hints.get(provider);
    if (!cur || until.getTime() > cur.getTime()) this.hints.set(provider, until);
  }

  /** Unexpired hints; expired ones are dropped. */
  active(): ReadonlyMap<string, Date> {
    const t = this.now().getTime();
    for (const [p, until] of this.hints) if (until.getTime() <= t) this.hints.delete(p);
    return new Map(this.hints);
  }
}
