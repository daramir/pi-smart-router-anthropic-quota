/**
 * Golden routing suite: the upstream baseline.
 *
 * Freezes today's routing decisions so later work can prove that, with no
 * config file (and with `{ "version": 1 }`), routing is unchanged. Each
 * scenario runs on its own router built the way the pi extension builds it
 * (`createDispatchOptions` + `createRouterFromFleet`), on a frozen fleet from
 * `fixtures/fleet.json`, with requests built by the extension's own
 * `buildRoutingRequest` from pi-shaped messages.
 *
 * Deterministic by construction:
 * - `Date` is pinned (SAAR idle timers, DeepSeek/Z.ai peak pricing);
 * - every `SMART_ROUTER_*` env var is cleared, so typed judgment is off;
 * - HyDRA uses a recorded requirement vector per prompt instead of ONNX;
 * - hardware probe and local runtime are stubbed (no zero-tier models anyway).
 *
 * Snapshotted per turn: selected_model_id, tier, stage, reason_code,
 * estimated_cost_usd, plus the request's turn_type and token estimate.
 * The decision's `features` sidecar and latency are not snapshotted.
 *
 * Re-record ONLY when rebasing onto a new upstream:
 *   npx vitest run tests/golden -u
 */
import { readFileSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  buildRoutingRequest,
} from '../../.pi/extensions/smart-router/routing-context.js';
import {
  createDispatchOptions,
  createOperatorAwareSessionPinner,
} from '../../.pi/extensions/smart-router/fleet-bootstrap.js';
import { createRouterFromFleet } from '../../src/index.js';
import { mapFleetFromRegistry, type PiModelInput } from '../../src/config/pi-model-mapper.js';
import { applyCatalogPricesToFleet } from '../../src/infrastructure/pricing/price-broker.js';
import { MemoryStore } from '../../src/infrastructure/persistence/memory-store.js';
import {
  HydraMatcher,
  type EmbeddingProvider,
  type RequirementVector,
} from '../../src/domain/matching/hydra-matcher.js';
import type { ModelProfile, PriceCatalog, RoutingRequest } from '../../src/domain/types/index.js';
import { CatalogPriceResolver } from '../../src/domain/pricing/resolver/catalog-price-resolver.js';
import type { PriceResolverPort } from '../../src/domain/pricing/resolver/port.js';

const FIXED_NOW = new Date('2026-11-14T12:00:00.000Z');

// ─── Frozen fleet and catalogs ───────────────────────────────────────────────

const FLEET_INPUT = (
  JSON.parse(readFileSync(new URL('./fixtures/fleet.json', import.meta.url), 'utf8')) as {
    models: PiModelInput[];
  }
).models;

/**
 * Production today: `price_cache` is empty, so prices come from the pi
 * registry. The mini catalog exercises the registry and override paths of
 * `resolvePrice` that price-resolver threading must keep identical.
 */
const CATALOGS: Record<string, PriceCatalog | null> = {
  'no-catalog': null,
  'mini-catalog': {
    registry_snapshot: {
      'anthropic/claude-sonnet-5-5': 6,
      'openrouter/moonshotai/kimi-k2.6': 1.2,
      'openrouter/deepseek/deepseek-v4-pro': 1.1,
    },
    user_overrides: { 'claude-haiku-5-5': 0.2 },
    last_updated: '2026-11-14T00:00:00.000Z',
    source: 'registry',
  },
};

function buildFleet(catalog: PriceCatalog | null): ModelProfile[] {
  return applyCatalogPricesToFleet(mapFleetFromRegistry(FLEET_INPUT), catalog);
}

// ─── pi-shaped message builders ──────────────────────────────────────────────

type Vec = readonly [reasoning: number, code_gen: number, tool_use: number];
type Msg = Record<string, unknown>;

let callSeq = 0;
const user = (text: string): Msg => ({ role: 'user', content: text, timestamp: 0 });
function assistant(
  text: string,
  opts: { tools?: string[]; input?: number; cacheRead?: number; cacheWrite?: number } = {},
): Msg {
  const input = opts.input ?? 1_000;
  const cacheRead = opts.cacheRead ?? 0;
  const cacheWrite = opts.cacheWrite ?? 0;
  return {
    role: 'assistant',
    content: [
      { type: 'text', text },
      ...(opts.tools ?? []).map((name) => ({ type: 'toolCall', id: `call-${++callSeq}`, name, arguments: {} })),
    ],
    api: 'anthropic-messages',
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    usage: {
      input,
      output: 200,
      cacheRead,
      cacheWrite,
      totalTokens: input + 200 + cacheRead + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: opts.tools?.length ? 'toolUse' : 'stop',
    timestamp: 0,
  };
}
const toolResult = (name: string, text: string, isError = false): Msg => ({
  role: 'toolResult',
  toolCallId: `call-${callSeq}`,
  toolName: name,
  content: [{ type: 'text', text }],
  isError,
  timestamp: 0,
});

// ─── Scenarios ───────────────────────────────────────────────────────────────

interface Turn {
  /** Messages appended to the session transcript before this turn routes. */
  readonly add: readonly Msg[];
  /** Requirement vector the (stubbed) HyDRA embedder returns for this turn's prompt. */
  readonly req?: Vec;
  readonly turnType?: 'subagent';
  readonly force?: string;
  readonly compaction?: boolean;
}
interface Scenario {
  readonly name: string;
  readonly turns: readonly Turn[];
}

const BIG = { cacheRead: 120_000 }; // > 100k via the SP-302 usage floor
const HUGE = { cacheRead: 230_000 }; // above claude-sonnet-4-5's 200k window
const FILL = 'x'.repeat(4_000);

const SCENARIOS: readonly Scenario[] = [
  { name: 'trivial-format', turns: [{ add: [user('Format this JSON file')], req: [0.2, 0.3, 0.2] }] },
  { name: 'trivial-lint', turns: [{ add: [user('Run the linter')], req: [0.2, 0.2, 0.4] }] },
  { name: 'typo', turns: [{ add: [user('Fix this typo in the README')], req: [0.15, 0.25, 0.1] }] },
  {
    name: 'planning-small',
    turns: [{ add: [user('Plan the migration of the auth module to OAuth2 with refresh tokens')], req: [0.85, 0.6, 0.5] }],
  },
  {
    name: 'architect',
    turns: [{ add: [user('Architect a real-time event sourcing system with CQRS and snapshots')], req: [0.95, 0.7, 0.4] }],
  },
  {
    name: 'planning-large-context',
    turns: [
      {
        add: [user('Explain the repository layout'), assistant('It is a monorepo.', BIG), user('Design the plugin system for the new loader')],
        req: [0.9, 0.7, 0.5],
      },
    ],
  },
  {
    name: 'main-loop-medium',
    turns: [{ add: [user('Fix the failing test in the payments module; the mock clock drifts')], req: [0.6, 0.7, 0.6] }],
  },
  {
    name: 'main-loop-codegen',
    turns: [{ add: [user('Implement an LRU cache with TTL in TypeScript with full tests')], req: [0.6, 0.9, 0.5] }],
  },
  {
    name: 'main-loop-tooluse',
    turns: [{ add: [user('Find every caller of parseConfig and update the call sites')], req: [0.5, 0.6, 0.9] }],
  },
  {
    name: 'main-loop-large-context',
    turns: [
      {
        add: [user('Read the logs'), assistant('Read 40 files.', BIG), user('Now refactor the retry logic accordingly')],
        req: [0.7, 0.8, 0.6],
      },
    ],
  },
  {
    name: 'main-loop-huge-context',
    turns: [
      {
        add: [user('Load everything'), assistant('Loaded.', HUGE), user('Summarise the failure modes across all services')],
        req: [0.7, 0.5, 0.4],
      },
    ],
  },
  {
    name: 'long-transcript-chars',
    turns: [{ add: [user(`Review this diff:\n${FILL.repeat(10)}`)], req: [0.6, 0.6, 0.4] }],
  },
  {
    name: 'tool-loop-pinned',
    turns: [
      { add: [user('Update the changelog and bump the version')], req: [0.5, 0.6, 0.7] },
      { add: [assistant('Reading.', { tools: ['read'] }), toolResult('read', 'CHANGELOG contents')] },
      { add: [assistant('Editing.', { tools: ['edit'] }), toolResult('edit', 'ok')] },
      { add: [assistant('Bumping.', { tools: ['bash'] }), toolResult('bash', 'version 1.3.1')] },
    ],
  },
  {
    name: 'tool-failure-loop',
    turns: [
      { add: [user('Make the integration tests pass')], req: [0.6, 0.7, 0.7] },
      { add: [assistant('Running.', { tools: ['bash'] }), toolResult('bash', 'FAIL auth.test.ts', true)] },
      { add: [assistant('Retrying.', { tools: ['bash'] }), toolResult('bash', 'FAIL auth.test.ts', true)] },
      { add: [assistant('Retrying.', { tools: ['bash'] }), toolResult('bash', 'FAIL auth.test.ts', true)] },
      { add: [assistant('Retrying.', { tools: ['bash'] }), toolResult('bash', 'FAIL auth.test.ts', true)] },
    ],
  },
  {
    name: 'tool-result-large-context',
    turns: [
      { add: [user('Search the codebase for the deprecated API'), assistant('Searching.', { ...BIG, tools: ['grep'] }), toolResult('grep', '312 matches')], req: [0.4, 0.4, 0.8] },
    ],
  },
  {
    name: 'multi-turn-session',
    turns: [
      { add: [user('What does this repo do?')], req: [0.3, 0.2, 0.3] },
      { add: [assistant('It routes LLM requests.'), user('Design a quota-aware pricing stage for it')], req: [0.9, 0.7, 0.4] },
      { add: [assistant('Here is a plan.'), user('Rename the variable foo to bar')], req: [0.2, 0.4, 0.3] },
      { add: [assistant('Done.'), user('Now implement the pricing stage with tests')], req: [0.7, 0.9, 0.6] },
    ],
  },
  { name: 'subagent-small', turns: [{ add: [user('List the files under src/config')], req: [0.2, 0.2, 0.6], turnType: 'subagent' }] },
  {
    name: 'subagent-hard',
    turns: [{ add: [user('Investigate why the scheduler deadlocks under load')], req: [0.85, 0.7, 0.6], turnType: 'subagent' }],
  },
  { name: 'force-opus', turns: [{ add: [user('Rename a variable')], req: [0.2, 0.3, 0.2], force: 'claude-opus-5-5' }] },
  { name: 'force-unknown', turns: [{ add: [user('Rename a variable please')], req: [0.2, 0.3, 0.2], force: 'no-such-model' }] },
  {
    name: 'force-then-continue',
    turns: [
      { add: [user('Draft the release notes')], req: [0.4, 0.3, 0.2], force: 'deepseek/deepseek-v4-pro' },
      { add: [assistant('Drafted.'), user('Tighten the wording')], req: [0.3, 0.2, 0.2] },
    ],
  },
  {
    name: 'compaction',
    turns: [
      { add: [user('Refactor the storage layer')], req: [0.6, 0.8, 0.6] },
      { add: [assistant('Refactoring.', BIG), user('Continue')], req: [0.5, 0.6, 0.5], compaction: true },
    ],
  },
  { name: 'empty-transcript', turns: [{ add: [] }] },
  { name: 'unknown-requirements', turns: [{ add: [user('hello there')] }] },
];

const TURN_COUNT = SCENARIOS.reduce((n, s) => n + s.turns.length, 0);

// ─── Stubbed HyDRA embedder ──────────────────────────────────────────────────

const REQUIREMENTS: [string, RequirementVector][] = [];
for (const s of SCENARIOS) {
  for (const t of s.turns) {
    const last = [...t.add].reverse().find((m) => m['role'] === 'user');
    if (last && t.req) {
      REQUIREMENTS.push([String(last['content']), { reasoning: t.req[0], code_gen: t.req[1], tool_use: t.req[2] }]);
    }
  }
}
REQUIREMENTS.sort((a, b) => b[0].length - a[0].length); // longest prompt wins
const DEFAULT_REQ: RequirementVector = { reasoning: 0.5, code_gen: 0.5, tool_use: 0.5 };

const embedder: EmbeddingProvider = {
  extractRequirements: async (text: string) =>
    REQUIREMENTS.find(([prompt]) => text.includes(prompt))?.[1] ?? DEFAULT_REQ,
  dispose: async () => undefined,
};

// ─── Runner ──────────────────────────────────────────────────────────────────

interface GoldenRow {
  readonly turn: string;
  readonly turn_type: string | undefined;
  readonly estimated_input_tokens: number | undefined;
  readonly selected_model_id: string;
  readonly tier: string;
  readonly stage: string;
  readonly reason_code: string;
  readonly estimated_cost_usd: number | null;
}

const OFFLINE = { available: false, hasLoadedModel: false, latencyMs: 0 } as const;

async function runScenario(
  scenario: Scenario,
  catalog: PriceCatalog | null,
  priceResolver?: PriceResolverPort,
): Promise<GoldenRow[]> {
  const fleet = buildFleet(catalog);
  const store = new MemoryStore();
  const pinner = createOperatorAwareSessionPinner(store);
  const hydra = new HydraMatcher(embedder, { artifactCachePath: '.pi-smart-router/models/' });
  const router = createRouterFromFleet(fleet, {
    ...createDispatchOptions(store, pinner, hydra, catalog !== null ? { priceCatalog: catalog } : undefined),
    systemInfoProvider: async () => ({
      totalMemoryGb: 32,
      arch: 'arm64',
      platform: 'darwin',
      batteryLevel: null,
      isOnAcPower: true,
    }),
    localRuntime: {
      pingServices: async () => ({
        lmStudio: OFFLINE,
        ollama: OFFLINE,
        anyModelReady: false,
        combinedLatencyMs: 0,
      }),
    },
  });

  const sessionId = `golden-${scenario.name}`;
  const transcript: Msg[] = [];
  const rows: GoldenRow[] = [];
  for (const [i, turn] of scenario.turns.entries()) {
    transcript.push(...turn.add);
    const built = buildRoutingRequest({ messages: transcript } as never, { sessionId } as never);
    const request: RoutingRequest = {
      ...built,
      request_id: `${scenario.name}#${i}`,
      ...(turn.turnType ? { turn_type: turn.turnType } : {}),
      ...(turn.force ? { force_model_id: turn.force } : {}),
      ...(turn.compaction ? { compaction_flag: true } : {}),
    };
    const d = await router.dispatch.dispatch(request, priceResolver ? { priceResolver } : undefined);
    rows.push({
      turn: request.request_id,
      turn_type: request.turn_type,
      estimated_input_tokens: request.estimated_input_tokens,
      selected_model_id: d.selected_model_id,
      tier: d.tier,
      stage: d.stage,
      reason_code: d.reason_code,
      estimated_cost_usd:
        d.estimated_cost_usd === undefined ? null : Number(d.estimated_cost_usd.toPrecision(10)),
    });
  }
  return rows;
}

// ─── Suite ───────────────────────────────────────────────────────────────────

const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('SMART_ROUTER_')) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  }
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(FIXED_NOW);
  if (process.env['GOLDEN_SHOW_WARN'] !== '1') vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterAll(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.assign(process.env, savedEnv);
});

describe('golden routing parity with upstream', () => {
  it('records at least 30 turns', () => {
    expect(TURN_COUNT).toBeGreaterThanOrEqual(30);
  });

  for (const [catalogName, catalog] of Object.entries(CATALOGS)) {
    it(`matches the baseline snapshot (${catalogName})`, async () => {
      const golden: Record<string, GoldenRow[]> = {};
      for (const scenario of SCENARIOS) golden[scenario.name] = await runScenario(scenario, catalog);
      await expect(`${JSON.stringify(golden, null, 2)}\n`).toMatchFileSnapshot(
        `./__snapshots__/routing-parity.${catalogName}.json`,
      );
    });
  }

  // An explicit per-request CatalogPriceResolver must route exactly like the default.
  for (const [catalogName, catalog] of Object.entries(CATALOGS)) {
    it(`explicit CatalogPriceResolver per request equals the baseline (${catalogName})`, async () => {
      const golden: Record<string, GoldenRow[]> = {};
      for (const scenario of SCENARIOS) {
        golden[scenario.name] = await runScenario(scenario, catalog, new CatalogPriceResolver(catalog));
      }
      await expect(`${JSON.stringify(golden, null, 2)}\n`).toMatchFileSnapshot(
        `./__snapshots__/routing-parity.${catalogName}.json`,
      );
    });
  }

  it('is deterministic: a second run gives the same rows', async () => {
    const a = await runScenario(SCENARIOS[15]!, null);
    const b = await runScenario(SCENARIOS[15]!, null);
    expect(b).toEqual(a);
  });
});
