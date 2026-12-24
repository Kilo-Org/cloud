import { awsSetupOwnerKey, awsSetupOwnerSchema } from '@kilocode/worker-utils/aws-onboarding';
import { describe, expect, it } from 'vitest';
import { ALL_ORGANIZATIONS, byocOwnerKey, byocOwnerSchema, enrolledByocOwner } from './owner.js';

describe('BYOC owner contract', () => {
  it('uses the canonical AWS onboarding owner schema and key encoding', () => {
    const owners = [
      { userId: 'user-1' },
      { organizationId: '11111111-1111-4111-8111-111111111111' },
    ];
    for (const owner of owners) {
      expect(byocOwnerSchema.parse(owner)).toEqual(awsSetupOwnerSchema.parse(owner));
      expect(byocOwnerKey(owner)).toBe(awsSetupOwnerKey(owner));
    }
    expect(byocOwnerKey({ userId: 'user-1' })).toBe('user:user-1');
    expect(byocOwnerKey({ organizationId: '11111111-1111-4111-8111-111111111111' })).toBe(
      '11111111-1111-4111-8111-111111111111'
    );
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
