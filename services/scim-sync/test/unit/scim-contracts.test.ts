import { describe, expect, it } from 'vitest';

import {
  DirectoryMembershipSchema,
  DirectoryOrganizationUpsertSchema,
  DirectorySubOrganizationUpsertSchema,
  DirectoryUserRevokeAllSchema,
  DirectoryUserUpsertSchema,
  WorkOSIdSchema,
} from '@kilocode/scim-contracts';

function withNul(value: string): string {
  return `${value}\0`;
}

describe('SCIM request contracts', () => {
  it('accepts valid payloads for every request schema', () => {
    expect(
      DirectoryOrganizationUpsertSchema.safeParse({
        workOSOrganizationId: 'org_workos_01',
        name: 'Acme',
        capturedDomains: ['acme.test'],
      }).success
    ).toBe(true);
    expect(
      DirectorySubOrganizationUpsertSchema.safeParse({
        directoryId: 'directory_01',
        directoryIdpId: 'idp_grp_01',
        name: 'Engineering',
      }).success
    ).toBe(true);
    expect(
      DirectoryUserUpsertSchema.safeParse({
        directoryId: 'directory_01',
        email: 'ada@acme.test',
        firstName: 'Ada',
        lastName: 'Lovelace',
      }).success
    ).toBe(true);
    expect(
      DirectoryMembershipSchema.safeParse({
        directoryGroupId: 'dir_grp_01',
        externalId: 'dir_usr_01',
      }).success
    ).toBe(true);
    expect(DirectoryUserRevokeAllSchema.safeParse({ directoryId: 'directory_01' }).success).toBe(
      true
    );
  });

  it('rejects NUL bytes in organization fields', () => {
    const valid = {
      workOSOrganizationId: 'org_workos_01',
      name: 'Acme',
      capturedDomains: ['acme.test'],
    };

    expect(
      DirectoryOrganizationUpsertSchema.safeParse({
        ...valid,
        workOSOrganizationId: withNul(valid.workOSOrganizationId),
      }).success
    ).toBe(false);
    expect(
      DirectoryOrganizationUpsertSchema.safeParse({ ...valid, name: withNul(valid.name) }).success
    ).toBe(false);
    expect(
      DirectoryOrganizationUpsertSchema.safeParse({
        ...valid,
        capturedDomains: [withNul(valid.capturedDomains[0])],
      }).success
    ).toBe(false);
  });

  it('rejects NUL bytes in group fields', () => {
    const valid = {
      directoryId: 'directory_01',
      directoryIdpId: 'idp_grp_01',
      name: 'Engineering',
    };

    expect(
      DirectorySubOrganizationUpsertSchema.safeParse({
        ...valid,
        directoryId: withNul(valid.directoryId),
      }).success
    ).toBe(false);
    expect(
      DirectorySubOrganizationUpsertSchema.safeParse({
        ...valid,
        directoryIdpId: withNul(valid.directoryIdpId),
      }).success
    ).toBe(false);
    expect(
      DirectorySubOrganizationUpsertSchema.safeParse({ ...valid, name: withNul(valid.name) })
        .success
    ).toBe(false);
  });

  it('rejects NUL bytes in user fields', () => {
    const valid = {
      directoryId: 'directory_01',
      email: 'ada@acme.test',
      firstName: 'Ada',
      lastName: 'Lovelace',
    };

    expect(
      DirectoryUserUpsertSchema.safeParse({ ...valid, directoryId: withNul(valid.directoryId) })
        .success
    ).toBe(false);
    expect(
      DirectoryUserUpsertSchema.safeParse({ ...valid, email: withNul(valid.email) }).success
    ).toBe(false);
    expect(
      DirectoryUserUpsertSchema.safeParse({ ...valid, firstName: withNul(valid.firstName) }).success
    ).toBe(false);
    expect(
      DirectoryUserUpsertSchema.safeParse({ ...valid, lastName: withNul(valid.lastName) }).success
    ).toBe(false);
  });

  it('accepts a bounded non-empty identifier and rejects empty, long, or NUL inputs', () => {
    expect(WorkOSIdSchema.safeParse('directory_01').success).toBe(true);
    expect(WorkOSIdSchema.safeParse('').success).toBe(false);
    expect(WorkOSIdSchema.safeParse('x'.repeat(256)).success).toBe(false);
    expect(WorkOSIdSchema.safeParse(withNul('directory_01')).success).toBe(false);
  });

  it('rejects NUL bytes in membership and revocation fields', () => {
    expect(
      DirectoryMembershipSchema.safeParse({
        directoryGroupId: withNul('dir_grp_01'),
        externalId: 'dir_usr_01',
      }).success
    ).toBe(false);
    expect(
      DirectoryMembershipSchema.safeParse({
        directoryGroupId: 'dir_grp_01',
        externalId: withNul('dir_usr_01'),
      }).success
    ).toBe(false);
    expect(
      DirectoryUserRevokeAllSchema.safeParse({ directoryId: withNul('directory_01') }).success
    ).toBe(false);
  });
});
