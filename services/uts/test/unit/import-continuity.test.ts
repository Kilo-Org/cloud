import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  type AccountImportRequest,
  type ImportContinuityAttestation,
  type ImportContinuityProvider,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import type { UtsConfig } from '../../src/env';
import {
  BUNDLED_PRODUCTION_CONTINUITY_SELECTOR,
  continuitySettingsFromEvidence,
  importContinuityFor,
} from '../../src/subjects/import-continuity';

const config: UtsConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  jurisdiction: 'eu',
  relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const VERSION = `sha256:${'a'.repeat(64)}`;

describe('bundled production continuity selector', () => {
  it('derives attestations and versions from the canonical evidence file', () => {
    const evidence = JSON.parse(
      readFileSync(
        new URL('../../import-continuity-evidence.json', import.meta.url).pathname,
        'utf8'
      )
    ) as Record<string, Record<string, unknown>>;
    const expectedAttestations: Record<string, ImportContinuityAttestation> = {};
    const expectedVersions: Record<string, string> = {};
    for (const [provider, entry] of Object.entries(evidence)) {
      const version = `sha256:${createHash('sha256').update(JSON.stringify(entry)).digest('hex')}`;
      const shared = entry.registration as ImportContinuityAttestation['legacy'] | undefined;
      expectedAttestations[provider] = {
        sourceEnvironment: 'production',
        basis: entry.basis as ImportContinuityAttestation['basis'],
        legacy: shared ?? (entry.legacy as ImportContinuityAttestation['legacy']),
        uts: shared ?? (entry.uts as ImportContinuityAttestation['uts']),
        utsRegistrationVersion: version,
        evidence: entry.evidence as string,
      };
      expectedVersions[provider] = version;
    }
    expect(continuitySettingsFromEvidence(evidence)).toEqual({
      attestations: expectedAttestations,
      versions: expectedVersions,
    });
  });

  it('rejects malformed evidence without throwing', () => {
    expect(continuitySettingsFromEvidence(null)).toBeNull();
    expect(continuitySettingsFromEvidence({ apple: { basis: 'same_registration' } })).toBeNull();
  });

  const sharedRegistrationEntry = {
    basis: 'same_registration',
    registration: {
      issuer: 'https://appleid.apple.com',
      clientId: 'ai.kilo.web',
      teamId: 'X96D76J65Z',
    },
    evidence: 'fixture-shared',
  };

  const distinctRegistrationEntry = {
    basis: 'public_oidc_subject',
    legacy: {
      issuer: 'https://auth.anaconda.com/api/auth',
      clientId: 'fixture-legacy-client',
      teamId: null,
    },
    uts: {
      issuer: 'https://auth.anaconda.com/api/auth',
      clientId: 'fixture-uts-client',
      teamId: null,
    },
    evidence: 'fixture-distinct',
  };

  it('rejects unrecognized provider keys even when the entry is structurally valid', () => {
    expect(continuitySettingsFromEvidence({ apple: sharedRegistrationEntry })).not.toBeNull();
    expect(continuitySettingsFromEvidence({ anaconda: distinctRegistrationEntry })).not.toBeNull();

    expect(continuitySettingsFromEvidence({ unknown: sharedRegistrationEntry })).toBeNull();
    expect(continuitySettingsFromEvidence({ unknown: distinctRegistrationEntry })).toBeNull();
    expect(
      continuitySettingsFromEvidence({
        apple: sharedRegistrationEntry,
        unknown: sharedRegistrationEntry,
      })
    ).toBeNull();
    expect(
      continuitySettingsFromEvidence({
        unknown: distinctRegistrationEntry,
        anaconda: distinctRegistrationEntry,
      })
    ).toBeNull();
    expect(continuitySettingsFromEvidence({ Apple: sharedRegistrationEntry })).toBeNull();
    expect(
      continuitySettingsFromEvidence({
        apple: sharedRegistrationEntry,
        OpenAI: sharedRegistrationEntry,
      })
    ).toBeNull();
  });

  it('rejects non-object evidence without throwing', () => {
    expect(continuitySettingsFromEvidence(undefined)).toBeNull();
    expect(continuitySettingsFromEvidence('evidence')).toBeNull();
    expect(continuitySettingsFromEvidence(42)).toBeNull();
    expect(continuitySettingsFromEvidence(true)).toBeNull();
    expect(continuitySettingsFromEvidence([])).toBeNull();
    expect(continuitySettingsFromEvidence([sharedRegistrationEntry])).toBeNull();
    expect(continuitySettingsFromEvidence([distinctRegistrationEntry])).toBeNull();
  });
});

type ImportedIdentity = AccountImportRequest['verified_identities'][number];
type ImportedProvider = ImportedIdentity['provider'];

function legacyIdentity(provider: ImportedProvider): ImportedIdentity {
  return {
    provider,
    provider_subject: 'fixture-legacy-subject',
    verified_email: null,
    workos_connection_id: null,
    linked_at: '2026-01-01T00:00:00.000Z',
  };
}

function legacyAdmission(
  settings: {
    UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS?: string;
    UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS?: string;
  },
  provider: ImportedProvider = 'gitlab'
) {
  const continuity = importContinuityFor(
    { ...settings } as Parameters<typeof importContinuityFor>[0],
    config,
    async () => ({ status: 'read', values: {} })
  );
  return continuity.admits({
    app_user_id: 'fixture-user',
    primary_email: 'owner@example.com',
    status: 'active',
    verified_identities: [legacyIdentity(provider)],
    sso_authority: null,
    passkeys: [],
    source_version: 1,
  } as AccountImportRequest);
}

describe('legacy unattested GitLab admission with bundled production continuity', () => {
  const bundled = BUNDLED_PRODUCTION_CONTINUITY_SELECTOR;
  const bothBundled = {
    UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: bundled,
    UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: bundled,
  };

  it('admits legacy GitLab when both settings use the trimmed bundled selector', async () => {
    expect(await legacyAdmission(bothBundled)).toBe('admitted');
    expect(
      await legacyAdmission({
        UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: `  ${bundled}\n`,
        UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: `\t${bundled}  `,
      })
    ).toBe('admitted');
  });

  it('still refuses unattested non-GitLab providers with bundled settings', async () => {
    expect(await legacyAdmission(bothBundled, 'openai')).toBe('refused');
  });

  it('refuses legacy GitLab when bundled is mixed with inline gitlab attestations', async () => {
    const pair: ImportContinuityAttestation = {
      sourceEnvironment: 'production',
      basis: 'gitlab_rest_id_equals_oidc_sub',
      legacy: { issuer: 'https://gitlab.com', clientId: 'fixture-gitlab-web', teamId: null },
      uts: { issuer: 'https://gitlab.com', clientId: 'fixture-gitlab-uts', teamId: null },
      utsRegistrationVersion: VERSION,
      evidence: 'fixture-gitlab',
    };
    for (const attestations of [
      JSON.stringify({ gitlab: null }),
      JSON.stringify({ gitlab: pair }),
    ]) {
      expect(
        await legacyAdmission({
          UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: attestations,
          UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: bundled,
        })
      ).toBe('refused');
    }
    expect(
      await legacyAdmission({
        UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: bundled,
        UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({ gitlab: VERSION }),
      })
    ).toBe('refused');
  });

  it('refuses legacy GitLab when bundled is mixed with malformed or invalid inline JSON', async () => {
    const invalid = ['not json', '"not-an-object"', JSON.stringify({ gitlab: { invalid: true } })];
    for (const value of invalid) {
      expect(
        await legacyAdmission({
          UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: value,
          UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: bundled,
        })
      ).toBe('refused');
      expect(
        await legacyAdmission({
          UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: bundled,
          UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: value,
        })
      ).toBe('refused');
    }
  });

  it('admits legacy GitLab when bundled is paired with unset or valid inline settings without gitlab', async () => {
    expect(
      await legacyAdmission({
        UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: bundled,
      })
    ).toBe('admitted');
    expect(
      await legacyAdmission({
        UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: bundled,
      })
    ).toBe('admitted');
    expect(
      await legacyAdmission({
        UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: bundled,
        UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify({ openai: VERSION }),
      })
    ).toBe('admitted');
    expect(
      await legacyAdmission({
        UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ openai: null }),
        UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: bundled,
      })
    ).toBe('admitted');
  });
});

const PROVIDERS = {
  openai: { issuer: 'https://auth.openai.com', client: 'openai-uts' },
  anaconda: { issuer: 'https://auth.anaconda.com/api/auth', client: 'anaconda-uts' },
  linkedin: { issuer: 'https://www.linkedin.com/oauth', client: 'linkedin-web' },
} as const;

/** UTS's registration of `provider`, attested against a Web registration with `webClient`. */
async function statusOf(
  provider: keyof typeof PROVIDERS,
  webClient: string,
  basis: ImportContinuityAttestation['basis']
) {
  const { issuer, client } = PROVIDERS[provider];
  const pair: ImportContinuityAttestation = {
    sourceEnvironment: 'production',
    basis,
    legacy: { issuer, clientId: webClient, teamId: null },
    uts: { issuer, clientId: client, teamId: null },
    utsRegistrationVersion: VERSION,
    evidence: `fixture-${provider}`,
  };
  const versions: Partial<Record<ImportContinuityProvider, string>> = { [provider]: VERSION };
  const continuity = importContinuityFor(
    {
      SIGNIN_OPENAI_CLIENT_ID: PROVIDERS.openai.client,
      SIGNIN_ANACONDA_CLIENT_ID: PROVIDERS.anaconda.client,
      SIGNIN_LINKEDIN_CLIENT_ID: PROVIDERS.linkedin.client,
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ [provider]: pair }),
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify(versions),
    },
    config,
    async () => ({
      status: 'read',
      values: {
        SIGNIN_OPENAI_CLIENT_SECRET: 'secret',
        SIGNIN_ANACONDA_CLIENT_SECRET: 'secret',
        SIGNIN_LINKEDIN_CLIENT_SECRET: 'secret',
      },
    })
  );
  return (await continuity.read())[provider]?.status;
}

describe.each(['openai', 'anaconda'] as const)('%s import continuity', provider => {
  const { client } = PROVIDERS[provider];

  it('admits the same client as the same registration', async () => {
    expect(await statusOf(provider, client, 'same_registration')).toBe('attested');
  });

  it('refuses the same client attested as a public subject on distinct clients', async () => {
    expect(await statusOf(provider, client, 'public_oidc_subject')).toBe('invalid');
  });

  it('admits a distinct client with an equal public subject, and not as the same registration', async () => {
    expect(await statusOf(provider, 'web-client', 'public_oidc_subject')).toBe('attested');
    expect(await statusOf(provider, 'web-client', 'same_registration')).toBe('invalid');
  });
});

const OPENAI_PAIR: ImportContinuityAttestation = {
  sourceEnvironment: 'production',
  basis: 'same_registration',
  legacy: { issuer: 'https://auth.openai.com', clientId: 'openai-uts', teamId: null },
  uts: { issuer: 'https://auth.openai.com', clientId: 'openai-uts', teamId: null },
  utsRegistrationVersion: VERSION,
  evidence: 'fixture-openai',
};

const APPLE_TEAM = 'fixture-team';

const APPLE_PAIR: ImportContinuityAttestation = {
  sourceEnvironment: 'production',
  basis: 'same_registration',
  legacy: { issuer: 'https://appleid.apple.com', clientId: 'services-id', teamId: APPLE_TEAM },
  uts: { issuer: 'https://appleid.apple.com', clientId: 'services-id', teamId: APPLE_TEAM },
  utsRegistrationVersion: VERSION,
  evidence: 'fixture-apple',
};

function continuityAdmitting(
  pairs: Partial<Record<ImportContinuityProvider, ImportContinuityAttestation>>
) {
  const versions = Object.fromEntries(
    Object.keys(pairs).map(provider => [provider, VERSION])
  ) as Partial<Record<ImportContinuityProvider, string>>;
  return importContinuityFor(
    {
      SIGNIN_OPENAI_CLIENT_ID: 'openai-uts',
      SIGNIN_APPLE_CLIENT_ID: 'services-id',
      SIGNIN_APPLE_TEAM_ID: APPLE_TEAM,
      SIGNIN_APPLE_KEY_ID: 'fixture-key',
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify(pairs),
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify(versions),
    },
    config,
    async () => ({
      status: 'read',
      values: {
        SIGNIN_OPENAI_CLIENT_SECRET: 'secret',
        SIGNIN_APPLE_PRIVATE_KEY: 'fixture-key',
      },
    })
  );
}

const SSO_AUTHORITY = {
  app_organization_id: '3f1c4c16-1f0a-4c47-9f5e-2b9d4f6a8c21',
  workos_organization_id: 'org_fixture',
  workos_connection_id: 'conn_fixture',
  role: 'member',
} as const;

function ssoIdentity(
  provider: 'openai' | 'apple',
  continuity: ImportContinuityAttestation
): ImportedIdentity {
  return {
    provider,
    provider_subject: 'fixture-subject',
    verified_email: null,
    workos_connection_id: null,
    linked_at: '2026-01-01T00:00:00.000Z',
    continuity,
  };
}

/** A WorkOS identity names the SSO connection; Web always pairs one with the scoped identity. */
function workosIdentity(connectionId: string): ImportedIdentity {
  return {
    provider: 'workos',
    provider_subject: 'fixture-workos-subject',
    verified_email: null,
    workos_connection_id: connectionId,
    linked_at: '2026-01-01T00:00:00.000Z',
  };
}

function mirrorRequest(
  fields: Partial<Pick<AccountImportRequest, 'status' | 'sso_authority'>> & {
    identities?: ImportedIdentity[];
  } = {}
): AccountImportRequest {
  const { identities = [ssoIdentity('openai', OPENAI_PAIR)], ...rest } = fields;
  return {
    mode: 'web_mirror',
    rp_id: 'app.kilo.ai',
    app_user_id: 'fixture-user',
    primary_email: 'owner@example.com',
    status: 'active',
    verified_identities: identities,
    sso_authority: null,
    passkeys: [],
    source_version: 1,
    ...rest,
  } as AccountImportRequest;
}

describe('mirror primary mailbox admission', () => {
  it('admits a web mirror SSO copy whose identities carry no verified mailbox', async () => {
    for (const provider of ['openai', 'apple'] as const) {
      const pair = provider === 'openai' ? OPENAI_PAIR : APPLE_PAIR;
      const continuity = continuityAdmitting({ [provider]: pair });
      const request = mirrorRequest({
        sso_authority: SSO_AUTHORITY,
        identities: [
          ssoIdentity(provider, pair),
          workosIdentity(SSO_AUTHORITY.workos_connection_id),
        ],
      });
      expect(await continuity.admits(request)).toBe('admitted');
    }
  });

  it('admits a blocked web mirror copy with no verified mailbox', async () => {
    const continuity = continuityAdmitting({ openai: OPENAI_PAIR });
    const request = mirrorRequest({ status: 'blocked' });
    expect(await continuity.admits(request)).toBe('admitted');
  });

  it('admits an active web mirror copy with a verified primary mailbox', async () => {
    const continuity = continuityAdmitting({ openai: OPENAI_PAIR });
    const identity = {
      ...ssoIdentity('openai', OPENAI_PAIR),
      verified_email: 'owner@example.com',
    };
    const request = mirrorRequest({ identities: [identity] });
    expect(await continuity.admits(request)).toBe('admitted');
  });

  it('refuses an active web mirror copy with neither SSO nor a verified mailbox', async () => {
    const continuity = continuityAdmitting({ openai: OPENAI_PAIR });
    const request = mirrorRequest({ status: 'active' });
    expect(await continuity.admits(request)).toBe('refused');
  });

  it('refuses a non-mirror SSO import with no verified mailbox', async () => {
    const continuity = continuityAdmitting({ openai: OPENAI_PAIR });
    const request: AccountImportRequest = {
      app_user_id: 'fixture-user',
      primary_email: 'owner@example.com',
      status: 'active',
      verified_identities: [ssoIdentity('openai', OPENAI_PAIR)],
      sso_authority: SSO_AUTHORITY,
      passkeys: [],
      source_version: 1,
    };
    expect(await continuity.admits(request)).toBe('refused');
  });
});

describe('linkedin import continuity', () => {
  it('admits only Web own LinkedIn app, since each app sees another member subject', async () => {
    expect(await statusOf('linkedin', 'linkedin-web', 'same_registration')).toBe('attested');
    expect(await statusOf('linkedin', 'another-app', 'same_registration')).toBe('invalid');
    expect(await statusOf('linkedin', 'another-app', 'public_oidc_subject')).toBe('invalid');
    expect(await statusOf('linkedin', 'linkedin-web', 'public_oidc_subject')).toBe('invalid');
  });
});

describe('mixed bundled and inline continuity settings', () => {
  const bundledSettings = (() => {
    const evidence = JSON.parse(
      readFileSync(
        new URL('../../import-continuity-evidence.json', import.meta.url).pathname,
        'utf8'
      )
    ) as unknown;
    const settings = continuitySettingsFromEvidence(evidence);
    if (settings === null) throw new Error('fixture evidence must be valid');
    return settings;
  })();

  const signInVars = {
    SIGNIN_OPENAI_CLIENT_ID: bundledSettings.attestations.openai!.uts.clientId,
    SIGNIN_ANACONDA_CLIENT_ID: bundledSettings.attestations.anaconda!.uts.clientId,
    SIGNIN_APPLE_CLIENT_ID: bundledSettings.attestations.apple!.uts.clientId,
    SIGNIN_APPLE_TEAM_ID: bundledSettings.attestations.apple!.uts.teamId!,
    SIGNIN_APPLE_KEY_ID: 'fixture-key',
    SIGNIN_LINKEDIN_CLIENT_ID: bundledSettings.attestations.linkedin!.uts.clientId,
  };

  const signInSecrets = {
    SIGNIN_OPENAI_CLIENT_SECRET: 'secret',
    SIGNIN_ANACONDA_CLIENT_SECRET: 'secret',
    SIGNIN_APPLE_PRIVATE_KEY: 'fixture-key',
    SIGNIN_LINKEDIN_CLIENT_SECRET: 'secret',
  };

  function mixedContinuity(settings: {
    UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS?: string;
    UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS?: string;
  }) {
    return importContinuityFor({ ...signInVars, ...settings }, config, async () => ({
      status: 'read',
      values: signInSecrets,
    }));
  }

  function claimRequest(
    provider: ImportContinuityProvider,
    continuity: ImportContinuityAttestation
  ): AccountImportRequest {
    return {
      app_user_id: 'fixture-user',
      primary_email: 'owner@example.com',
      status: 'active',
      verified_identities: [
        {
          provider,
          provider_subject: 'fixture-subject',
          verified_email: 'owner@example.com',
          workos_connection_id: null,
          linked_at: '2026-01-01T00:00:00.000Z',
          continuity,
        },
      ],
      sso_authority: null,
      passkeys: [],
      source_version: 1,
    } as AccountImportRequest;
  }

  it('reads and admits bundled attestations with inline versions', async () => {
    const versions = {
      openai: bundledSettings.versions.openai!,
      apple: bundledSettings.versions.apple!,
      anaconda: bundledSettings.versions.anaconda!,
      linkedin: bundledSettings.versions.linkedin!,
      anthropic: `sha256:${'b'.repeat(64)}`,
    };
    const continuity = mixedContinuity({
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: ` ${BUNDLED_PRODUCTION_CONTINUITY_SELECTOR}\n`,
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify(versions),
    });
    const read = await continuity.read();

    for (const provider of ['openai', 'apple', 'anaconda', 'linkedin'] as const) {
      expect(read[provider]?.status).toBe('attested');
    }
    expect(read.anthropic?.status).toBe('mismatch');
    expect(read.gitlab?.status).toBe('unattested');

    for (const provider of ['openai', 'apple', 'anaconda', 'linkedin'] as const) {
      const status = read[provider];
      if (status?.status !== 'attested') throw new Error('expected attested provider');
      expect(await continuity.admits(claimRequest(provider, status.pair))).toBe('admitted');
      expect(
        await continuity.admits(
          claimRequest(provider, { ...status.pair, evidence: 'altered-evidence' })
        )
      ).toBe('refused');
    }
    expect(
      await continuity.admits(claimRequest('anthropic', bundledSettings.attestations.anthropic!))
    ).toBe('refused');

    const { apple: _omittedApple, ...versionsWithoutApple } = versions;
    const omittedBundled = mixedContinuity({
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: BUNDLED_PRODUCTION_CONTINUITY_SELECTOR,
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: JSON.stringify(versionsWithoutApple),
    });
    const readOmitted = await omittedBundled.read();
    expect(readOmitted.apple?.status).toBe('invalid');
    expect(
      await omittedBundled.admits(claimRequest('apple', bundledSettings.attestations.apple!))
    ).toBe('refused');
  });

  it('reads and admits inline attestations with bundled versions', async () => {
    const pair = bundledSettings.attestations.openai!;
    const continuity = mixedContinuity({
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ openai: pair }),
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: `\t${BUNDLED_PRODUCTION_CONTINUITY_SELECTOR} `,
    });
    const read = await continuity.read();

    expect(read.openai?.status).toBe('attested');
    expect(read.anaconda?.status).toBe('unattested');
    const status = read.openai;
    if (status?.status !== 'attested') throw new Error('expected attested provider');
    expect(await continuity.admits(claimRequest('openai', status.pair))).toBe('admitted');
    expect(
      await continuity.admits(
        claimRequest('openai', {
          ...status.pair,
          uts: { ...status.pair.uts, clientId: 'altered-client' },
        })
      )
    ).toBe('refused');

    const mismatch = mixedContinuity({
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({
        openai: { ...pair, utsRegistrationVersion: VERSION },
      }),
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: BUNDLED_PRODUCTION_CONTINUITY_SELECTOR,
    });
    expect((await mismatch.read()).openai?.status).toBe('mismatch');
    expect(
      await mismatch.admits(claimRequest('openai', { ...pair, utsRegistrationVersion: VERSION }))
    ).toBe('refused');

    const omitted = mixedContinuity({
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ openai: null }),
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: BUNDLED_PRODUCTION_CONTINUITY_SELECTOR,
    });
    expect((await omitted.read()).openai?.status).toBe('unattested');

    const gitlabPair: ImportContinuityAttestation = {
      sourceEnvironment: 'production',
      basis: 'gitlab_rest_id_equals_oidc_sub',
      legacy: { issuer: 'https://gitlab.com', clientId: 'fixture-gitlab-web', teamId: null },
      uts: { issuer: 'https://gitlab.com', clientId: 'fixture-gitlab-uts', teamId: null },
      utsRegistrationVersion: VERSION,
      evidence: 'fixture-gitlab',
    };
    const missingVersion = mixedContinuity({
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ gitlab: gitlabPair }),
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: BUNDLED_PRODUCTION_CONTINUITY_SELECTOR,
    });
    expect((await missingVersion.read()).gitlab?.status).toBe('invalid');
    expect(await missingVersion.admits(claimRequest('gitlab', gitlabPair))).toBe('refused');
  });

  it('fails closed when bundled settings are mixed with malformed inline JSON', async () => {
    const bundledAttestations = mixedContinuity({
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: BUNDLED_PRODUCTION_CONTINUITY_SELECTOR,
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: 'not json',
    });
    const readBundledAttestations = await bundledAttestations.read();
    expect(readBundledAttestations.openai?.status).toBe('invalid');
    expect(readBundledAttestations.gitlab?.status).toBe('unattested');
    expect(
      await bundledAttestations.admits(claimRequest('openai', bundledSettings.attestations.openai!))
    ).toBe('refused');

    const bundledVersions = mixedContinuity({
      UTS_ACCOUNT_IMPORT_PROVIDER_ATTESTATIONS: JSON.stringify({ openai: 'not-an-attestation' }),
      UTS_ACCOUNT_IMPORT_PROVIDER_REGISTRATION_VERSIONS: BUNDLED_PRODUCTION_CONTINUITY_SELECTOR,
    });
    const readBundledVersions = await bundledVersions.read();
    for (const provider of ['openai', 'apple', 'anaconda', 'linkedin', 'gitlab'] as const) {
      expect(readBundledVersions[provider]?.status).toBe('invalid');
    }
    expect(
      await bundledVersions.admits(claimRequest('openai', bundledSettings.attestations.openai!))
    ).toBe('refused');
  });
});
