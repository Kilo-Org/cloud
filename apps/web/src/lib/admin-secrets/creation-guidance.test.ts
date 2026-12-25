import { describe, expect, it } from '@jest/globals';
import { SECRET_CRUD_REFUSAL_REASONS } from '@kilocode/sts-contracts';
import {
  APPROVAL_CONFIRMATION_EXPIRED_ERROR,
  STEP_UP_REQUIRED_ERROR,
} from '@/lib/admin/admin-error-codes';
import {
  ADDITIONAL_INFISICAL_AUTOMATED_ROTATION,
  ADDITIONAL_INFISICAL_DYNAMIC_SECRETS,
  LIVE_INFISICAL_FEATURES,
  LIVE_TOKENLESS_PATHS,
  analyzeNewSecretKey,
  formatSecretCrudRefusal,
  isKeepActiveDeleteRefusal,
  isNonRetryableValidateRefusal,
  isPreClaimBlindWriteRefusal,
  isPublicBrowserKey,
} from './creation-guidance';

describe('isPublicBrowserKey', () => {
  it('matches NEXT_PUBLIC_ case-insensitively after trimming', () => {
    expect(isPublicBrowserKey('NEXT_PUBLIC_FOO')).toBe(true);
    expect(isPublicBrowserKey(' next_public_api_url ')).toBe(true);
    expect(isPublicBrowserKey('MY_SECRET')).toBe(false);
    expect(isPublicBrowserKey('')).toBe(false);
  });
});

describe('analyzeNewSecretKey', () => {
  it('flags NEXT_PUBLIC_* as a non-secret error', () => {
    const hints = analyzeNewSecretKey('NEXT_PUBLIC_FOO');
    expect(hints).toHaveLength(1);
    expect(hints[0]).toMatchObject({
      kind: 'non_secret',
      severity: 'error',
      code: 'next_public_var',
    });
    expect(hints[0]?.detail).toContain('Vercel');
  });

  it.each([
    'APP_URL',
    'API_HOST',
    'SERVICE_DOMAIN',
    'REQUEST_TIMEOUT',
    'FEATURE_FLAG_XYZ_ENABLED',
    'LLM_MODEL',
    'ANALYTICS_PROJECT_ID',
    'TENANT_ORG_ID',
    'REGION_ENV',
    'APP_BASE_URL',
    'PUBLIC_API_URL',
  ])('flags %s as likely non-secret config', key => {
    const hints = analyzeNewSecretKey(key);
    expect(hints).toContainEqual(
      expect.objectContaining({
        kind: 'non_secret',
        severity: 'warning',
        code: 'likely_non_secret',
      })
    );
  });

  it.each([
    'DATABASE_URL',
    'POSTGRES_URL',
    'POSTGRES_REPLICA_US_URL',
    'POSTGRES_REPLICA_EU_URL',
    'FACTORY_DATABASE_URL',
    'FACTORY_DELETION_DATABASE_URL',
    'REDIS_URL',
    'REDIS_CACHE_URL',
    'BOUNCER_WATCH_REPLICA_URL',
    'WEBHOOK_URL',
    'MONGO_URI',
    'APP_DSN',
  ])('does not flag credential-bearing %s as non-secret', key => {
    const hints = analyzeNewSecretKey(key);
    expect(hints.some(hint => hint.code === 'likely_non_secret')).toBe(false);
  });

  it('exempts replica connection URLs but still flags replica flags', () => {
    expect(
      analyzeNewSecretKey('BOUNCER_WATCH_REPLICA_URL').some(
        hint => hint.code === 'likely_non_secret'
      )
    ).toBe(false);
    expect(analyzeNewSecretKey('POSTGRES_REPLICAS_DISABLED')).toContainEqual(
      expect.objectContaining({ code: 'likely_non_secret' })
    );
  });

  it.each([
    'GCP_SERVICE_ACCOUNT_KEY',
    'GOOGLE_CREDENTIALS',
    'AWS_ACCESS_KEY_ID',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'CLOUDFLARE_DEPLOY_TOKEN',
    'CF_DEPLOY_API_TOKEN',
    'INTERNAL_API_SECRET',
    'BILLING_SERVICE_TOKEN',
    'SHARED_SHARED_SECRET',
  ])('gives a tokenless hint for %s', key => {
    const hints = analyzeNewSecretKey(key);
    expect(hints).toContainEqual(
      expect.objectContaining({ kind: 'tokenless', code: 'tokenless_candidate' })
    );
  });

  it.each([
    'POSTGRES_PASSWORD',
    'DATABASE_PASSWORD',
    'DB_PASSWORD',
    'NEON_API_KEY',
    'REDIS_PASSWORD',
    'STRIPE_SECRET_KEY',
    'OPENAI_API_KEY',
    'OPENROUTER_API_KEY',
    'FIREWORKS_API_KEY',
    'DATADOG_API_KEY',
    'DD_API_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
    'CLOUDFLARE_API_TOKEN',
    'R2_SECRET_ACCESS_KEY',
    'OKTA_CLIENT_SECRET',
    'AUTH0_CLIENT_SECRET',
    'GITLAB_TOKEN',
  ])('gives an Infisical integration hint for %s', key => {
    const hints = analyzeNewSecretKey(key);
    expect(hints).toContainEqual(
      expect.objectContaining({
        kind: 'infisical_integration',
        code: 'infisical_integration',
      })
    );
  });

  it('returns no hints for a plain secret name or an empty key', () => {
    expect(analyzeNewSecretKey('MY_SECRET')).toEqual([]);
    expect(analyzeNewSecretKey('  ')).toEqual([]);
    expect(analyzeNewSecretKey('')).toEqual([]);
  });

  it('prefers the tokenless hint over the integration hint for deploy tokens', () => {
    const hints = analyzeNewSecretKey('CLOUDFLARE_DEPLOY_TOKEN');
    expect(hints.map(hint => hint.code)).toEqual(['tokenless_candidate']);
  });
});

describe('structured live and additional integrations', () => {
  it('lists the live tokenless paths', () => {
    const text = LIVE_TOKENLESS_PATHS.map(path => `${path.title} ${path.detail}`).join(' ');
    expect(text).toContain('Vercel OIDC');
    expect(text).toContain('GCP WIF');
    expect(text).toContain('github-oidc');
    expect(text).toContain('services/sts/policy');
    expect(text).toContain('POST /v1/token');
    expect(text).toContain('Cloudflare Service Bindings');
    expect(text).toContain('props.caller');
    expect(text).toContain('cloudflare-deploy');
    expect(text).toContain('github-app-token');
  });

  it('lists the live Infisical features in project kilo', () => {
    const text = LIVE_INFISICAL_FEATURES.map(path => `${path.title} ${path.detail}`).join(' ');
    expect(text).toContain('Dynamic Secrets');
    expect(text).toContain('PostgreSQL');
    expect(text).toContain('POST /v1/ci/db-migration-lease');
    expect(text).toContain('Automated Secret Rotation');
    expect(text).toContain('GCP service account');
    expect(text).toContain('Secret Syncs');
  });

  it('lists additional Infisical providers as super-admin configured options', () => {
    expect(ADDITIONAL_INFISICAL_DYNAMIC_SECRETS).toEqual(
      expect.arrayContaining(['Neon', 'Redis', 'ClickHouse', 'Tailscale', 'OAuth 2.0'])
    );
    expect(ADDITIONAL_INFISICAL_AUTOMATED_ROTATION).toEqual(
      expect.arrayContaining([
        'Stripe restricted keys',
        'OpenAI service accounts',
        'Cloudflare API tokens and R2 keys',
        'Datadog API and App keys',
        'Okta, Auth0, and GitLab',
      ])
    );
  });
});

describe('formatSecretCrudRefusal', () => {
  it('explains the policy PR prerequisite for undeclared keys', () => {
    const message = formatSecretCrudRefusal('undeclared_in_production_policy', '/workloads/web');
    expect(message).toContain('services/sts/policy/<workload>.yaml');
    expect(message).toContain('reviewed PR');
    expect(message).toContain('/shared');
    expect(message).toContain('super-admin');
    expect(message).toContain('/workloads/web');
  });

  it('explains the canonical owner folder', () => {
    const message = formatSecretCrudRefusal('folder_not_canonical_owner', '/shared');
    expect(message).toContain('canonical owner');
    expect(message).toContain('/workloads/<workload>');
    expect(message).toContain('/ci/<workload>');
  });

  it('explains the minting folder block', () => {
    const message = formatSecretCrudRefusal('minting_folder_blocked', '/ci/minting');
    expect(message).toContain('/ci/minting');
    expect(message).toContain('/ci/<workload>');
  });

  it('explains the per-requester active request limit', () => {
    const message = formatSecretCrudRefusal('requester_limit_reached', '/workloads/web');
    expect(message).toContain('5 active production change requests');
    expect(message).toContain('settle');
  });

  it('explains the recent Axiom reads delete block', () => {
    const message = formatSecretCrudRefusal('recent_reads_in_axiom', '/workloads/web');
    expect(message).toContain('744-hour window');
    expect(message).toContain('720-hour silence proof');
    expect(message).toContain('BundleDO delivery tail');
    expect(message).toContain('either Axiom audit records');
  });

  it('explains both still-referenced deletion paths', () => {
    const message = formatSecretCrudRefusal('still_referenced_in_policy', '/workloads/web');
    expect(message).toContain('services/sts/policy/*.yaml');
    expect(message).toContain('${...} secret reference in Infisical');
    expect(message).toContain('via a reviewed PR');
    expect(message).toContain('update any secret that references this key');
    expect(message).not.toContain('folder import');
  });

  it('explains duplicate and reference refusals', () => {
    expect(formatSecretCrudRefusal('duplicate_of_shared', '/workloads/web')).toContain('/shared');
    expect(formatSecretCrudRefusal('reference_not_allowed', '/workloads/web')).toContain(
      'reference'
    );
  });

  it('explains a settled approval instead of asking for a new slot', () => {
    for (const reason of ['slot_expired', 'slot_consumed']) {
      const message = formatSecretCrudRefusal(reason, '/workloads/web').toLowerCase();
      expect(message).toContain('submit a new production change request');
      expect(message).not.toContain('open a new slot');
    }
  });

  it('sends an invalid slot back to the still-active approval instead of a new request', () => {
    const message = formatSecretCrudRefusal('slot_invalid', '/workloads/web').toLowerCase();
    expect(message).toContain('refresh the page');
    expect(message).toContain('still-active approval');
    expect(message).not.toContain('submit a new production change request');
  });

  it('distinguishes settled writes from released deletes on incomplete_visibility', () => {
    const writeMessage = formatSecretCrudRefusal(
      'incomplete_visibility',
      '/workloads/web',
      'write'
    );
    expect(writeMessage).toContain('settled this approval as failed');
    expect(writeMessage).toContain('/shared visibility');
    expect(writeMessage).toContain('submit a new production change request');

    const deleteMessage = formatSecretCrudRefusal(
      'incomplete_visibility',
      '/workloads/web',
      'delete'
    );
    expect(deleteMessage).toContain('released the delete claim');
    expect(deleteMessage).toContain('stays active');
    expect(deleteMessage).not.toContain('submit a new production change request');

    const exportMessage = formatSecretCrudRefusal(
      'incomplete_visibility',
      '/workloads/web',
      'export'
    );
    expect(exportMessage).toContain('refused this dev export');
    expect(exportMessage).toContain('download again');
    expect(exportMessage).not.toContain('submit a new production change request');
  });

  it('fits the not_requester wording to writes and deletes', () => {
    expect(formatSecretCrudRefusal('not_requester', '/workloads/web')).toContain(
      'Only the person who submitted this request can execute it'
    );
  });

  it('explains pre-claim refusals that keep the blind-write form open', () => {
    expect(formatSecretCrudRefusal('identity_rejected', '/workloads/web').toLowerCase()).toContain(
      'sign in again'
    );
    expect(formatSecretCrudRefusal('invalid_request', '/workloads/web').toLowerCase()).toContain(
      'before changing any approval'
    );
    const revoked = formatSecretCrudRefusal('approver_revoked', '/workloads/web').toLowerCase();
    expect(revoked).toContain('revoke approval');
    expect(revoked).toContain('fresh request');
    expect(formatSecretCrudRefusal('operation_mismatch', '/workloads/web').toLowerCase()).toContain(
      'matching action'
    );
    const stepUp = formatSecretCrudRefusal('uts_step_up_required', '/workloads/web');
    expect(stepUp).toContain('fresh Kilo sign-in');
    expect(stepUp.toLowerCase()).not.toContain('passkey');
  });

  it('explains step-up as a fresh sign-in, never a passkey requirement', () => {
    const message = formatSecretCrudRefusal('uts_step_up_required', '/workloads/web');
    expect(message).toContain('Sign in again in this browser');
    expect(message.toLowerCase()).not.toContain('passkey');
  });

  it('pins the shared admin wire codes that drive refusal guidance', () => {
    expect(STEP_UP_REQUIRED_ERROR).toBe('uts_step_up_required');
    expect(APPROVAL_CONFIRMATION_EXPIRED_ERROR).toBe('approval_confirmation_expired');
    expect(formatSecretCrudRefusal(STEP_UP_REQUIRED_ERROR, '/workloads/web')).toContain(
      'fresh Kilo sign-in'
    );
  });

  it('explains self-approval and settled-request refusals in plain English', () => {
    const selfApproval = formatSecretCrudRefusal('self_approval', '/workloads/web');
    expect(selfApproval).toContain('cannot approve their own production change');
    expect(selfApproval).toContain('different super-admin');
    expect(selfApproval).not.toContain('self_approval');
    const notPending = formatSecretCrudRefusal('request_not_pending', '/workloads/web');
    expect(notPending).toContain('no longer pending');
    expect(notPending).toContain('Refresh the page');
    expect(notPending).not.toContain('request_not_pending');
  });

  it('passes unknown reasons through unchanged', () => {
    expect(formatSecretCrudRefusal('some_new_failure', '/workloads/web')).toBe('some_new_failure');
  });

  it('finds a refusal code inside a longer error message', () => {
    expect(formatSecretCrudRefusal('STS: undeclared_in_production_policy', '')).toContain(
      'services/sts/policy/<workload>.yaml'
    );
  });

  it('explains not_in_production and the dev-read vs staff split on not_staff', () => {
    const missingProd = formatSecretCrudRefusal('not_in_production', '/workloads/web');
    expect(missingProd).toContain('Dev secrets mirror production');
    expect(missingProd).toContain('Production tab');
    expect(missingProd).toContain('Folder: /workloads/web.');

    const notStaff = formatSecretCrudRefusal('not_staff', '/shared');
    expect(notStaff).toContain('Every Kilo admin can list, reveal, and export dev secrets');
    expect(notStaff).toContain('secret-CRUD staff allowlist');
  });

  it('treats decision_binding_mismatch as a pre-claim blind-write refusal that keeps the form open', () => {
    expect(isPreClaimBlindWriteRefusal('decision_binding_mismatch')).toBe(true);
    expect(isPreClaimBlindWriteRefusal('operation_mismatch')).toBe(true);
    expect(isPreClaimBlindWriteRefusal('request_already_claimed')).toBe(false);
  });

  it('maps every canonical contract refusal reason to plain-English guidance', () => {
    for (const reason of SECRET_CRUD_REFUSAL_REASONS) {
      const guidance = formatSecretCrudRefusal(reason, '');
      expect(guidance).not.toBe(reason);
      expect(guidance.length).toBeGreaterThan(reason.length);
    }
  });

  it('keeps unknown reasons and unavailable unchanged', () => {
    expect(formatSecretCrudRefusal('some_new_failure', '/workloads/web')).toBe('some_new_failure');
    expect(formatSecretCrudRefusal('unavailable', '/workloads/web')).toBe('unavailable');
  });

  it('keeps the delete approval active for the shared delete refusals', () => {
    for (const reason of [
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
    ]) {
      expect(isKeepActiveDeleteRefusal(reason)).toBe(true);
    }
    expect(isKeepActiveDeleteRefusal('slot_expired')).toBe(false);
    expect(isKeepActiveDeleteRefusal('request_already_claimed')).toBe(false);
  });

  it('matches non-retryable validate refusals by exact code or substring', () => {
    expect(isNonRetryableValidateRefusal('undeclared_in_production_policy')).toBe(true);
    expect(isNonRetryableValidateRefusal('folder_not_canonical_owner')).toBe(true);
    expect(isNonRetryableValidateRefusal('minting_folder_blocked')).toBe(true);
    expect(isNonRetryableValidateRefusal('STS: undeclared_in_production_policy')).toBe(true);
    expect(isNonRetryableValidateRefusal('axiom_unavailable')).toBe(false);
    expect(isNonRetryableValidateRefusal('some_new_failure')).toBe(false);
  });
});
