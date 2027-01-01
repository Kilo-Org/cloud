import {
  WEB_PRODUCTION_SECRET_NAMES as GENERATED_WEB_PRODUCTION_SECRET_NAMES,
  type WebProductionSecretName,
} from '@kilocode/sts-contracts';

export { WEB_PRODUCTION_SECRET_NAMES } from '@kilocode/sts-contracts';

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

type WebOptionalSecretName = (typeof WEB_OPTIONAL_SECRET_NAMES)[number];

export type WebProductionSecretEnrollment = {
  readonly [Name in WebProductionSecretName]: Name extends WebOptionalSecretName
    ? 'optional'
    : 'required';
};

const optionalSecretNames = new Set<string>(WEB_OPTIONAL_SECRET_NAMES);

/** Kept for callers that read the per-secret enrollment requirement. */
export const WEB_PRODUCTION_SECRET_ENROLLMENT = Object.fromEntries(
  GENERATED_WEB_PRODUCTION_SECRET_NAMES.map(name => [
    name,
    optionalSecretNames.has(name) ? 'optional' : 'required',
  ])
) as WebProductionSecretEnrollment;
