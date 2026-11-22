/**
 * User config schema. Opt-in by existence: an absent
 * file or an absent section parses to these defaults, and every default leaves
 * its feature OFF.
 *
 * This is the ONLY file under `src/domain` allowed to mention config keys.
 * Domain code receives wired strategies/stages, never config.
 */

import { z } from 'zod';

import { TierSchema } from './schemas.js';

const Unit = z.number().gt(0).lte(1);

// ─── model_overrides ─────────────────────────────────────────────────────────

const CapabilityKeySchema = z.enum(['reasoning', 'code_gen', 'tool_use']);

export const ModelOverrideRuleSchema = z
  .object({
    /** Glob against "<provider>/<id>": `*` = any except "/", `**` = any incl. "/". */
    match: z.string().min(1),
    tier: TierSchema.optional(),
    capabilities: z
      .object({
        reasoning: z.number().min(0).max(1).optional(),
        code_gen: z.number().min(0).max(1).optional(),
        tool_use: z.number().min(0).max(1).optional(),
      })
      .strict()
      .optional(),
    quality_bias: z.number().min(-1).max(1).optional(),
    limits: z.object({ soft_max_input_tokens: z.number().int().positive().optional() }).strict().optional(),
    flags: z.object({ no_thinking: z.boolean().optional() }).strict().optional(),
    also_eligible: z
      .array(
        z
          .object({
            tier: TierSchema,
            when: z.object({ max_quota_multiplier: Unit }).strict(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

// ─── tier_selection ──────────────────────────────────────────────────────────

const Lambda = z.number().min(0);

export const TierSelectionSchema = z
  .object({
    mode: z.enum(['cheapest', 'quality_cost']).default('cheapest'),
    lambda_cost: z
      .object({
        planning: Lambda.default(0.5),
        tool_result: Lambda.default(0.5),
        subagent: Lambda.default(0.5),
        default: Lambda.default(0.5),
      })
      .strict()
      .prefault({}),
    quality_capability: z
      .object({
        planning: CapabilityKeySchema.default('reasoning'),
        tool_result: CapabilityKeySchema.default('tool_use'),
        subagent: CapabilityKeySchema.default('tool_use'),
        default: CapabilityKeySchema.default('reasoning'),
      })
      .strict()
      .prefault({}),
    cost_ref_per_1m: z.number().gt(0).default(15),
    tie_break: z.enum(['prefer_subscription', 'prefer_pay_per_token']).default('prefer_subscription'),
  })
  .strict();

// ─── pricing ─────────────────────────────────────────────────────────────────

export const PricingConfigSchema = z
  .object({
    tiered_pricing: z.object({ enabled: z.boolean().default(false) }).strict().prefault({}),
    soft_limit: z
      .object({
        enabled: z.boolean().default(false),
        from_price_tiers: z.boolean().default(true),
        margin: Unit.default(0.9),
      })
      .strict()
      .prefault({}),
  })
  .strict();

// ─── anthropic_quota ─────────────────────────────────────────────────────────

const PosInt = z.number().int().positive();

export const QuotaPollConfigSchema = z
  .object({
    min_interval_s: PosInt.default(300),
    assistant_turns: PosInt.default(5),
    user_turns: PosInt.default(3),
    await_on_prompt_ms: z.number().int().min(0).max(5000).default(1500),
    bootstrap_on_session_start: z.boolean().default(true),
    backoff_max_s: PosInt.default(3600),
  })
  .strict();

/** Pace settings per window kind. `seven_day` also covers family windows. */
const paceWindowSchema = (minElapsed: number) =>
  z
    .object({
      enabled: z.boolean().default(false),
      gain: z.number().min(0).default(1),
      tolerance: z.number().min(0).default(0.2),
      min_elapsed: z.number().gt(0).lte(1).default(minElapsed),
    })
    .strict();

export const QuotaPaceConfigSchema = z
  .object({
    five_hour: paceWindowSchema(0.1).prefault({}),
    seven_day: paceWindowSchema(1 / 7).prefault({}),
  })
  .strict();

export const QuotaMultiplierConfigSchema = z
  .object({
    exponent: z.number().gt(0).default(7),
    floor: Unit.default(0.1),
    steps: z.array(Unit).min(1).default([0.1, 0.25, 0.5, 1]),
    round: z.literal('up').default('up'),
    exclude_at: Unit.default(0.95),
    pace: QuotaPaceConfigSchema.prefault({}),
  })
  .strict()
  .superRefine((m, ctx) => {
    for (let i = 1; i < m.steps.length; i++) {
      if (!(m.steps[i]! > m.steps[i - 1]!)) {
        ctx.addIssue({ code: 'custom', path: ['steps'], message: 'steps must be strictly ascending' });
        break;
      }
    }
    if (m.floor > m.steps[0]!) {
      ctx.addIssue({ code: 'custom', path: ['floor'], message: 'floor must be ≤ steps[0]' });
    }
  });

export const AnthropicQuotaConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    poll: QuotaPollConfigSchema.prefault({}),
    multiplier: QuotaMultiplierConfigSchema.prefault({}),
    stale_after_s: PosInt.nullable().default(null),
    /** Lock length after a quota error that carries no retry delay. */
    lock_default_s: PosInt.default(300),
  })
  .strict();

// ─── Root ────────────────────────────────────────────────────────────────────

export const UserConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    model_overrides: z.array(ModelOverrideRuleSchema).default([]),
    tier_selection: TierSelectionSchema.prefault({}),
    pricing: PricingConfigSchema.prefault({}),
    anthropic_quota: AnthropicQuotaConfigSchema.prefault({}),
    calibration_log: z.object({ enabled: z.boolean().default(false) }).strict().prefault({}),
  })
  .strict();

export type UserConfig = z.infer<typeof UserConfigSchema>;
export type UserConfigInput = z.input<typeof UserConfigSchema>;
export type ModelOverrideRule = z.infer<typeof ModelOverrideRuleSchema>;
export type AnthropicQuotaUserConfig = z.infer<typeof AnthropicQuotaConfigSchema>;

export const DEFAULT_USER_CONFIG: UserConfig = UserConfigSchema.parse({});
