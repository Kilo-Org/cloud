import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import {
  resolveEffectiveOrganizationSsoPolicies,
  resolveEffectiveOrganizationSsoPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  browserSsoProofFromAuth,
  enforceOrganizationSsoPolicy,
  filterOrganizationIdsBySso,
  resolveEffectiveOrganizationSsoPoliciesOrThrow,
  ssoProofFromContext,
} from './organization-sso-admission';

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
  resolveEffectiveOrganizationSsoPolicies: jest.fn(),
}));

const mockedResolve = jest.mocked(resolveEffectiveOrganizationSsoPolicy);
const mockedResolvePolicies = jest.mocked(resolveEffectiveOrganizationSsoPolicies);

const notRequired = (organizationId: string): EffectiveOrganizationSsoPolicy => ({
  status: 'not_required',
  organizationId,
});

const required = (organizationId: string): EffectiveOrganizationSsoPolicy => ({
  status: 'required',
  organizationId,
  source: 'self',
  sourceOrganizationId: organizationId,
  domains: ['example.com'],
});

describe('enforceOrganizationSsoPolicy', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('admits the caller when the normalized organization policy permits it', async () => {
    mockedResolve.mockResolvedValue(notRequired('org_123'));

    const result = await enforceOrganizationSsoPolicy({
      organizationId: 'ORG_123',
      proof: NO_SSO_PROOF,
      deniedError: 'sso_required',
    });

    expect(result).toBeNull();
    expect(mockedResolve).toHaveBeenCalledWith('org_123');
  });

  it('refuses unadmitted callers with the route error and no-store caching', async () => {
    mockedResolve.mockResolvedValue(required('org_123'));

    const result = await enforceOrganizationSsoPolicy({
      organizationId: 'ORG_123',
      proof: NO_SSO_PROOF,
      deniedError: 'sso_required',
    });

    expect(result?.status).toBe(403);
    expect(result?.headers.get('cache-control')).toBe('no-store');
    expect(await result?.json()).toEqual({ error: 'sso_required' });
  });

  it('fails closed with 503 and reports policy resolution errors', async () => {
    const failure = new Error('policy unavailable');
    mockedResolve.mockRejectedValue(failure);
    const onPolicyError = jest.fn();

    const result = await enforceOrganizationSsoPolicy({
      organizationId: 'ORG_123',
      proof: NO_SSO_PROOF,
      deniedError: 'sso_required',
      onPolicyError,
    });

    expect(onPolicyError).toHaveBeenCalledWith(failure);
    expect(result?.status).toBe(503);
    expect(result?.headers.get('cache-control')).toBe('no-store');
    expect(await result?.json()).toEqual({ error: 'Organization SSO policy is unavailable' });
  });

  it('uses the caller-supplied resolver when provided', async () => {
    const resolvePolicy = jest.fn(
      async (_organizationId: string): Promise<EffectiveOrganizationSsoPolicy> =>
        notRequired('org_123')
    );

    const result = await enforceOrganizationSsoPolicy({
      organizationId: 'ORG_123',
      proof: NO_SSO_PROOF,
      deniedError: 'sso_required',
      resolvePolicy,
    });

    expect(result).toBeNull();
    expect(resolvePolicy).toHaveBeenCalledWith('org_123');
    expect(mockedResolve).not.toHaveBeenCalled();
  });
});

describe('ssoProofFromContext', () => {
  it('never borrows browser proof for a non-interactive UTS bearer', () => {
    expect(
      ssoProofFromContext({
        userBearerFamily: 'uts',
        browserSso: { ssoOrganizationId: 'org_1', workosOrganizationId: 'workos_1' },
      })
    ).toEqual(NO_SSO_PROOF);
  });

  it('prefers signedOrganizationId over the legacy utsSignedOrganizationId field', () => {
    expect(
      ssoProofFromContext({
        userBearerFamily: 'uts',
        signedOrganizationId: 'org_canonical',
        utsSignedOrganizationId: 'org_legacy',
        utsInteractiveSso: { amr: ['sso'] },
      })
    ).toMatchObject({ kind: 'interactive', tokenOrganizationId: 'org_canonical' });
  });

  it('falls back to utsSignedOrganizationId when signedOrganizationId is absent', () => {
    expect(
      ssoProofFromContext({
        userBearerFamily: 'uts',
        utsSignedOrganizationId: 'org_legacy',
        utsInteractiveSso: { amr: ['sso'] },
      })
    ).toMatchObject({ kind: 'interactive', tokenOrganizationId: 'org_legacy' });
  });

  it('uses browser provenance when the credential is not a UTS bearer', () => {
    expect(
      ssoProofFromContext({
        browserSso: { ssoOrganizationId: 'ORG_1' },
      })
    ).toMatchObject({ kind: 'browser', kiloSourceOrganizationId: 'org_1' });
  });
});

describe('browserSsoProofFromAuth', () => {
  it('never borrows browser-session proof for a UTS credential', () => {
    expect(
      browserSsoProofFromAuth({
        userBearerFamily: 'uts',
        webSessionId: 'session_1',
        browserSessionFamily: 'web',
        ssoSourceOrganizationId: 'org_1',
        browserSessionSsoOrganization: 'workos_1',
      })
    ).toEqual(NO_SSO_PROOF);
  });

  it('fails closed when no browser-session provenance is present', () => {
    expect(browserSsoProofFromAuth({})).toEqual(NO_SSO_PROOF);
  });

  it('maps matching browser-session provenance into browser proof', () => {
    expect(
      browserSsoProofFromAuth({
        browserSessionFamily: 'web',
        ssoSourceOrganizationId: 'ORG_1',
        browserSessionSsoOrganization: 'workos_1',
      })
    ).toEqual({
      kind: 'browser',
      kiloSourceOrganizationId: 'org_1',
      workosOrganizationId: 'workos_1',
    });
  });

  it('treats a source organization alone as browser-session provenance', () => {
    expect(
      browserSsoProofFromAuth({
        ssoSourceOrganizationId: 'ORG_1',
      })
    ).toEqual({
      kind: 'browser',
      kiloSourceOrganizationId: 'org_1',
    });
  });
});

describe('resolveEffectiveOrganizationSsoPoliciesOrThrow', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('lowercases and deduplicates ids before resolving', async () => {
    mockedResolvePolicies.mockResolvedValue(
      new Map([
        ['org_1', notRequired('org_1')],
        ['org_2', notRequired('org_2')],
      ])
    );

    const policies = await resolveEffectiveOrganizationSsoPoliciesOrThrow([
      'ORG_1',
      'org_1',
      'Org_2',
    ]);

    expect(mockedResolvePolicies).toHaveBeenCalledWith(['org_1', 'org_2']);
    expect(policies.get('org_2')?.status).toBe('not_required');
  });

  it('fails closed when policy resolution fails', async () => {
    mockedResolvePolicies.mockRejectedValue(new Error('unavailable'));

    await expect(resolveEffectiveOrganizationSsoPoliciesOrThrow(['org_1'])).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Organization SSO policy is unavailable',
    });
  });
});

describe('filterOrganizationIdsBySso', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('preserves the caller casing while matching policies by lowercased id', async () => {
    mockedResolvePolicies.mockResolvedValue(
      new Map([
        ['org_1', notRequired('org_1')],
        ['org_2', required('org_2')],
      ])
    );

    await expect(
      filterOrganizationIdsBySso({}, ['ORG_1', 'ORG_2', 'org_missing'])
    ).resolves.toEqual(['ORG_1']);
    expect(mockedResolvePolicies).toHaveBeenCalledWith(['org_1', 'org_2', 'org_missing']);
  });
});
