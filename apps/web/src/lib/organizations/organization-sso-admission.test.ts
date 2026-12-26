import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  NO_SSO_PROOF,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/app-shared/organizations/sso-policy';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { enforceOrganizationSsoPolicy } from './organization-sso-admission';

jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => ({
  resolveEffectiveOrganizationSsoPolicy: jest.fn(),
}));

const mockedResolve = jest.mocked(resolveEffectiveOrganizationSsoPolicy);

describe('enforceOrganizationSsoPolicy', () => {
  beforeEach(() => {
    jest.resetAllMocks();
  });

  it('admits the caller when the normalized organization policy permits it', async () => {
    mockedResolve.mockResolvedValue({
      status: 'not_required',
      organizationId: 'org_123',
    } as EffectiveOrganizationSsoPolicy);

    const result = await enforceOrganizationSsoPolicy({
      organizationId: 'ORG_123',
      proof: NO_SSO_PROOF,
      deniedError: 'sso_required',
    });

    expect(result).toBeNull();
    expect(mockedResolve).toHaveBeenCalledWith('org_123');
  });

  it('refuses unadmitted callers with the route error and no-store caching', async () => {
    mockedResolve.mockResolvedValue({
      status: 'required',
      organizationId: 'org_123',
      source: 'self',
      sourceOrganizationId: 'org_123',
      domains: ['example.com'],
    });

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
    const resolvePolicy = jest.fn().mockResolvedValue({
      status: 'not_required',
      organizationId: 'org_123',
    } satisfies EffectiveOrganizationSsoPolicy);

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
