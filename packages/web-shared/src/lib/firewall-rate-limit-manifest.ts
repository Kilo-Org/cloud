/**
 * Typed Vercel Firewall SDK rate-limit rule IDs per Vercel project.
 *
 * GENERATED from `vercel-firewall-rules.json` in this directory by
 * `node scripts/firewall-rule-inventory.mjs --write`. Do not edit by hand.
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
  'uts-browser-start',
] as const;

export type WebFirewallRateLimitId = (typeof WEB_FIREWALL_RATE_LIMIT_IDS)[number];

export const WEB_FIREWALL_RATE_LIMIT_WINDOWS_SECONDS: Record<WebFirewallRateLimitId, number> = {
  'passkey-authentication-options': 600,
  'passkey-authentication-verify': 600,
  'passkey-registration-options': 600,
  'admin-step-up-options': 60,
  'admin-step-up-verify': 60,
  'device-auth-deny': 60,
  'pages-member-search-searcher': 60,
  'pages-member-search-deployment': 60,
  'data-export-download-code': 3600,
  'magic-link-email': 3600,
  'sign-in-code-email-ip': 3600,
  'native-admission-challenge': 600,
  'native-token-address': 600,
  'native-token-user': 600,
  'uts-browser-start': 600,
};

export const AI_GATEWAY_FIREWALL_RATE_LIMIT_IDS = [
  'gateway-inference',
  'free-model-inference',
  'free-model-inference-user',
] as const;

export type AiGatewayFirewallRateLimitId = (typeof AI_GATEWAY_FIREWALL_RATE_LIMIT_IDS)[number];

export const AI_GATEWAY_FIREWALL_RATE_LIMIT_WINDOWS_SECONDS: Record<
  AiGatewayFirewallRateLimitId,
  number
> = {
  'gateway-inference': 60,
  'free-model-inference': 3600,
  'free-model-inference-user': 3600,
};
