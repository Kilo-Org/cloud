import type { AccountImportContinuityRead } from '@kilocode/uts-contracts';
import { utsAuthMethodProofSchema } from '@kilocode/web-shared/lib/uts-bff/auth-method-proof';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import { __test__, planLinkImport, planSignupImport } from './uts-signup-import';

const GITHUB_ISSUER = 'https://github.com/login/oauth';

const CONTINUITY_VERSION = `sha256:${'a'.repeat(64)}`;
const ENV_KEYS = [
  'NODE_ENV',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
  'UTS_ACCOUNT_IMPORT_PROVIDERS',
  'ANACONDA_CLIENT_ID',
  'OPENAI_CLIENT_ID',
] as const;
const originalEnv = new Map(ENV_KEYS.map(key => [key, process.env[key]]));

function useProductionContinuityEnv() {
  const env = process.env as Record<string, string | undefined>;
  env.NODE_ENV = 'production';
  process.env.VERCEL = '1';
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
  process.env.UTS_ACCOUNT_IMPORT_PROVIDERS = 'anaconda,openai';
  process.env.ANACONDA_CLIENT_ID = 'anaconda-web';
  process.env.OPENAI_CLIENT_ID = 'openai-web';
}

function attestedRegistrations(): Extract<AccountImportContinuityRead, { status: 'read' }> {
  const anacondaLegacy = {
    issuer: 'https://auth.anaconda.com/api/auth',
    clientId: 'anaconda-web',
    teamId: null,
  };
  const openaiLegacy = { issuer: OPENAI_ISSUER, clientId: 'openai-web', teamId: null };
  return {
    status: 'read',
    registrations: {
      anaconda: {
        status: 'attested',
        pair: {
          sourceEnvironment: 'production',
          basis: 'public_oidc_subject',
          legacy: anacondaLegacy,
          uts: { ...anacondaLegacy, clientId: 'anaconda-uts' },
          utsRegistrationVersion: CONTINUITY_VERSION,
          evidence: 'evidence-1',
        },
      },
      openai: {
        status: 'attested',
        pair: {
          sourceEnvironment: 'production',
          basis: 'same_registration',
          legacy: openaiLegacy,
          uts: openaiLegacy,
          utsRegistrationVersion: CONTINUITY_VERSION,
          evidence: 'evidence-1',
        },
      },
    },
  };
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) delete process.env[key];
    else Reflect.set(process.env, key, value);
  }
});

describe('uts-signup-import GitHub issuer', () => {
  it('records the canonical GitHub OAuth issuer on signup proofs', async () => {
    const plan = await planSignupImport({
      provider: 'github',
      subject: '998877',
      email: 'octo@example.com',
      emailVerified: true,
      clientId: 'github-client-1',
      environment: 'production',
    });

    expect(plan.importable).toBe(true);
    if (!plan.importable) return;
    expect(plan.proof).toEqual(
      expect.objectContaining({
        provider: 'github',
        providerAccountId: '998877',
        issuer: GITHUB_ISSUER,
      })
    );
  });

  it('records the canonical GitHub OAuth issuer on link proofs', async () => {
    const plan = await planLinkImport({
      provider: 'github',
      subject: '998877',
      email: 'octo@example.com',
      emailVerified: true,
      clientId: 'github-client-1',
      observedAt: new Date().toISOString(),
      environment: 'production',
    });

    expect(plan.importable).toBe(true);
    if (!plan.importable) return;
    expect(plan.proof).toEqual(
      expect.objectContaining({
        provider: 'github',
        providerAccountId: '998877',
        issuer: GITHUB_ISSUER,
      })
    );
  });
});

describe('shared continuity qualification', () => {
  it('qualifies an attested Anaconda signup and attests its callback client', async () => {
    useProductionContinuityEnv();
    const registrations = attestedRegistrations();
    const readContinuity = async () => registrations;
    const input = {
      provider: 'anaconda' as const,
      subject: 'anaconda-subject',
      email: 'ada@example.com',
      emailVerified: true,
      clientId: 'anaconda-uts',
      environment: 'production' as const,
    };

    const plan = await planSignupImport(input, { readContinuity });
    expect(plan).toMatchObject({
      importable: true,
      proof: null,
      providerAccountId: 'anaconda-subject',
      continuityRegistrations: registrations.registrations,
    });

    expect(
      await planSignupImport({ ...input, clientId: 'wrong-client' }, { readContinuity })
    ).toEqual({ importable: false, reason: 'client_id_mismatch' });
  });

  it('requires the signup continuity identity to prove the primary email', async () => {
    useProductionContinuityEnv();
    const registrations = attestedRegistrations();

    expect(
      await planSignupImport(
        {
          provider: 'openai',
          subject: 'openai-subject',
          email: 'ada@example.com',
          emailVerified: false,
          clientId: 'openai-web',
          environment: 'production',
        },
        { readContinuity: async () => registrations }
      )
    ).toEqual({ importable: false, reason: 'unverified_primary_email' });
  });

  it('returns registration evidence only when a continuity read occurred', async () => {
    useProductionContinuityEnv();
    const registrations = attestedRegistrations();
    const input = {
      provider: 'openai' as const,
      subject: 'openai-subject',
      email: 'ada@example.com',
      emailVerified: true,
      clientId: 'openai-web',
      observedAt: new Date().toISOString(),
      environment: 'production' as const,
    };

    const plan = await planLinkImport(input, {
      readContinuity: async () => registrations,
    });
    expect(plan).toMatchObject({
      importable: true,
      continuityRegistrations: registrations.registrations,
    });
    if (!plan.importable) return;
    expect(plan.proof?.provider).toBe('openai');
  });

  it('enforces client attestation and only requires a primary email when asked', async () => {
    expect(typeof __test__.qualifyContinuity).toBe('function');
    const registrations = attestedRegistrations();
    const continuity = {
      approvedProviders: new Set(['anaconda', 'openai'] as const),
      registrations: {
        anaconda: {
          issuer: 'https://auth.anaconda.com/api/auth',
          clientId: 'anaconda-web',
          teamId: null,
        },
        openai: { issuer: OPENAI_ISSUER, clientId: 'openai-web', teamId: null },
      },
      uts: registrations.registrations,
      sourceEnvironment: 'production' as const,
    };
    const anacondaProof = utsAuthMethodProofSchema.parse({
      provider: 'anaconda',
      providerAccountId: 'anaconda-subject',
      subject: 'anaconda-subject',
      issuer: 'https://auth.anaconda.com/api/auth',
      clientId: 'wrong-client',
      verifiedEmail: 'ada@example.com',
      observedAt: new Date().toISOString(),
      sourceEnvironment: 'production',
    });
    const openaiProof = utsAuthMethodProofSchema.parse({
      provider: 'openai',
      providerAccountId: `${OPENAI_ISSUER}#openai-subject`,
      subject: 'openai-subject',
      issuer: OPENAI_ISSUER,
      clientId: 'openai-web',
      verifiedEmail: null,
      observedAt: new Date().toISOString(),
      sourceEnvironment: 'production',
    });
    const base = {
      rowEmail: 'ada@example.com',
      continuity,
    };

    await expect(
      __test__.qualifyContinuity({
        ...base,
        webProvider: 'anaconda',
        registration: continuity.registrations.anaconda,
        proof: anacondaProof,
        providerAccountId: 'anaconda-subject',
        clientId: 'wrong-client',
      })
    ).resolves.toEqual({ importable: false, reason: 'client_id_mismatch' });

    const openaiInput = {
      ...base,
      webProvider: 'openai' as const,
      registration: continuity.registrations.openai,
      proof: openaiProof,
      providerAccountId: `${OPENAI_ISSUER}#openai-subject`,
      clientId: 'openai-web',
    };
    await expect(
      __test__.qualifyContinuity({
        ...openaiInput,
        expectedPrimaryEmail: 'ada@example.com',
      })
    ).resolves.toEqual({ importable: false, reason: 'unverified_primary_email' });

    await expect(
      __test__.qualifyContinuity({
        ...openaiInput,
        continuity: { ...continuity, uts: undefined },
        readContinuity: async () => registrations,
      })
    ).resolves.toMatchObject({
      importable: true,
      storedProof: { provider: 'openai' },
      registrations: registrations.registrations,
    });
  });
});
