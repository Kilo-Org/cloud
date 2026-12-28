import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  BotKeyListSchema,
  BotKeySummarySchema,
  CreatedBotKeySchema,
  CreatedPatSchema,
  CreateBotKeyRequestSchema,
  CreateOidcTrustPolicyRequestSchema,
  CreatePatRequestSchema,
  OidcTrustPolicyListSchema,
  OidcTrustPolicySummarySchema,
  PatListSchema,
  PatSummarySchema,
  UTS_GITHUB_ACTIONS_ISSUER,
  UTS_MULTI_TENANT_OIDC_PINNING,
  UTS_TERRAFORM_CLOUD_ISSUER,
} from './account';
import { UTS_GITLAB_ISSUER, UTS_GOOGLE_ISSUER } from './signin-methods';

const ID = '11111111-1111-4111-8111-111111111111';
const ORG = '22222222-2222-4222-8222-222222222222';
const CREATED_AT = '2026-11-30T12:00:00.000Z';
const EXPIRES_AT = '2027-02-28T12:00:00.000Z';

// N-1 token-service fixtures: legacy single-scope answers omit scopes, sso_org and bot_user_id.
const legacyPat = {
  id: ID,
  name: 'legacy pat',
  audience: 'kilo-gateway',
  scope: 'kilo-gateway:inference',
  org: null,
  last_four: 'abcd',
  created_at: CREATED_AT,
  expires_at: EXPIRES_AT,
};
const legacyPatSummary = { ...legacyPat, last_used_at: null };
const legacyBotKey = {
  id: ID,
  org: ORG,
  name: 'legacy bot key',
  audience: 'kilo-gateway',
  scope: 'kilo-gateway:inference',
  last_four: 'efgh',
  created_by: 'member-1',
  created_at: CREATED_AT,
  expires_at: EXPIRES_AT,
};
const legacyBotKeySummary = {
  ...legacyBotKey,
  status: 'active' as const,
  last_used_at: null,
};
const legacyPolicy = {
  id: ID,
  org: ORG,
  bot_user_id: 'bot-user-1',
  name: 'legacy policy',
  issuer: 'https://issuer.example.test',
  audience: 'https://audience.example.test',
  subject_pattern: 'repo:example/*',
  extra_claims: null,
  max_ttl_seconds: 600,
  created_by: 'member-1',
  created_at: CREATED_AT,
  last_used_at: null,
};

// HEAD fixtures from a newer token service: known expanded fields plus future additive fields.
const headPat = {
  ...legacyPat,
  scopes: ['kilo-gateway:inference', 'cloud-agent-next:sandboxes.v1.read'],
  sso_org: 'org-sso-1',
  future_credential_field: 'ignored',
};
const headBotKey = {
  ...legacyBotKey,
  bot_user_id: 'bot-user-1',
  future_bot_field: 'ignored',
};
const headPolicy = { ...legacyPolicy, future_policy_field: 'ignored' };

describe('credential response schema rolling-deploy compatibility', () => {
  it('HEAD readers parse legacy N-1 PAT fixtures', () => {
    expect(CreatedPatSchema.parse({ ...legacyPat, token: 'uts_pat_legacy' })).toMatchObject(
      legacyPat
    );
    expect(PatSummarySchema.parse(legacyPatSummary)).toMatchObject(legacyPatSummary);
    expect(PatListSchema.parse({ pats: [legacyPatSummary] }).pats).toHaveLength(1);
  });

  it('HEAD readers accept additive PAT fields, strip them, and keep the one-time token', () => {
    const created = CreatedPatSchema.parse({ ...headPat, token: 'uts_pat_head' });
    expect(created.token).toBe('uts_pat_head');
    expect(created.scopes).toEqual(headPat.scopes);
    expect(created).not.toHaveProperty('future_credential_field');
    expect(PatSummarySchema.parse({ ...headPat, last_used_at: null })).not.toHaveProperty(
      'future_credential_field'
    );
    const list = PatListSchema.parse({
      pats: [{ ...headPat, last_used_at: null }],
      future_list_field: 'ignored',
    });
    expect(list).not.toHaveProperty('future_list_field');
    expect(list.pats[0]).not.toHaveProperty('future_credential_field');
  });

  it('HEAD readers accept legacy and additive bot-key fixtures', () => {
    expect(CreatedBotKeySchema.parse({ ...legacyBotKey, token: 'uts_bot_legacy' })).toMatchObject(
      legacyBotKey
    );
    expect(BotKeySummarySchema.parse(legacyBotKeySummary)).toMatchObject(legacyBotKeySummary);

    const created = CreatedBotKeySchema.parse({ ...headBotKey, token: 'uts_bot_head' });
    expect(created.token).toBe('uts_bot_head');
    expect(created.bot_user_id).toBe('bot-user-1');
    expect(created).not.toHaveProperty('future_bot_field');
    const list = BotKeyListSchema.parse({
      bot_keys: [{ ...headBotKey, status: 'active', last_used_at: null }],
      future_list_field: 'ignored',
    });
    expect(list).not.toHaveProperty('future_list_field');
    expect(list.bot_keys[0]).not.toHaveProperty('future_bot_field');
  });

  it('HEAD readers accept legacy and additive OIDC policy fixtures', () => {
    expect(OidcTrustPolicySummarySchema.parse(legacyPolicy)).toMatchObject(legacyPolicy);
    const summary = OidcTrustPolicySummarySchema.parse(headPolicy);
    expect(summary).not.toHaveProperty('future_policy_field');
    const list = OidcTrustPolicyListSchema.parse({
      policies: [headPolicy],
      future_list_field: 'ignored',
    });
    expect(list).not.toHaveProperty('future_list_field');
    expect(list.policies[0]).not.toHaveProperty('future_policy_field');
  });

  it('N-1-compatible readers can replay HEAD fixtures without losing legacy fields', () => {
    // N-1 readers were strict, so this mirrors the compatible rolling-deploy reader shape:
    // it requires only the legacy fields and ignores additive fields emitted by HEAD.
    const nMinusOnePatReader = z.object({
      id: z.string(),
      name: z.string(),
      audience: z.string(),
      scope: z.string(),
      org: z.string().nullable(),
      last_four: z.string(),
      created_at: z.string(),
      expires_at: z.string(),
    });
    const nMinusOneBotReader = z.object({
      id: z.string(),
      org: z.string(),
      name: z.string(),
      audience: z.string(),
      scope: z.string(),
      last_four: z.string(),
      created_by: z.string(),
      created_at: z.string(),
      expires_at: z.string(),
    });
    const nMinusOnePolicyReader = z.object({
      id: z.string(),
      org: z.string(),
      bot_user_id: z.string(),
      name: z.string(),
      issuer: z.string(),
      audience: z.string(),
      subject_pattern: z.string(),
      extra_claims: z.record(z.string(), z.string()).nullable(),
      max_ttl_seconds: z.number(),
      created_by: z.string(),
      created_at: z.string(),
      last_used_at: z.string().nullable(),
    });

    expect(nMinusOnePatReader.parse(CreatedPatSchema.parse({ ...headPat, token: 'tok' })).id).toBe(
      ID
    );
    expect(
      nMinusOneBotReader.parse(CreatedBotKeySchema.parse({ ...headBotKey, token: 'tok' })).id
    ).toBe(ID);
    expect(nMinusOnePolicyReader.parse(OidcTrustPolicySummarySchema.parse(headPolicy)).id).toBe(ID);
  });

  it('keeps inbound request schemas strict', () => {
    expect(
      CreatePatRequestSchema.safeParse({
        name: 'pat',
        scope: 'kilo-gateway:inference',
        unknown_field: true,
      }).success
    ).toBe(false);
  });

  it('validates service-account write inputs canonically while keeping stored reads tolerant', () => {
    const canonical = `bot-sa-${ID}`;
    for (const botUserId of ['bot-user-1', 'bot-sa-not-a-uuid', `bot-sa-${ID.replace('1', 'A')}`]) {
      expect(
        CreateBotKeyRequestSchema.safeParse({
          name: 'key',
          scope: 'kilo-gateway:inference',
          bot_user_id: botUserId,
        }).success
      ).toBe(false);
      expect(
        CreateOidcTrustPolicyRequestSchema.safeParse({
          name: 'policy',
          bot_user_id: botUserId,
          issuer: 'https://example.test',
          subject_pattern: 'repo:example/*',
        }).success
      ).toBe(false);
    }
    expect(
      CreateOidcTrustPolicyRequestSchema.safeParse({
        name: 'policy',
        bot_user_id: canonical,
        issuer: 'https://example.test',
        subject_pattern: 'repo:example/*',
      }).success
    ).toBe(true);
    expect(OidcTrustPolicySummarySchema.parse(legacyPolicy).bot_user_id).toBe('bot-user-1');
    expect(
      OidcTrustPolicySummarySchema.safeParse({ ...legacyPolicy, bot_user_id: '' }).success
    ).toBe(false);
    expect(
      OidcTrustPolicySummarySchema.safeParse({ ...legacyPolicy, bot_user_id: 'x'.repeat(129) })
        .success
    ).toBe(false);
  });
});

describe('multi-tenant OIDC pinning contract', () => {
  it('reuses sign-in issuer constants and defines canonical pinning entries', () => {
    expect(UTS_MULTI_TENANT_OIDC_PINNING).toEqual({
      github: {
        issuer: UTS_GITHUB_ACTIONS_ISSUER,
        requiredNumericClaims: ['repository_id', 'repository_owner_id'],
      },
      gitlab: {
        issuer: UTS_GITLAB_ISSUER,
        requiredNumericClaims: ['project_id', 'namespace_id'],
      },
      google: { issuer: UTS_GOOGLE_ISSUER },
      terraform: {
        issuer: UTS_TERRAFORM_CLOUD_ISSUER,
        requiredNonEmptyClaims: ['terraform_organization_id'],
      },
    });
  });
});
