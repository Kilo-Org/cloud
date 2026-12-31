import { WEB_POLICY_PRODUCTION_SECRETS } from '@kilocode/sts-contracts';

// A policy grants the admin-actions feed webhook before the manager publishes it. The feed treats
// an empty value as "channel not configured", so this window is a silent no-op rather than a
// missing-secret failure on every `/admin` mutation. Without the Anthropic user profile hash key,
// no profiles are created and the admin page shows a warning. The two dedicated HMAC secrets are
// optional until provisioned: their signers fall back to NEXTAUTH_SECRET while the bundle holds no
// value for them.
const WEB_OPTIONAL_PRODUCTION_SECRETS = new Set<string>([
  'ADMIN_ACTIONS_FEED_SLACK_WEBHOOK_URL',
  'ANTHROPIC_USER_PROFILE_HASH_KEY',
  'CLOUD_AGENT_STREAM_TICKET_SECRET',
  'CONTRIBUTOR_CHAMPION_TEAM_EMAILS',
  'USER_DATA_EXPORT_DISPATCH_SECRET',
]);

/**
 * Every Web production secret is declared once with its enrollment requirement. Names the Web
 * production target enrolls; every other target keeps its environment values. The names come from
 * `services/sts/policy/web.yaml` `environmentGrants.production.secrets` through the generated
 * `WEB_POLICY_PRODUCTION_SECRETS` constant.
 */
export const WEB_PRODUCTION_SECRET_ENROLLMENT = Object.fromEntries(
  WEB_POLICY_PRODUCTION_SECRETS.map(name => [
    name,
    WEB_OPTIONAL_PRODUCTION_SECRETS.has(name) ? 'optional' : 'required',
  ])
) as Record<(typeof WEB_POLICY_PRODUCTION_SECRETS)[number], 'required' | 'optional'>;

export const WEB_PRODUCTION_SECRET_NAMES = Object.keys(
  WEB_PRODUCTION_SECRET_ENROLLMENT
) as (keyof typeof WEB_PRODUCTION_SECRET_ENROLLMENT)[];

export const WEB_OPTIONAL_SECRET_NAMES = Object.entries(WEB_PRODUCTION_SECRET_ENROLLMENT)
  .filter(([, requirement]) => requirement === 'optional')
  .map(([name]) => name);
