import {
  type ImportContinuityAttestation,
  type ImportContinuityProvider,
  UTS_ENDPOINTS,
} from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import type { UtsConfig } from '../../src/env';
import { importContinuityFor } from '../../src/subjects/import-continuity';

const config: UtsConfig = {
  environment: 'production',
  endpoints: UTS_ENDPOINTS.production,
  jurisdiction: 'eu',
  relyingParty: { rpId: 'app.kilo.ai', origins: ['https://app.kilo.ai'] },
  extensionReleaseClient: false,
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const VERSION = `sha256:${'a'.repeat(64)}`;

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

describe('linkedin import continuity', () => {
  it('admits only Web own LinkedIn app, since each app sees another member subject', async () => {
    expect(await statusOf('linkedin', 'linkedin-web', 'same_registration')).toBe('attested');
    expect(await statusOf('linkedin', 'another-app', 'same_registration')).toBe('invalid');
    expect(await statusOf('linkedin', 'another-app', 'public_oidc_subject')).toBe('invalid');
    expect(await statusOf('linkedin', 'linkedin-web', 'public_oidc_subject')).toBe('invalid');
  });
});
