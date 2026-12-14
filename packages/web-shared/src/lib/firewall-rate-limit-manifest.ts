/**
 * Typed Vercel Firewall SDK rate-limit rule IDs per Vercel project.
 *
 * Kept in exact parity with `vercel-firewall-rules.json` in this directory
 * (enforced by `scripts/firewall-rule-inventory.test.mjs`). Add a new rule to
 * both files and provision it in the target Vercel project before merging.
 */

export const WEB_FIREWALL_RATE_LIMIT_IDS = [
  'passkey-authentication-options',
  'passkey-authentication-verify',
  'passkey-registration-options',
  'admin-step-up-options',
  'admin-step-up-verify',
  'device-auth-deny',
  'pages-member-search-searcher',
  'pages-member-search-deployment',
  'data-export-download-code',
  'magic-link-email',
  'sign-in-code-email-ip',
  'native-admission-challenge',
  'native-token-address',
  'native-token-user',
] as const;

export type WebFirewallRateLimitId = (typeof WEB_FIREWALL_RATE_LIMIT_IDS)[number];

export const AI_GATEWAY_FIREWALL_RATE_LIMIT_IDS = [
  'gateway-inference',
  'free-model-inference',
  'free-model-inference-user',
] as const;

export type AiGatewayFirewallRateLimitId = (typeof AI_GATEWAY_FIREWALL_RATE_LIMIT_IDS)[number];
