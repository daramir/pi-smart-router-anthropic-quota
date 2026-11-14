/** Subscription-provider discovery. */
import { describe, expect, it } from 'vitest';

import {
  authGlobalConfigPath,
  authProjectConfigPath,
  discoverSubscriptionProviders,
  type DiscoveryRegistry,
} from '../../../src/infrastructure/quota-feed/discovery.js';

const OAT = ['sk', 'ant', 'oat01'].join('-') + '-fake';
const API_KEY = ['sk', 'ant', 'api03'].join('-') + '-fake';

function registry(
  tokens: Record<string, string | undefined>,
  models: { provider: string; id: string; api?: string }[],
): DiscoveryRegistry & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    getApiKeyForProvider: async (p) => {
      asked.push(p);
      return tokens[p];
    },
    getRegisteredProviderIds: () => [...new Set([...Object.keys(tokens), ...models.map((m) => m.provider)])],
    getAll: () => models,
  };
}

const files = (map: Record<string, string>) => (p: string) => {
  if (p in map) return map[p]!;
  throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
};

const AM = 'anthropic-messages';
const base = { agentDir: '/agent', cwd: '/proj' };

describe('discoverSubscriptionProviders', () => {
  it('default: anthropic only, when it has an OAuth token', async () => {
    const r = await discoverSubscriptionProviders({
      ...base,
      trusted: true,
      registry: registry({ anthropic: OAT, openrouter: 'or-key' }, [{ provider: 'anthropic', id: 'claude-sonnet-5', api: AM }]),
      readFile: files({}),
    });
    expect(r.subscription).toEqual(['anthropic']);
    expect(r.warnings).toEqual([]);
  });

  it('an API-key anthropic is not subscription', async () => {
    const r = await discoverSubscriptionProviders({
      ...base,
      trusted: true,
      registry: registry({ anthropic: API_KEY }, []),
      readFile: files({}),
    });
    expect(r.subscription).toEqual([]);
    expect(r.shapedWithoutOAuth).toEqual(['anthropic']);
  });

  it('global auth config adds a provider; an untrusted project file is ignored', async () => {
    const read = files({
      [authGlobalConfigPath('/agent')]: '{"providers":["anthropic-2"]}',
      [authProjectConfigPath('/proj')]: '{"providers":["anthropic-3"]}',
    });
    const reg = registry({ anthropic: OAT, 'anthropic-2': OAT, 'anthropic-3': OAT }, []);
    const untrusted = await discoverSubscriptionProviders({ ...base, trusted: false, registry: reg, readFile: read });
    expect(untrusted.subscription).toEqual(['anthropic', 'anthropic-2']);
    const trusted = await discoverSubscriptionProviders({ ...base, trusted: true, registry: reg, readFile: read });
    expect(trusted.subscription).toEqual(['anthropic', 'anthropic-2', 'anthropic-3']);
  });

  it('an unshaped OAuth provider with anthropic-messages models warns and is not subscription', async () => {
    const r = await discoverSubscriptionProviders({
      ...base,
      trusted: false,
      registry: registry({ anthropic: OAT, 'anthropic-2': OAT }, [
        { provider: 'anthropic-2', id: 'claude-opus-5-5', api: AM },
      ]),
      readFile: files({}),
    });
    expect(r.subscription).toEqual(['anthropic']);
    expect(r.unshapedOAuth).toEqual(['anthropic-2']);
    expect(r.warnings[0]).toContain('extra usage');
  });

  it('non-anthropic providers are never asked for a token', async () => {
    const reg = registry({ anthropic: OAT, openrouter: 'x', deepseek: 'y' }, [
      { provider: 'openrouter', id: 'anthropic/claude-sonnet-5', api: 'openai-completions' },
      { provider: 'deepseek', id: 'deepseek-chat', api: 'openai-completions' },
    ]);
    await discoverSubscriptionProviders({ ...base, trusted: false, registry: reg, readFile: files({}) });
    expect(reg.asked).toEqual(['anthropic']);
  });

  it('collisions across subscription providers are reported', async () => {
    const r = await discoverSubscriptionProviders({
      ...base,
      trusted: false,
      registry: registry({ anthropic: OAT, 'anthropic-2': OAT }, [
        { provider: 'anthropic', id: 'claude-sonnet-5', api: AM },
        { provider: 'anthropic-2', id: 'claude-sonnet-5', api: AM },
        { provider: 'anthropic', id: 'claude-haiku-5-5', api: AM },
      ]),
      readFile: files({ [authGlobalConfigPath('/agent')]: '{"providers":["anthropic-2"]}' }),
    });
    expect([...r.collisions]).toEqual([['claude-sonnet-5', ['anthropic', 'anthropic-2']]]);
    expect(r.warnings.some((w) => w.includes('more than one subscription provider'))).toBe(true);
  });

  it('a named but unregistered provider warns; malformed auth config warns; neither throws', async () => {
    const r = await discoverSubscriptionProviders({
      ...base,
      trusted: true,
      registry: registry({ anthropic: OAT }, []),
      readFile: files({
        [authGlobalConfigPath('/agent')]: '{"providers":["ghost", 3, ""]}',
        [authProjectConfigPath('/proj')]: '{oops',
      }),
    });
    expect(r.subscription).toEqual(['anthropic']);
    expect(r.warnings.some((w) => w.includes('"ghost"'))).toBe(true);
    expect(r.warnings.some((w) => w.includes('invalid JSON'))).toBe(true);
  });

  it('a token lookup that throws counts as no token', async () => {
    const reg = registry({ anthropic: OAT }, []);
    reg.getApiKeyForProvider = async () => {
      throw new Error('keychain locked');
    };
    const r = await discoverSubscriptionProviders({ ...base, trusted: false, registry: reg, readFile: files({}) });
    expect(r.subscription).toEqual([]);
  });

  it('no result field contains a token', async () => {
    const r = await discoverSubscriptionProviders({
      ...base,
      trusted: false,
      registry: registry({ anthropic: OAT }, [{ provider: 'anthropic', id: 'm', api: AM }]),
      readFile: files({}),
    });
    expect(JSON.stringify({ ...r, collisions: [...r.collisions] })).not.toContain('oat01');
  });
});
