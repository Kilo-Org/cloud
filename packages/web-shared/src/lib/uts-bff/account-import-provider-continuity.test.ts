import {
  AccountImportRequestSchema,
  type ImportContinuityAttestation,
  type ImportRegistration,
} from '@kilocode/uts-contracts';
import {
  CONTINUITY_PROVIDERS,
  parseApprovedContinuityProviders,
  resolveContinuityIdentity,
  type ContinuityContext,
  type ContinuityMethodRow,
  type ContinuityProof,
  type ContinuityProvider,
} from './account-import-provider-continuity';

const OPENAI_ISSUER = 'https://auth.openai.com';
const CLAUDE_ISSUER = 'https://identity.anthropic.com/users';
const APPLE_ISSUER = 'https://appleid.apple.com';
const ANACONDA_ISSUER = 'https://auth.anaconda.com/api/auth';
const TEAM_ID = 'TEAM123456';
const LINKED_AT = '2026-01-02T03:04:05.000Z';
const OBSERVED_AT = '2026-01-03T04:05:06.000Z';

const apple = { issuer: APPLE_ISSUER, clientId: 'test.apple.services', teamId: TEAM_ID };
const openai = { issuer: OPENAI_ISSUER, clientId: 'oaiapp_test', teamId: null };
const anaconda = { issuer: ANACONDA_ISSUER, clientId: 'anaconda-test-client', teamId: null };
const gitlab = { issuer: 'https://gitlab.com', clientId: 'gitlab-test-client', teamId: null };
const claude = { issuer: CLAUDE_ISSUER, clientId: 'claude-test-client', teamId: null };
const registrations: ContinuityContext['registrations'] = {
  apple,
  openai,
  anaconda,
  gitlab,
  claude,
  linkedin: { issuer: 'https://www.linkedin.com/oauth', clientId: 'linkedin-test-client' },
  workos: { clientId: 'workos-test-client' },
};

function attested(
  legacy: ImportRegistration,
  uts = legacy,
  basis: ImportContinuityAttestation['basis'] = 'same_registration'
) {
  return {
    status: 'attested',
    pair: {
      sourceEnvironment: 'production',
      legacy,
      uts,
      basis,
      evidence: 'fixture-evidence',
      utsRegistrationVersion: `sha256:${'a'.repeat(64)}`,
    },
  } as const;
}

const uts = {
  apple: attested(apple),
  openai: attested(openai, { ...openai, clientId: 'openai-uts' }, 'public_oidc_subject'),
  anaconda: attested(anaconda, { ...anaconda, clientId: 'anaconda-uts' }, 'public_oidc_subject'),
  gitlab: attested(gitlab, { ...gitlab, clientId: 'gitlab-uts' }, 'gitlab_rest_id_equals_oidc_sub'),
  anthropic: attested(claude),
};

const workosAuthority = {
  appOrganizationId: '00000000-0000-4000-8000-000000000001',
  workosOrganizationId: 'org_test',
  workosConnectionId: 'conn_test',
};

function row(
  provider: string,
  providerAccountId: string,
  email = 'fixture@example.test'
): ContinuityMethodRow {
  return { provider, providerAccountId, email, createdAt: LINKED_AT };
}

function proof(
  provider: ContinuityProvider,
  providerAccountId: string,
  subject = providerAccountId,
  overrides: Partial<ContinuityProof> = {}
): ContinuityProof {
  return {
    provider,
    providerAccountId,
    subject,
    issuer:
      registrations[provider]?.issuer ?? (provider === 'workos' ? 'https://api.workos.com' : ''),
    clientId: registrations[provider]?.clientId ?? '',
    appleTeamId: provider === 'apple' ? TEAM_ID : null,
    verifiedEmail: null,
    workosConnectionId: null,
    workosOrganizationId: null,
    sourceEnvironment: 'production',
    observedAt: OBSERVED_AT,
    ...overrides,
  };
}

function context(
  approved: readonly ContinuityProvider[],
  overrides: Partial<ContinuityContext> = {}
): ContinuityContext {
  return {
    approvedProviders: new Set(approved),
    registrations,
    sourceEnvironment: 'production',
    uts,
    ...overrides,
  };
}

it('leaves providers outside the continuity matrix to the existing snapshot rules', () => {
  for (const provider of ['google', 'github', 'discord', 'email']) {
    expect(resolveContinuityIdentity(row(provider, 'subject'), null, context([]))).toEqual({
      status: 'not_applicable',
    });
  }
});

it('approves no provider by default and rejects an unknown approval name', () => {
  expect(parseApprovedContinuityProviders(undefined).size).toBe(0);
  expect(parseApprovedContinuityProviders('').size).toBe(0);
  expect([...parseApprovedContinuityProviders(' apple, claude ,,openai ')]).toEqual([
    'apple',
    'claude',
    'openai',
  ]);
  expect(() => parseApprovedContinuityProviders('anthropic')).toThrow(
    'unknown UTS account import provider: anthropic'
  );
});

it.each(CONTINUITY_PROVIDERS)('refuses %s while it is not approved', provider => {
  const subject = provider === 'linkedin' ? 'member-subject' : 'subject';
  const accountId =
    provider === 'openai'
      ? `${OPENAI_ISSUER}#${subject}`
      : provider === 'claude'
        ? `${CLAUDE_ISSUER}#${subject}`
        : subject;
  expect(resolveContinuityIdentity(row(provider, accountId), null, context([]))).toEqual({
    status: 'refused',
    reason: provider === 'linkedin' ? 'linkedin_reconnect_required' : 'provider_not_approved',
  });
});

it('imports OpenAI only after stripping the one exact issuer prefix', () => {
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  const decision = resolveContinuityIdentity(
    row('openai', accountId),
    proof('openai', accountId, 'openai-subject', {
      verifiedEmail: 'Fixture@Example.test',
    }),
    context(['openai'])
  );
  expect(decision).toEqual({
    status: 'importable',
    identity: {
      provider: 'openai',
      provider_subject: 'openai-subject',
      legacy_provider_subject: accountId,
      verified_email: 'fixture@example.test',
      workos_connection_id: null,
      linked_at: LINKED_AT,
      continuity: uts.openai.pair,
    },
  });
});

it('treats an absent or unverified OpenAI mailbox as no mailbox rather than guessing', () => {
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  const decision = resolveContinuityIdentity(
    row('openai', accountId),
    proof('openai', accountId, 'openai-subject', { verifiedEmail: null }),
    context(['openai'])
  );
  expect(decision).toEqual({
    status: 'importable',
    identity: {
      provider: 'openai',
      provider_subject: 'openai-subject',
      legacy_provider_subject: accountId,
      verified_email: null,
      workos_connection_id: null,
      linked_at: LINKED_AT,
      continuity: uts.openai.pair,
    },
  });
});

it.each([
  ['openai', 'openai', OPENAI_ISSUER],
  ['claude', 'anthropic', CLAUDE_ISSUER],
] as const)(
  'exports the exact Web-stored %s key beside the normalized UTS subject',
  (provider, exported, issuer) => {
    const subject = `${provider}-subject`;
    const accountId = `${issuer}#${subject}`;
    const decision = resolveContinuityIdentity(
      row(provider, accountId),
      proof(provider, accountId, subject),
      context([provider])
    );
    if (decision.status !== 'importable') throw new Error('expected an importable identity');
    expect(decision.identity).toEqual({
      provider: exported,
      provider_subject: subject,
      legacy_provider_subject: accountId,
      verified_email: null,
      workos_connection_id: null,
      linked_at: LINKED_AT,
      continuity: provider === 'claude' ? uts.anthropic.pair : uts.openai.pair,
    });
    expect(
      AccountImportRequestSchema.safeParse({
        app_user_id: `oauth/${provider}:fixture`,
        primary_email: 'fixture@example.test',
        status: 'active',
        verified_identities: [decision.identity],
        sso_authority: null,
        passkeys: [],
        source_version: 1,
      }).success
    ).toBe(true);
  }
);

it('keeps the legacy key absent when the exported subject is the stored key', () => {
  const subject = 'apple-subject';
  const decision = resolveContinuityIdentity(
    row('apple', subject),
    proof('apple', subject),
    context(['apple'])
  );
  expect(decision).toEqual({
    status: 'importable',
    identity: {
      provider: 'apple',
      provider_subject: subject,
      verified_email: null,
      workos_connection_id: null,
      linked_at: LINKED_AT,
      continuity: uts.apple.pair,
    },
  });
});

it.each([
  ['no prefix', 'openai-subject'],
  ['a foreign prefix', 'https://auth.example.test#openai-subject'],
])('refuses OpenAI with %s', (_name, accountId) => {
  const result = resolveContinuityIdentity(
    row('openai', accountId),
    proof('openai', accountId, 'openai-subject'),
    context(['openai'])
  );
  expect(result).toEqual({ status: 'refused', reason: 'subject_mismatch' });
});

it('strips one exact prefix and refuses when the remainder is another subject', () => {
  const accountId = `${OPENAI_ISSUER}#${OPENAI_ISSUER}#openai-subject`;
  expect(
    resolveContinuityIdentity(
      row('openai', accountId),
      proof('openai', accountId, 'openai-subject'),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'subject_mismatch' });
});

it('refuses an OpenAI subject that differs from the authenticated callback', () => {
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  expect(
    resolveContinuityIdentity(
      row('openai', accountId),
      proof('openai', accountId, 'another-subject'),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'subject_mismatch' });
});

it('refuses a proof from another client registration or issuer', () => {
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  expect(
    resolveContinuityIdentity(
      row('openai', accountId),
      proof('openai', accountId, 'openai-subject', {
        clientId: 'oaiapp_other',
      }),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'registration_mismatch' });
  expect(
    resolveContinuityIdentity(
      row('openai', accountId),
      proof('openai', accountId, 'openai-subject', {
        issuer: 'https://auth.example.test',
      }),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'registration_mismatch' });
});

it('maps Claude to the UTS anthropic provider under the expected issuer', () => {
  const accountId = `${CLAUDE_ISSUER}#pairwise-subject`;
  const decision = resolveContinuityIdentity(
    row('claude', accountId),
    proof('claude', accountId, 'pairwise-subject'),
    context(['claude'])
  );
  expect(decision).toMatchObject({
    status: 'importable',
    identity: { provider: 'anthropic', provider_subject: 'pairwise-subject' },
  });
});

it('refuses even a matching Web override and proof for the wrong Claude issuer', () => {
  const issuer = 'https://identity.staging.test/users';
  const accountId = `${issuer}#pairwise-subject`;
  expect(
    resolveContinuityIdentity(
      row('claude', accountId),
      proof('claude', accountId, 'pairwise-subject', { issuer }),
      context(['claude'], { registrations: { ...registrations, claude: { ...claude, issuer } } })
    )
  ).toEqual({ status: 'refused', reason: 'uts_registration_mismatch' });
});

it('imports Anaconda with the raw public subject under the exact issuer', () => {
  const decision = resolveContinuityIdentity(
    row('anaconda', 'anaconda-subject'),
    proof('anaconda', 'anaconda-subject'),
    context(['anaconda'])
  );
  expect(decision).toMatchObject({
    status: 'importable',
    identity: { provider: 'anaconda', provider_subject: 'anaconda-subject' },
  });
});

it('refuses an Anaconda row whose stored subject is not the public subject', () => {
  expect(
    resolveContinuityIdentity(
      row('anaconda', 'anaconda-subject'),
      proof('anaconda', 'anaconda-subject', 'another-subject'),
      context(['anaconda'])
    )
  ).toEqual({ status: 'refused', reason: 'subject_mismatch' });
});

it('imports Apple only for the attested Services ID and developer team', () => {
  const decision = resolveContinuityIdentity(
    row('apple', 'apple-subject'),
    proof('apple', 'apple-subject'),
    context(['apple'])
  );
  expect(decision).toMatchObject({
    status: 'importable',
    identity: { provider: 'apple', provider_subject: 'apple-subject' },
  });
});

it('refuses Apple after a different team or an unproven team', () => {
  expect(
    resolveContinuityIdentity(
      row('apple', 'apple-subject'),
      proof('apple', 'apple-subject', 'apple-subject', {
        appleTeamId: 'OTHERTEAM1',
      }),
      context(['apple'])
    )
  ).toEqual({ status: 'refused', reason: 'registration_mismatch' });
  expect(
    resolveContinuityIdentity(
      row('apple', 'apple-subject'),
      proof('apple', 'apple-subject'),
      context(['apple'], {
        registrations: {
          ...registrations,
          apple: { issuer: APPLE_ISSUER, clientId: apple.clientId },
        },
      })
    )
  ).toEqual({ status: 'refused', reason: 'registration_mismatch' });
});

it.each([
  ['openai', `${OPENAI_ISSUER}#subject`, 'subject', 'subject_portability_unproven'],
  ['anaconda', 'subject', 'subject', 'subject_portability_unproven'],
  ['gitlab', '917', '917', 'gitlab_subject_parity_unproven'],
] as const)(
  'refuses %s without owned-test evidence for the exact distinct client pair',
  (provider, id, subject, reason) => {
    expect(
      resolveContinuityIdentity(
        row(provider, id),
        proof(provider, id, subject),
        context([provider], {
          uts: { ...uts, [provider]: { status: 'unattested' } },
        })
      )
    ).toEqual({ status: 'refused', reason });
  }
);

it('imports an attested GitLab decimal key but does not treat the REST email as proof', () => {
  const mapping = context(['gitlab']);
  expect(
    resolveContinuityIdentity(
      row('gitlab', '917'),
      proof('gitlab', '917', '917', {
        verifiedEmail: 'fixture@example.test',
      }),
      mapping
    )
  ).toMatchObject({
    status: 'importable',
    identity: {
      provider: 'gitlab',
      provider_subject: '917',
      verified_email: null,
      continuity: uts.gitlab.pair,
    },
  });
  expect(
    resolveContinuityIdentity(row('gitlab', '0917'), proof('gitlab', '0917'), mapping)
  ).toEqual({
    status: 'refused',
    reason: 'subject_mismatch',
  });
});

it.each(['staging', undefined] as const)(
  'refuses a %s proof even on a matching production registration',
  sourceEnvironment => {
    const accountId = `${OPENAI_ISSUER}#openai-subject`;
    expect(
      resolveContinuityIdentity(
        row('openai', accountId),
        proof('openai', accountId, 'openai-subject', {
          sourceEnvironment,
        }),
        context(['openai'])
      )
    ).toEqual({
      status: 'refused',
      reason:
        sourceEnvironment === undefined
          ? 'mailbox_proof_refresh_required'
          : 'proof_environment_mismatch',
    });
  }
);

it('does not equate an Apple relay mailbox with the real mailbox', () => {
  expect(
    resolveContinuityIdentity(
      row('apple', 'apple-subject', 'real@example.test'),
      proof('apple', 'apple-subject', 'apple-subject', {
        verifiedEmail: 'relay@privaterelay.appleid.com',
      }),
      context(['apple'])
    )
  ).toEqual({ status: 'refused', reason: 'proof_mailbox_mismatch' });
});

it('refuses a team identifier on a non-Apple method', () => {
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  expect(
    resolveContinuityIdentity(
      row('openai', accountId),
      proof('openai', accountId, 'openai-subject', { appleTeamId: TEAM_ID }),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'proof_mismatch' });
});

it('marks a legacy LinkedIn subject for guided reconnect, even when approved', () => {
  expect(
    resolveContinuityIdentity(
      row('linkedin', 'legacy-member-subject'),
      proof('linkedin', 'legacy-member-subject', 'legacy-member-subject'),
      context(['linkedin'])
    )
  ).toEqual({ status: 'refused', reason: 'linkedin_reconnect_required' });
});

it('refuses WorkOS without the synced app-org connection and organization', () => {
  const pending = proof('workos', 'prof_test', 'prof_test', {
    workosConnectionId: 'conn_test',
    workosOrganizationId: 'org_test',
  });
  expect(
    resolveContinuityIdentity(row('workos', 'prof_test'), pending, context(['workos']))
  ).toEqual({ status: 'refused', reason: 'workos_authority_unavailable' });
  expect(
    resolveContinuityIdentity(
      row('workos', 'prof_test'),
      proof('workos', 'prof_test', 'prof_test'),
      context(['workos'], { workosAuthority })
    )
  ).toEqual({ status: 'refused', reason: 'workos_authority_unavailable' });
});

it('refuses WorkOS when the callback connection or organization differs', () => {
  expect(
    resolveContinuityIdentity(
      row('workos', 'prof_test'),
      proof('workos', 'prof_test', 'prof_test', {
        workosConnectionId: 'conn_other',
        workosOrganizationId: 'org_test',
      }),
      context(['workos'], { workosAuthority })
    )
  ).toEqual({ status: 'refused', reason: 'workos_authority_mismatch' });
  expect(
    resolveContinuityIdentity(
      row('workos', 'prof_test'),
      proof('workos', 'prof_test', 'prof_test', {
        workosConnectionId: 'conn_test',
        workosOrganizationId: 'org_other',
      }),
      context(['workos'], { workosAuthority })
    )
  ).toEqual({ status: 'refused', reason: 'workos_authority_mismatch' });
});

it('imports WorkOS with the connection and never an email tie', () => {
  const decision = resolveContinuityIdentity(
    row('workos', 'prof_test'),
    proof('workos', 'prof_test', 'prof_test', {
      workosConnectionId: 'conn_test',
      workosOrganizationId: 'org_test',
      verifiedEmail: 'fixture@example.test',
    }),
    context(['workos'], { workosAuthority })
  );
  expect(decision).toEqual({
    status: 'importable',
    identity: {
      provider: 'workos',
      provider_subject: 'prof_test',
      verified_email: null,
      workos_connection_id: 'conn_test',
      linked_at: LINKED_AT,
    },
  });
});

it('refuses a WorkOS connection or organization on another provider', () => {
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  expect(
    resolveContinuityIdentity(
      row('openai', accountId),
      proof('openai', accountId, 'openai-subject', {
        workosConnectionId: 'conn_test',
      }),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'proof_mismatch' });
});

it('refuses missing registration, missing proof and a proof for another method', () => {
  expect(
    resolveContinuityIdentity(
      row('openai', `${OPENAI_ISSUER}#openai-subject`),
      null,
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'proof_missing' });
  expect(
    resolveContinuityIdentity(
      row('openai', `${OPENAI_ISSUER}#openai-subject`),
      proof('openai', `${OPENAI_ISSUER}#openai-subject`, 'openai-subject'),
      context(['openai'], {
        registrations: { ...registrations, openai: undefined },
      })
    )
  ).toEqual({ status: 'refused', reason: 'registration_unavailable' });
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  expect(
    resolveContinuityIdentity(
      row('openai', accountId),
      proof('openai', `${OPENAI_ISSUER}#other`, 'openai-subject'),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'proof_mismatch' });
  expect(
    resolveContinuityIdentity(
      row('openai', accountId),
      proof('openai', accountId, 'openai-subject', { provider: 'apple' }),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'proof_mismatch' });
});

it('refuses a proof whose observation time is not a timestamp', () => {
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  expect(
    resolveContinuityIdentity(
      row('openai', accountId),
      proof('openai', accountId, 'openai-subject', {
        observedAt: 'not-a-time',
      }),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'proof_mismatch' });
});

it('refuses a verified mailbox that is not the method row mailbox', () => {
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  expect(
    resolveContinuityIdentity(
      row('openai', accountId, 'fixture@example.test'),
      proof('openai', accountId, 'openai-subject', {
        verifiedEmail: 'another@example.test',
      }),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'proof_mailbox_mismatch' });
});

it('refuses an empty or oversized subject', () => {
  expect(
    resolveContinuityIdentity(
      row('openai', `${OPENAI_ISSUER}#`),
      proof('openai', `${OPENAI_ISSUER}#`, ''),
      context(['openai'])
    )
  ).toEqual({ status: 'refused', reason: 'proof_mismatch' });
  const long = 's'.repeat(513);
  expect(
    resolveContinuityIdentity(
      row('anaconda', long),
      proof('anaconda', long, long),
      context(['anaconda'])
    )
  ).toEqual({ status: 'refused', reason: 'subject_mismatch' });
});

it('produces identities the import contract accepts', () => {
  const accountId = `${OPENAI_ISSUER}#openai-subject`;
  const decision = resolveContinuityIdentity(
    row('openai', accountId),
    proof('openai', accountId, 'openai-subject'),
    context(['openai'])
  );
  if (decision.status !== 'importable') throw new Error('expected an importable identity');
  expect(() =>
    AccountImportRequestSchema.parse({
      app_user_id: 'fixture-user',
      primary_email: 'fixture@example.test',
      status: 'active',
      verified_identities: [decision.identity],
      sso_authority: null,
      passkeys: [],
      source_version: 1,
    })
  ).not.toThrow();
});
