/**
 * Deterministic guidance for a new `/admin/secrets` key name.
 *
 * This module operates strictly on key names and folders. It never inspects
 * secret values, and every hint is a pure function of the name the requester
 * is about to create.
 */
import {
  SECRET_CRUD_REFUSAL_REASONS,
  type SecretCrudRefusalReason,
  type SecretCrudResult,
} from '@kilocode/sts-contracts';
import { STEP_UP_REQUIRED_ERROR } from '@/lib/admin/admin-error-codes';

export type SecretCrudUiErrorCode =
  | SecretCrudRefusalReason
  | Exclude<SecretCrudResult['status'], 'ok' | 'refused' | 'unavailable'>
  | typeof STEP_UP_REQUIRED_ERROR;

export type SecretKeyHintKind = 'non_secret' | 'tokenless' | 'infisical_integration';
export type SecretKeyHintSeverity = 'error' | 'warning' | 'info';

export type SecretKeyHint = {
  kind: SecretKeyHintKind;
  severity: SecretKeyHintSeverity;
  code: string;
  title: string;
  detail: string;
};

export type LiveTokenlessPath = {
  title: string;
  detail: string;
};

export const LIVE_TOKENLESS_PATHS: readonly LiveTokenlessPath[] = [
  {
    title: 'Vercel OIDC to GCP WIF',
    detail:
      'apps/web deploys on Vercel can exchange its Vercel OIDC token for short-lived GCP credentials through Workload Identity Federation, including Cloud KMS access, without a stored service-account key.',
  },
  {
    title: 'GitHub OIDC',
    detail:
      'GitHub Actions jobs authenticate tokenlessly through the github-oidc policies in services/sts/policy/*.yaml.',
  },
  {
    title: 'STS short-lived service tokens',
    detail:
      'Workloads call POST /v1/token (SecretsBroker.mintTokens) to mint a short-lived service token instead of holding a long-lived secret.',
  },
  {
    title: 'Cloudflare Service Bindings',
    detail:
      'A Worker can call another Worker through a Service Binding (props.caller) with authenticated caller identity and no shared secret value.',
  },
  {
    title: 'STS 1-hour Cloudflare deploy tokens',
    detail:
      'The cloudflare-deploy grant mints one-hour Cloudflare deploy tokens for CI instead of storing a permanent Cloudflare API token.',
  },
  {
    title: 'STS 1-hour GitHub App installation tokens',
    detail:
      'The github-app-token grant mints one-hour GitHub App installation tokens instead of storing app private keys or personal tokens.',
  },
];

export const LIVE_INFISICAL_FEATURES: readonly LiveTokenlessPath[] = [
  {
    title: 'Dynamic Secrets — PostgreSQL',
    detail:
      'STS POST /v1/ci/db-migration-lease issues short-lived CI/operator PostgreSQL leases on demand, so no durable database password needs to be stored.',
  },
  {
    title: 'Automated Secret Rotation — GCP service account keys',
    detail:
      'Infisical rotates GCP service account keys automatically for the rotations already configured in project kilo.',
  },
  {
    title: 'Secret Syncs',
    detail:
      'Secret Syncs push stored values to their destinations automatically; enable a sync instead of copying a value by hand.',
  },
];

export const ADDITIONAL_INFISICAL_DYNAMIC_SECRETS: readonly string[] = [
  'Neon',
  'AWS IAM',
  'GCP IAM',
  'OpenRouter (with per-lease spend limits)',
  'Redis',
  'ClickHouse',
  'OAuth 2.0',
  'Tailscale',
];

export const ADDITIONAL_INFISICAL_AUTOMATED_ROTATION: readonly string[] = [
  'Stripe restricted keys',
  'OpenAI service accounts',
  'OpenRouter',
  'Cloudflare API tokens and R2 keys',
  'AWS IAM',
  'Datadog API and App keys',
  'Fireworks',
  'PostgreSQL, Redis, and Supabase',
  'Okta, Auth0, and GitLab',
];

export function isPublicBrowserKey(key: string): boolean {
  return /^NEXT_PUBLIC_/i.test(key.trim());
}

const NON_SECRET_SUFFIX =
  /_(URL|URI|HOST|HOSTNAME|DOMAIN|ENDPOINT|PORT|REGION|ENV|FLAG|ENABLED|DISABLED|TIMEOUT|TTL|LIMIT|MODEL|PROJECT_ID|ORG_ID)$/;

const CREDENTIAL_BEARING_URL =
  /(^|_)(DATABASE|POSTGRES|POSTGRESQL|PG|MYSQL|REDIS|MONGO|MONGODB|AMQP|RABBITMQ|KAFKA|CLICKHOUSE|NEON|DB|REPLICA)([A-Z0-9_]*)(URL|URI)$|CONNECTION_STRING|DSN|WEBHOOK_URL/i;

const TOKENLESS_PATTERNS: readonly RegExp[] = [
  /^(GCP|GOOGLE)_/,
  /^AWS_/,
  /^(GITHUB|GH)_/,
  /^(CLOUDFLARE|CF)_.*DEPLOY/,
  /(^|_)INTERNAL_/,
  /_SERVICE_TOKEN$/,
  /_SHARED_SECRET$/,
];

const INFISICAL_PATTERNS: readonly RegExp[] = [
  /(POSTGRES|DATABASE|DB_|NEON|REDIS)/,
  /(STRIPE_|OPENAI_|OPENROUTER_|FIREWORKS_|DATADOG_|DD_|SUPABASE_|CLOUDFLARE_|CF_|R2_|OKTA_|AUTH0_|GITLAB_)/,
];

export function analyzeNewSecretKey(key: string): SecretKeyHint[] {
  const normalized = key.trim().toUpperCase();
  if (normalized === '') return [];

  if (isPublicBrowserKey(normalized)) {
    return [
      {
        kind: 'non_secret',
        severity: 'error',
        code: 'next_public_var',
        title: 'NEXT_PUBLIC_* values are public, never secrets',
        detail:
          'A NEXT_PUBLIC_* variable is shipped to every browser and every visitor can read it. Put it in Vercel environment variables (or wrangler.jsonc for Workers); only secret values belong in Infisical.',
      },
    ];
  }

  const hints: SecretKeyHint[] = [];

  if (NON_SECRET_SUFFIX.test(normalized) && !CREDENTIAL_BEARING_URL.test(normalized)) {
    hints.push({
      kind: 'non_secret',
      severity: 'warning',
      code: 'likely_non_secret',
      title: 'This name looks like non-secret configuration',
      detail:
        'URLs without embedded credentials, hosts, domains, ports, regions, flags, timeouts, model names, and project or org IDs are not secrets. Put non-secret values in Vercel environment variables (or wrangler.jsonc for Workers); keep credential-bearing connection URLs and secret webhook URLs in Infisical.',
    });
  }

  if (TOKENLESS_PATTERNS.some(pattern => pattern.test(normalized))) {
    hints.push({
      kind: 'tokenless',
      severity: 'info',
      code: 'tokenless_candidate',
      title: 'Consider tokenless access first',
      detail:
        'This name may not need a stored secret at all. Prefer OIDC / GCP Workload Identity Federation, STS short-lived service tokens (POST /v1/token), Cloudflare Service Bindings, or an STS dynamic grant (cloudflare-deploy, github-app-token, github-oidc) before creating a long-lived value.',
    });
    return hints;
  }

  if (INFISICAL_PATTERNS.some(pattern => pattern.test(normalized))) {
    hints.push({
      kind: 'infisical_integration',
      severity: 'info',
      code: 'infisical_integration',
      title: 'Check the Infisical integration first',
      detail:
        'Infisical may handle this credential for you: Dynamic Secrets (short-lived leases), Automated Secret Rotation, or Secret Syncs. Ask a super-admin to set up the integration instead of storing a durable value.',
    });
  }

  return hints;
}

const REFUSAL_GUIDANCE: Readonly<Record<SecretCrudUiErrorCode, string>> = {
  undeclared_in_production_policy:
    'This key is not declared in the production STS policy yet. A new production secret must first be declared in services/sts/policy/<workload>.yaml (or declared for /shared readers) through a reviewed PR and deployed by STS before it can be created here. Ask a super-admin if OIDC / a dynamic grant fits better than a stored value.',
  folder_not_canonical_owner:
    'This folder is not the canonical owner for this key. Create the secret in its workload folder (/workloads/<workload>), its CI folder (/ci/<workload>) for GitHub OIDC jobs, or in /shared if every reader shares it, and make sure services/sts/policy/<workload>.yaml declares the key for that folder.',
  minting_folder_blocked:
    'The /ci/minting folder is never reachable through secret creation. Choose the workload folder (/workloads/<workload>), the CI folder (/ci/<workload>), or /shared instead.',
  duplicate_of_shared:
    'A /shared secret already holds this value. Reference the shared secret instead of creating a duplicate, or ask a super-admin to confirm the duplicate is intentional.',
  reference_not_allowed:
    'STS refused a reference value for this write. Reference the shared secret by name instead of pasting a reference as the value, or ask a super-admin for help.',
  already_exists:
    'This key already exists in the folder. Use the update operation to change its value instead of creating it again.',
  not_found:
    'This key was not found in the folder. Check the folder and key name, or create it with the create operation.',
  duplicate_pending_request:
    'A request for this key is already pending approval. Wait for that request to settle instead of opening a second one.',
  still_referenced_in_policy:
    'This key is still referenced in services/sts/policy/*.yaml or by a stored ${...} secret reference in Infisical. Remove the policy declaration (via a reviewed PR) and update any secret that references this key before deleting it.',
  imported_by_folder:
    'Another folder imports this secret. Change the importing folder to its own copy first, or ask a super-admin to move the import.',
  invalid_reference_value:
    'The value looks like a reference but is not a valid one. Paste the real secret value, or reference the shared secret by name.',
  incomplete_visibility:
    'STS settled this approval as failed because it could not confirm the full visibility of this secret. Resolve the /shared visibility, then submit a new production change request.',
  historical_index_warming_up:
    'STS is still warming up its historical index for this check. Wait a moment and retry.',
  axiom_unavailable:
    'The usage check behind this decision is unavailable. Wait a moment and retry, or ask a super-admin if it keeps failing.',
  slot_expired:
    'The approval for this blind write expired before the value was submitted. Submit a new production change request and have it approved again.',
  slot_consumed:
    'This approval already carried its blind write. If the value still needs to be written, submit a new production change request and have it approved again.',
  slot_invalid:
    'This approval can no longer carry a blind write. Refresh the page and retry submitting the value on the still-active approval.',
  not_requester: 'Only the person who submitted this request can execute it.',
  request_not_pending:
    'This request is no longer pending. Refresh the page and check its current state before retrying.',
  request_not_awaiting_write:
    'This request is no longer awaiting its blind write. Refresh the page and check its current state before retrying.',
  self_approval:
    'A requester cannot approve their own production change. Ask a different super-admin to approve it.',
  not_super_admin: 'This action needs a super-admin. Ask a super-admin to perform it.',
  not_staff:
    'Changing dev secrets and every production action is limited to the secret-CRUD staff allowlist. Every Kilo admin can list, reveal, and export dev secrets. Ask a super-admin to add you.',
  not_in_production:
    'Dev secrets mirror production: this folder and key do not exist in production, so STS refused the dev copy. Create the production secret first (Production tab → Request a production change), or use the exact folder and key production uses.',
  requester_limit_reached:
    'You already have 5 active production change requests. Wait for an existing request to settle (approved and executed, rejected, or expired) before submitting another one.',
  recent_reads_in_axiom:
    'This delete was blocked because a recent delivery was detected: either Axiom audit records (744-hour window: 720-hour silence proof plus 24-hour revalidation margin) or a workload\u2019s local BundleDO delivery tail (unrelayed deliveries plus the last 24 hours of relayed deliveries) shows this key was read recently. Stop every workload from reading it, then wait until it has been unread for the full window before deleting it.',
  identity_rejected:
    'STS rejected the staff session before accepting this request. Refresh the page or sign in again, then retry.',
  invalid_request:
    'STS rejected the request shape before changing any approval. Check your input and retry.',
  approver_revoked:
    'The original approver is no longer an active super-admin, so this approval cannot execute. Have an active super-admin use Revoke approval to release the key, then submit and approve a fresh request.',
  decision_binding_mismatch:
    'The staff token did not match this blind-write request or value. Refresh the page and submit the blind write again.',
  operation_mismatch:
    'This request does not match the selected action. Refresh the page and use the matching action for its operation.',
  duplicate_approver:
    'This super-admin already approved this request. Ask a different super-admin to approve it.',
  step_up_stale:
    'Your fresh Kilo sign-in expired before STS accepted it. Sign in again in this browser, then retry.',
  approval_challenge_invalid:
    'The approval confirmation was invalid or expired. Refresh the page and start the approval again.',
  approval_replayed:
    'This approval confirmation was already used. Refresh the page and check the request\u2019s current state.',
  already_executing:
    'This request is already executing. Wait for it to finish, then refresh the page to see its result.',
  scope_mismatch:
    'The verified staff token was issued for a different scope. Sign in again in this browser, then retry.',
  not_configured:
    'STS secret management is not configured for this environment. Ask a super-admin to configure it.',
  [STEP_UP_REQUIRED_ERROR]:
    'A fresh Kilo sign-in is required before this change can continue. Sign in again in this browser, then retry.',
};

/**
 * Maps an STS refusal reason (or a message carrying one) to plain-English
 * next steps. Unknown reasons pass through unchanged so callers never lose
 * the original failure text.
 */
export function formatSecretCrudRefusal(
  reason: string,
  folder: string,
  operation?: 'write' | 'delete' | 'export'
): string {
  const code = (Object.keys(REFUSAL_GUIDANCE) as SecretCrudUiErrorCode[]).find(
    candidate => reason.trim() === candidate || reason.includes(candidate)
  );
  if (code === undefined) return reason;
  const guidance =
    code === 'incomplete_visibility' && operation === 'delete'
      ? 'STS could not confirm full visibility of this secret and released the delete claim, so this approval stays active. Resolve the visibility issue and retry deleting.'
      : code === 'incomplete_visibility' && operation === 'export'
        ? 'STS refused this dev export: a secret in one of the exported dev folders is not visible to the dev CRUD identity. Grant it read access, then download again; no folders were exported.'
        : REFUSAL_GUIDANCE[code];
  const folderNote = folder.trim() === '' ? '' : ` Folder: ${folder.trim()}.`;
  return `${guidance}${folderNote}`;
}

const PRE_CLAIM_BLIND_WRITE_REFUSALS: ReadonlySet<SecretCrudUiErrorCode> = new Set([
  'reference_not_allowed',
  'slot_invalid',
  STEP_UP_REQUIRED_ERROR,
  'not_requester',
  'identity_rejected',
  'invalid_request',
  'approver_revoked',
  'operation_mismatch',
  'decision_binding_mismatch',
]);

/**
 * True when an execute-write refusal happens before `consumeSlot`, leaving the
 * approval row active so the admin UI should keep the blind-write form open.
 */
export function isPreClaimBlindWriteRefusal(reason: string): boolean {
  return PRE_CLAIM_BLIND_WRITE_REFUSALS.has(reason as SecretCrudUiErrorCode);
}

const DELETE_KEEP_ACTIVE_REFUSALS: ReadonlySet<SecretCrudUiErrorCode> = new Set([
  STEP_UP_REQUIRED_ERROR,
  'not_requester',
  'identity_rejected',
  'invalid_request',
  'approver_revoked',
  'operation_mismatch',
  'incomplete_visibility',
  'axiom_unavailable',
  'historical_index_warming_up',
  'still_referenced_in_policy',
  'imported_by_folder',
]);

/**
 * True when an execute-delete refusal leaves the approval row active, so the
 * admin UI should not tell the admin to refresh and avoid retrying blindly.
 */
export function isKeepActiveDeleteRefusal(reason: string): boolean {
  return DELETE_KEEP_ACTIVE_REFUSALS.has(reason as SecretCrudUiErrorCode);
}

const VALIDATE_NON_RETRYABLE_REFUSALS: ReadonlySet<SecretCrudRefusalReason> = new Set(
  SECRET_CRUD_REFUSAL_REASONS.filter(
    reason =>
      reason === 'undeclared_in_production_policy' ||
      reason === 'folder_not_canonical_owner' ||
      reason === 'minting_folder_blocked'
  )
);

/**
 * True when a validate error message carries a refusal that retrying cannot
 * resolve, so the admin UI should show guidance instead of a Retry button.
 */
export function isNonRetryableValidateRefusal(message: string): boolean {
  for (const code of VALIDATE_NON_RETRYABLE_REFUSALS) {
    if (message.includes(code)) return true;
  }
  return false;
}
