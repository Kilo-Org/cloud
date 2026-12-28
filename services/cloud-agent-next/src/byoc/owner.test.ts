import { describe, expect, it } from 'vitest';
import {
  awsEc2ConfigurationEnvelope,
  awsSetupOwnerKey,
  awsSetupOwnerSchema,
} from '@kilocode/worker-utils/aws-onboarding';
import {
  ALL_ORGANIZATIONS,
  byocOwnerKey,
  byocOwnerSchema,
  enrolledByocOwner,
  type ByocOwner,
} from './owner.js';

describe('BYOC owner contract', () => {
  it('matches the AWS onboarding owner schema and key encoding', () => {
    expect(byocOwnerSchema).toBe(awsSetupOwnerSchema);

    const owners: ByocOwner[] = [
      { organizationId: '00000000-0000-4000-8000-000000000001' },
      { userId: 'oauth/provider/user' },
    ];
    for (const owner of owners) {
      expect(byocOwnerKey(owner)).toBe(awsSetupOwnerKey(owner));
    }

    const personal = { userId: 'oauth/provider/user' };
    const credentialId = '11111111-1111-4111-8111-111111111111';
    expect(byocOwnerKey(personal)).toBe('user:oauth/provider/user');
    expect(awsEc2ConfigurationEnvelope(personal, credentialId).aad).toBe(
      `byoc-aws-ec2-configuration:v1:${byocOwnerKey(personal)}:${credentialId}`
    );
    expect(
      awsEc2ConfigurationEnvelope(
        { organizationId: '00000000-0000-4000-8000-000000000001' },
        credentialId
      ).aad
    ).toBe(`byoc-aws-ec2-configuration:v1:00000000-0000-4000-8000-000000000001:${credentialId}`);

    expect(
      byocOwnerSchema.safeParse({
        organizationId: '00000000-0000-4000-8000-000000000001',
        userId: 'user-1',
      }).success
    ).toBe(false);
    expect(byocOwnerSchema.safeParse({ userId: 'user-1', extra: true }).success).toBe(false);
  });
});

describe('enrolledByocOwner', () => {
  it('enrolls every organization from the organization-only token', () => {
    expect(enrolledByocOwner(ALL_ORGANIZATIONS, { orgId: 'org-a' })).toEqual({
      organizationId: 'org-a',
    });
    expect(enrolledByocOwner(ALL_ORGANIZATIONS, { orgId: 'org-b' })).toEqual({
      organizationId: 'org-b',
    });
  });

  it('keeps a personal account out of the organization-only token', () => {
    expect(enrolledByocOwner(ALL_ORGANIZATIONS, { userId: 'user-1' })).toBeUndefined();
    expect(
      enrolledByocOwner(ALL_ORGANIZATIONS, { userId: 'user-1', orgId: undefined })
    ).toBeUndefined();
  });

  it('enrolls both owner kinds from the bare wildcard', () => {
    expect(enrolledByocOwner('*', { userId: 'user-1' })).toEqual({ userId: 'user-1' });
    expect(enrolledByocOwner('*', { orgId: 'org-a' })).toEqual({ organizationId: 'org-a' });
  });

  it('enrolls nobody from an empty or unset list', () => {
    expect(enrolledByocOwner(undefined, { userId: 'user-1' })).toBeUndefined();
    expect(enrolledByocOwner('', { orgId: 'org-a' })).toBeUndefined();
    expect(enrolledByocOwner('  ,  ', { orgId: 'org-a' })).toBeUndefined();
  });

  it('keeps an exact entry for its own owner kind only', () => {
    expect(enrolledByocOwner('user-1', { userId: 'user-1' })).toEqual({ userId: 'user-1' });
    expect(enrolledByocOwner('org-a', { orgId: 'org-a' })).toEqual({ organizationId: 'org-a' });
    expect(enrolledByocOwner('user-1', { orgId: 'org-a' })).toBeUndefined();
    expect(enrolledByocOwner('user-1', { userId: 'user-1', orgId: 'org-a' })).toBeUndefined();
    expect(enrolledByocOwner('org-a', { userId: 'user-1' })).toBeUndefined();
  });

  it('trims entries and accepts a mixed list', () => {
    const ids = ` org-a , ${ALL_ORGANIZATIONS} ,user-1 `;
    expect(enrolledByocOwner(ids, { orgId: 'org-b' })).toEqual({ organizationId: 'org-b' });
    expect(enrolledByocOwner(ids, { userId: 'user-1' })).toEqual({ userId: 'user-1' });
    expect(enrolledByocOwner(ids, { userId: 'user-2' })).toBeUndefined();
  });

  it('does not treat the token as a partial match', () => {
    expect(enrolledByocOwner('org:*', { orgId: 'org-a' })).toEqual({ organizationId: 'org-a' });
    expect(enrolledByocOwner('org', { orgId: 'org-a' })).toBeUndefined();
    expect(enrolledByocOwner('orgs', { orgId: 'org-a' })).toBeUndefined();
  });
});
