/**
 * pi-smart-router-anthropic-quota: Anthropic subscription quota feed.
 *
 * Opt-in: inert unless `anthropic_quota.enabled` is true in
 * `<agentDir>/extensions/smart-router/config.json` (or a trusted project's
 * `.pi/extensions/smart-router/config.json`). Writes
 * `<agentDir>/state/anthropic-quota.json`; never touches routing.
 */

import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';

import { registerAnthropicQuotaExtension } from './runtime.js';

export default function anthropicQuotaExtension(pi: ExtensionAPI): void {
  registerAnthropicQuotaExtension(pi, { getAgentDir });
}
