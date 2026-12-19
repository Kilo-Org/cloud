import { describe, expect, test } from '@jest/globals';
import { WORKOS_PROOF_ISSUER } from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';

import {
  classifyExistingDirectoryUserBind,
  directoryBindDisplayNameBackfill,
  type ExistingDirectoryUserProvider,
} from './directory-user-bind';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '22222222-2222-4222-8222-222222222222';
const WORKOS_ORG_ID = 'org_anaconda';
const DOMAIN = 'anaconda.com';

const requiredAuthority = {
  status: 'required' as const,
  domain: DOMAIN,
  sourceOrganizationId: ORG_ID,
  workosOrganizationId: WORKOS_ORG_ID,
};

function workosProvider(
  overrides: Partial<ExistingDirectoryUserProvider> = {}
): ExistingDirectoryUserProvider {
  return {
    provider: 'workos',
    provider_account_id: 'prof_123',
    email: 'alice@anaconda.com',
    avatar_url: 'https://img.example.com/alice.png',
    display_name: 'Alice',
    hosted_domain: DOMAIN,
    uts_import_proof: null,
    ...overrides,
  };
}

function workosImportProof(workosOrganizationId: string) {
  return {
    provider: 'workos' as const,
    providerAccountId: 'prof_123',
    subject: 'prof_123',
    issuer: WORKOS_PROOF_ISSUER,
    clientId: 'client_workos',
    verifiedEmail: null,
    workosConnectionId: 'conn_123',
    workosOrganizationId,
    observedAt: '2026-04-01T00:00:00.000Z',
  };
}

describe('classifyExistingDirectoryUserBind', () => {
  test('preserves an interactive verified WorkOS SSO account with no other providers', () => {
    const provider = workosProvider();
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [provider],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({
      kind: 'preserve_interactive_workos',
      preserved: { provider, hostedDomain: DOMAIN },
    });
  });

  test('preserves when stored and incoming emails differ only in case', () => {
    const provider = workosProvider({ email: 'Alice@Anaconda.com' });
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'Alice@Anaconda.com', hosted_domain: DOMAIN },
      providers: [provider],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan.kind).toBe('preserve_interactive_workos');
  });

  test('preserves when uts_import_proof matches the directory WorkOS organization', () => {
    const proof = workosImportProof(WORKOS_ORG_ID);
    const provider = workosProvider({ uts_import_proof: proof });
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [provider],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({
      kind: 'preserve_interactive_workos',
      preserved: { provider, hostedDomain: DOMAIN, utsImportProof: proof },
    });
  });

  test('falls back to takeover when uts_import_proof names a different WorkOS organization', () => {
    const provider = workosProvider({ uts_import_proof: workosImportProof('org_other') });
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [provider],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('falls back to takeover when uts_import_proof is receipt-only or malformed', () => {
    for (const invalidProof of [
      { observedAt: '2026-04-01T00:00:00.000Z' },
      { observedAt: '2026-04-01T00:00:00.000Z', receiptOrder: '42' },
      { malformed: true },
      'not-an-object',
    ]) {
      const plan = classifyExistingDirectoryUserBind({
        user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
        providers: [workosProvider({ uts_import_proof: invalidProof })],
        incomingEmail: 'alice@anaconda.com',
        directoryEmailDomain: DOMAIN,
        directoryOwnerOrganizationId: ORG_ID,
        directoryExternalOrgId: WORKOS_ORG_ID,
        domainSsoAuthority: requiredAuthority,
      });

      expect(plan).toEqual({ kind: 'settle_takeover' });
    }
  });

  test('falls back to takeover when uts_import_proof is present and directoryExternalOrgId is null', () => {
    const provider = workosProvider({ uts_import_proof: workosImportProof(WORKOS_ORG_ID) });
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [provider],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: null,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('falls back to takeover when uts_import_proof.providerAccountId does not match the row', () => {
    const provider = workosProvider({
      provider_account_id: 'prof_123',
      uts_import_proof: {
        ...workosImportProof(WORKOS_ORG_ID),
        providerAccountId: 'prof_other',
      },
    });
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [provider],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('falls back to takeover when uts_import_proof names a non-WorkOS provider', () => {
    const provider = workosProvider({
      uts_import_proof: {
        provider: 'google',
        providerAccountId: 'prof_123',
        subject: 'prof_123',
        issuer: 'https://accounts.google.com',
        clientId: 'client_google',
        verifiedEmail: 'alice@anaconda.com',
        googleHostedDomain: DOMAIN,
        observedAt: '2026-04-01T00:00:00.000Z',
      },
    });
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [provider],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('falls back to takeover when the live SSO authority belongs to another organization', () => {
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [workosProvider()],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: {
        status: 'required',
        domain: DOMAIN,
        sourceOrganizationId: OTHER_ORG_ID,
        workosOrganizationId: 'org_other',
      },
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('falls back to takeover when the domain SSO authority is misconfigured', () => {
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [workosProvider()],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: {
        status: 'misconfigured',
        domain: DOMAIN,
        reason: 'ambiguous_domain',
      },
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('falls back to takeover when domain SSO authority is not_required and uts_import_proof is null', () => {
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [workosProvider({ uts_import_proof: null })],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: { status: 'not_required', domain: DOMAIN },
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('preserves when domain SSO authority is not_required and a validated uts_import_proof matches the directory org', () => {
    const proof = workosImportProof(WORKOS_ORG_ID);
    const provider = workosProvider({ uts_import_proof: proof });
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [provider],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: { status: 'not_required', domain: DOMAIN },
    });

    expect(plan).toEqual({
      kind: 'preserve_interactive_workos',
      preserved: { provider, hostedDomain: DOMAIN, utsImportProof: proof },
    });
  });

  test('requires settlement while preserving the verified WorkOS row when a non-WorkOS provider also exists', () => {
    const verified = workosProvider();
    const github: ExistingDirectoryUserProvider = {
      provider: 'github',
      provider_account_id: 'gh_456',
      email: 'alice@anaconda.com',
      avatar_url: '',
      display_name: null,
      hosted_domain: '@@github@@',
      uts_import_proof: null,
    };
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [github, verified],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({
      kind: 'settle_takeover',
      preserved: { provider: verified, hostedDomain: DOMAIN },
    });
  });

  test('requires settlement while preserving the verified WorkOS row when an unverified WorkOS row also exists', () => {
    const verified = workosProvider();
    const staleScim = workosProvider({
      provider_account_id: 'directory_user_old',
      hosted_domain: null,
    });
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [staleScim, verified],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({
      kind: 'settle_takeover',
      preserved: { provider: verified, hostedDomain: DOMAIN },
    });
  });

  test('falls back to full takeover for non-WorkOS providers even when Google Workspace hosted_domain matches', () => {
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [
        {
          provider: 'google',
          provider_account_id: 'google_123',
          email: 'alice@anaconda.com',
          avatar_url: '',
          display_name: null,
          hosted_domain: DOMAIN,
          uts_import_proof: null,
        },
      ],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('falls back to full takeover for SCIM-only WorkOS rows with null or sentinel hosted_domain', () => {
    for (const hostedDomain of [null, '@@sso_unknown@@', 'other.com']) {
      const plan = classifyExistingDirectoryUserBind({
        user: { google_user_email: 'alice@anaconda.com', hosted_domain: hostedDomain },
        providers: [workosProvider({ hosted_domain: hostedDomain })],
        incomingEmail: 'alice@anaconda.com',
        directoryEmailDomain: DOMAIN,
        directoryOwnerOrganizationId: ORG_ID,
        directoryExternalOrgId: WORKOS_ORG_ID,
        domainSsoAuthority: requiredAuthority,
      });

      expect(plan).toEqual({ kind: 'settle_takeover' });
    }
  });

  test('falls back to full takeover when user.hosted_domain is null or mismatched', () => {
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: null },
      providers: [workosProvider()],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('falls back to full takeover across + aliases rather than skipping session rotation', () => {
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice+old@anaconda.com', hosted_domain: DOMAIN },
      providers: [workosProvider({ email: 'alice+old@anaconda.com' })],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('falls back to full takeover for zero-provider accounts', () => {
    const plan = classifyExistingDirectoryUserBind({
      user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
      providers: [],
      incomingEmail: 'alice@anaconda.com',
      directoryEmailDomain: DOMAIN,
      directoryOwnerOrganizationId: ORG_ID,
      directoryExternalOrgId: WORKOS_ORG_ID,
      domainSsoAuthority: requiredAuthority,
    });

    expect(plan).toEqual({ kind: 'settle_takeover' });
  });

  test('deterministically prefers a matched WorkOS row carrying a validated uts_import_proof regardless of order', () => {
    const proof = {
      ...workosImportProof(WORKOS_ORG_ID),
      providerAccountId: 'prof_z_with_proof',
      subject: 'prof_z_with_proof',
    };
    const proofLess = workosProvider({
      provider_account_id: 'prof_a_legacy',
      uts_import_proof: null,
    });
    const withProof = workosProvider({
      provider_account_id: 'prof_z_with_proof',
      uts_import_proof: proof,
    });
    const github: ExistingDirectoryUserProvider = {
      provider: 'github',
      provider_account_id: 'gh_456',
      email: 'alice@anaconda.com',
      avatar_url: '',
      display_name: null,
      hosted_domain: '@@github@@',
      uts_import_proof: null,
    };

    for (const ordered of [
      [proofLess, withProof],
      [withProof, proofLess],
    ]) {
      expect(
        classifyExistingDirectoryUserBind({
          user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
          providers: ordered,
          incomingEmail: 'alice@anaconda.com',
          directoryEmailDomain: DOMAIN,
          directoryOwnerOrganizationId: ORG_ID,
          directoryExternalOrgId: WORKOS_ORG_ID,
          domainSsoAuthority: requiredAuthority,
        })
      ).toEqual({
        kind: 'preserve_interactive_workos',
        preserved: { provider: withProof, hostedDomain: DOMAIN, utsImportProof: proof },
      });

      expect(
        classifyExistingDirectoryUserBind({
          user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
          providers: [...ordered, github],
          incomingEmail: 'alice@anaconda.com',
          directoryEmailDomain: DOMAIN,
          directoryOwnerOrganizationId: ORG_ID,
          directoryExternalOrgId: WORKOS_ORG_ID,
          domainSsoAuthority: requiredAuthority,
        })
      ).toEqual({
        kind: 'settle_takeover',
        preserved: { provider: withProof, hostedDomain: DOMAIN, utsImportProof: proof },
      });
    }
  });

  test('breaks ties deterministically by provider_account_id when multiple matched WorkOS rows have equal proof status', () => {
    const first = workosProvider({ provider_account_id: 'prof_a', uts_import_proof: null });
    const second = workosProvider({ provider_account_id: 'prof_b', uts_import_proof: null });

    for (const ordered of [
      [second, first],
      [first, second],
    ]) {
      expect(
        classifyExistingDirectoryUserBind({
          user: { google_user_email: 'alice@anaconda.com', hosted_domain: DOMAIN },
          providers: ordered,
          incomingEmail: 'alice@anaconda.com',
          directoryEmailDomain: DOMAIN,
          directoryOwnerOrganizationId: ORG_ID,
          directoryExternalOrgId: WORKOS_ORG_ID,
          domainSsoAuthority: requiredAuthority,
        })
      ).toEqual({
        kind: 'preserve_interactive_workos',
        preserved: { provider: first, hostedDomain: DOMAIN },
      });
    }
  });
});

describe('directoryBindDisplayNameBackfill', () => {
  test('never overwrites a user-edited display name', () => {
    expect(
      directoryBindDisplayNameBackfill({
        existingName: 'alice@anaconda.com',
        displayNameEditedAt: '2026-03-01T00:00:00.000Z',
        incomingDisplayName: 'Alice Smith',
        existingEmail: 'alice@anaconda.com',
        incomingEmail: 'alice@anaconda.com',
      })
    ).toBeNull();
  });

  test('preserves an existing searchable display name', () => {
    expect(
      directoryBindDisplayNameBackfill({
        existingName: 'Alice SSO',
        displayNameEditedAt: null,
        incomingDisplayName: 'Alice Smith',
        existingEmail: 'alice@anaconda.com',
        incomingEmail: 'alice@anaconda.com',
      })
    ).toBeNull();
  });

  test('backfills an email-fallback or empty display name when unedited', () => {
    expect(
      directoryBindDisplayNameBackfill({
        existingName: 'alice@anaconda.com',
        displayNameEditedAt: null,
        incomingDisplayName: 'Alice Smith',
        existingEmail: 'alice@anaconda.com',
        incomingEmail: 'alice@anaconda.com',
      })
    ).toBe('Alice Smith');

    expect(
      directoryBindDisplayNameBackfill({
        existingName: '',
        displayNameEditedAt: null,
        incomingDisplayName: 'Alice Smith',
        existingEmail: 'alice@anaconda.com',
        incomingEmail: 'alice@anaconda.com',
      })
    ).toBe('Alice Smith');
  });

  test('returns null when incoming SCIM display name is blank', () => {
    expect(
      directoryBindDisplayNameBackfill({
        existingName: 'alice@anaconda.com',
        displayNameEditedAt: null,
        incomingDisplayName: '   ',
        existingEmail: 'alice@anaconda.com',
        incomingEmail: 'alice@anaconda.com',
      })
    ).toBeNull();
  });
});
