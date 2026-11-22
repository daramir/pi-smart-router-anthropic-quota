/**
 * Quota error classifier. The wire strings are the shapes pi-ai relays from
 * the Anthropic SDK (`"<status> <json>"`); the extra-usage 400 is copied from
 * a recorded pi session (request id replaced).
 */
import { describe, expect, it } from 'vitest';

import {
  classifyQuotaError,
  parseAnthropicWireError,
} from '../../../src/infrastructure/delegation/quota-error.js';
import { UserConfigSchema, composeRoutingFeatures } from '../../../src/index.js';

import { NOW, entry, quotaPort, snapshot } from './fixtures.js';

const EXTRA_USAGE_400 =
  `400 {"type":"error","error":{"type":"invalid_request_error","message":"You're out of extra usage. ` +
  `Add more at claude.ai/settings/usage and keep going."},"request_id":"req_test"}`;
const RATE_LIMIT_429 =
  `429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your ` +
  `account's rate limit. Please try again later."},"request_id":"req_test"}`;
const RETRY_DELAY_429 = `Server requested 1800s retry delay (max: 60s). ${RATE_LIMIT_429}`;
const OVERLOADED_529 =
  `529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_test"}`;
const REVOKED_401 =
  `401 {"type":"error","error":{"type":"authentication_error","message":"OAuth access token has been revoked."}}`;
const OPENROUTER_400 = `400: {"message":"Provider returned error","code":400}`;

const subscription = (...providers: string[]) => (p: string) => providers.includes(p);
const opts = (isSubscriptionProvider = subscription('anthropic')) => ({
  isSubscriptionProvider,
  now: NOW,
  lockDefaultS: 300,
});
const plus = (s: number) => new Date(NOW.getTime() + s * 1000);

describe('parseAnthropicWireError', () => {
  it('reads status, type and message from the SDK string', () => {
    expect(parseAnthropicWireError(RATE_LIMIT_429)).toEqual({
      status: 429,
      type: 'rate_limit_error',
      message: "This request would exceed your account's rate limit. Please try again later.",
      retryAfterS: undefined,
    });
  });

  it('reads the retry delay pi-ai prepends when it refuses a long wait', () => {
    expect(parseAnthropicWireError(RETRY_DELAY_429)).toMatchObject({ status: 429, retryAfterS: 1800 });
  });

  it('accepts the colon form other pi-ai providers use', () => {
    expect(parseAnthropicWireError(OPENROUTER_400)).toMatchObject({ status: 400 });
  });

  it('keeps the status when the body is not valid JSON', () => {
    expect(parseAnthropicWireError('429 {"type":"error","error":{')).toMatchObject({
      status: 429,
      type: undefined,
    });
  });

  it('rejects anything else', () => {
    for (const s of ['', 'terminated', 'Request timed out.', '429', 'Stream ended without finish_reason']) {
      expect(parseAnthropicWireError(s)).toBeUndefined();
    }
  });
});

describe('classifyQuotaError', () => {
  it('a 429 from a subscription provider locks it for the default length', () => {
    expect(classifyQuotaError(RATE_LIMIT_429, 'anthropic', opts())).toEqual({
      kind: 'quota_locked',
      provider: 'anthropic',
      until: plus(300),
    });
  });

  it('uses the retry delay when the error carries one', () => {
    expect(classifyQuotaError(RETRY_DELAY_429, 'anthropic', opts())).toEqual({
      kind: 'quota_locked',
      provider: 'anthropic',
      until: plus(1800),
    });
  });

  it('locks the provider that failed, not a fixed one', () => {
    const result = classifyQuotaError(RATE_LIMIT_429, 'anthropic-2', opts(subscription('anthropic', 'anthropic-2')));
    expect(result).toMatchObject({ kind: 'quota_locked', provider: 'anthropic-2' });
  });

  it('a 429 from a non-subscription provider is left to upstream', () => {
    expect(classifyQuotaError(RATE_LIMIT_429, 'openrouter', opts())).toBeNull();
  });

  it('the extra-usage 400 is unshaped, on any provider', () => {
    expect(classifyQuotaError(EXTRA_USAGE_400, 'anthropic-2', opts())).toEqual({
      kind: 'unshaped',
      provider: 'anthropic-2',
    });
    expect(classifyQuotaError(EXTRA_USAGE_400, 'anthropic', opts())).toEqual({
      kind: 'unshaped',
      provider: 'anthropic',
    });
  });

  it('other errors are not quota errors', () => {
    for (const s of [OVERLOADED_529, REVOKED_401, OPENROUTER_400, 'terminated', undefined]) {
      expect(classifyQuotaError(s, 'anthropic', opts())).toBeNull();
    }
  });
});

describe('composeRoutingFeatures: quotaFailure', () => {
  const port = quotaPort(snapshot({ anthropic: entry(), openrouter: entry({ subscription: false }) }));

  it('is null with no config, quota pricing off, or no snapshot port', () => {
    expect(composeRoutingFeatures(null).quotaFailure).toBeNull();
    expect(composeRoutingFeatures(UserConfigSchema.parse({ version: 1 }), { quotaSnapshot: port }).quotaFailure).toBeNull();
    const on = UserConfigSchema.parse({ version: 1, anthropic_quota: { enabled: true } });
    expect(composeRoutingFeatures(on).quotaFailure).toBeNull();
  });

  it('decides subscription from the snapshot, else the candidate providers', () => {
    const on = UserConfigSchema.parse({ version: 1, anthropic_quota: { enabled: true } });
    const policy = composeRoutingFeatures(on, { quotaSnapshot: port }).quotaFailure!;
    expect(policy.classify(RATE_LIMIT_429, 'anthropic', NOW)).toMatchObject({ kind: 'quota_locked' });
    expect(policy.classify(RATE_LIMIT_429, 'openrouter', NOW)).toBeNull();
    // Not in the snapshot and not a candidate.
    expect(policy.classify(RATE_LIMIT_429, 'deepseek', NOW)).toBeNull();

    const empty = composeRoutingFeatures(on, { quotaSnapshot: quotaPort(null) }).quotaFailure!;
    expect(empty.classify(RATE_LIMIT_429, 'anthropic', NOW)).toMatchObject({ kind: 'quota_locked' });
  });

  it('honours lock_default_s', () => {
    const on = UserConfigSchema.parse({
      version: 1,
      anthropic_quota: { enabled: true, lock_default_s: 60 },
    });
    const policy = composeRoutingFeatures(on, { quotaSnapshot: port }).quotaFailure!;
    expect(policy.classify(RATE_LIMIT_429, 'anthropic', NOW)).toMatchObject({ until: plus(60) });
  });
});
