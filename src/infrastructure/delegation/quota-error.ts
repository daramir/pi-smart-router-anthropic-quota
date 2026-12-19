/**
 * Classify a delegated call's provider error as a subscription quota failure.
 *
 * Input is the raw `errorMessage` pi-ai puts on the failed assistant message.
 * For Anthropic it is the SDK's `APIError.message`, `"<status> <json body>"`
 * (a space, not a colon), for example:
 *
 *   429 {"type":"error","error":{"type":"rate_limit_error","message":"…"},"request_id":"…"}
 *   400 {"type":"error","error":{"type":"invalid_request_error","message":"You're out of extra usage. …"},…}
 *
 * When pi's provider retries are on and the server asks for a longer wait than
 * `maxRetryDelayMs`, pi-ai throws a plain Error that keeps the body but drops
 * the status field:
 *
 *   Server requested 18000s retry delay (max: 60s). 429 {"type":"error",…}
 *
 * Response headers (the `anthropic-ratelimit-unified-*` family) never reach
 * the router on a failed call, so the lock length comes from that retry delay
 * when present, otherwise from a short default the next feed fetch confirms
 * or clears.
 */

export type QuotaErrorClass =
  | {
      /** The provider's subscription quota is exhausted: lock it until `until`. */
      readonly kind: 'quota_locked';
      readonly provider: string;
      readonly until: Date;
    }
  | {
      /**
       * "You're out of extra usage": the request was billed as extra usage
       * (an OAuth provider pi-anthropic-auth does not shape, or a plan with
       * extra usage exhausted). Not a lock; the provider is skipped this turn.
       */
      readonly kind: 'unshaped';
      readonly provider: string;
    };

export interface ClassifyQuotaErrorOptions {
  /** True when the provider bills against a subscription quota. */
  readonly isSubscriptionProvider: (provider: string) => boolean;
  readonly now: Date;
  /** Lock length when the error carries no retry delay. */
  readonly lockDefaultS: number;
}

interface WireError {
  readonly status: number;
  readonly type: string | undefined;
  readonly message: string | undefined;
  readonly retryAfterS: number | undefined;
}

const WIRE_ERROR =
  /^(?:Server requested (\d+(?:\.\d+)?)s retry delay \(max: [^)]*\)\.\s*)?(\d{3}):?\s+(\{[\s\S]*)$/;

const OUT_OF_EXTRA_USAGE = /out of extra usage/i;

/** Parse the status, error type and message from an Anthropic SDK error string. */
export function parseAnthropicWireError(errorMessage: string): WireError | undefined {
  const match = WIRE_ERROR.exec(errorMessage.trim());
  if (!match) return undefined;
  const status = Number.parseInt(match[2]!, 10);
  const retryAfterS = match[1] !== undefined ? Number.parseFloat(match[1]) : undefined;
  let type: string | undefined;
  let message: string | undefined;
  try {
    const body = JSON.parse(match[3]!) as { error?: { type?: unknown; message?: unknown } };
    if (typeof body.error?.type === 'string') type = body.error.type;
    if (typeof body.error?.message === 'string') message = body.error.message;
  } catch {
    // A truncated body still carries the status.
  }
  return { status, type, message, retryAfterS };
}

/** A provider login that could not be refreshed: its other models fail the same way. */
export interface AuthErrorClass {
  /**
   * `auth_expired`: the server refused the login; the user must log in again.
   * `auth_unavailable`: the refresh did not get an answer about the login
   * (network, timeout, server error); it may work on the next turn.
   */
  readonly kind: 'auth_expired' | 'auth_unavailable';
  readonly provider: string;
}

/**
 * pi's credential refresh failing, as thrown from the delegated call before
 * any request is made, for example (Anthropic OAuth):
 *
 *   Anthropic token refresh request failed. url=…/v1/oauth/token; details=Error: HTTP request
 *   failed. status=400; … body={"error": "invalid_grant", "error_description": "Refresh token expired"}
 *
 * The same wrapper carries network failures (`details=TypeError: fetch failed`).
 */
const REFRESH_FAILED = /token refresh request failed/i;
const LOGIN_REFUSED = /invalid_grant|refresh token expired/i;
const REFUSED_STATUS = /\bstatus=40[013]\b/;

/**
 * Classify a thrown delegation error that is a failed login refresh, for any
 * provider; `null` for anything else. Matches the error text only.
 */
export function classifyAuthError(error: unknown, provider: string): AuthErrorClass | null {
  const text = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
  if (text === undefined) return null;
  const refreshFailed = REFRESH_FAILED.test(text);
  if (LOGIN_REFUSED.test(text) || (refreshFailed && REFUSED_STATUS.test(text))) {
    return { kind: 'auth_expired', provider };
  }
  return refreshFailed ? { kind: 'auth_unavailable', provider } : null;
}

/**
 * `quota_locked` for a 429 (or `rate_limit_error`) from a subscription
 * provider, `unshaped` for the extra-usage 400 from any provider, else `null`
 * (upstream failover rules apply unchanged).
 */
export function classifyQuotaError(
  errorMessage: string | undefined,
  provider: string,
  opts: ClassifyQuotaErrorOptions,
): QuotaErrorClass | null {
  if (!errorMessage) return null;
  const wire = parseAnthropicWireError(errorMessage);
  if (!wire) return null;

  if (wire.status === 400 && wire.message !== undefined && OUT_OF_EXTRA_USAGE.test(wire.message)) {
    return { kind: 'unshaped', provider };
  }

  if ((wire.status === 429 || wire.type === 'rate_limit_error') && opts.isSubscriptionProvider(provider)) {
    const lockS =
      wire.retryAfterS !== undefined && Number.isFinite(wire.retryAfterS) && wire.retryAfterS > 0
        ? wire.retryAfterS
        : opts.lockDefaultS;
    return { kind: 'quota_locked', provider, until: new Date(opts.now.getTime() + lockS * 1000) };
  }

  return null;
}
