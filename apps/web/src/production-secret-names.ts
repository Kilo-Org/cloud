import { WEB_PRODUCTION_SECRET_NAMES } from '@kilocode/sts-contracts';

/**
 * Every Web production secret is generated from `services/sts/policy/web.yaml` by
 * `services/sts/scripts/compile-policies.mjs`. Names the Web production target enrolls; every
 * other target keeps its environment values.
 */
export { WEB_PRODUCTION_SECRET_NAMES };

export type WebProductionSecretName = (typeof WEB_PRODUCTION_SECRET_NAMES)[number];

// A policy grants the admin-actions feed webhook before the manager publishes it. The feed treats
// an empty value as "channel not configured", so this window is a silent no-op rather than a
// missing-secret failure on every `/admin` mutation. Without the Anthropic user profile hash key,
// no profiles are created and the admin page shows a warning. The two dedicated HMAC secrets are
// optional until provisioned: their signers fall back to NEXTAUTH_SECRET while the bundle holds no
// value for them.
export const WEB_OPTIONAL_SECRET_NAMES = [
  'ADMIN_ACTIONS_FEED_SLACK_WEBHOOK_URL',
  'ANTHROPIC_USER_PROFILE_HASH_KEY',
  'CLOUD_AGENT_STREAM_TICKET_SECRET',
  'CONTRIBUTOR_CHAMPION_TEAM_EMAILS',
  'USER_DATA_EXPORT_DISPATCH_SECRET',
] as const satisfies readonly WebProductionSecretName[];
