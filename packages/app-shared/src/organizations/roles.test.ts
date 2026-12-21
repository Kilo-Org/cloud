import { describe, expect, it } from 'vitest';

import {
  assignableOrganizationRoles,
  canActOnOrganizationMember,
  canManageOrganization,
  canManageOrganizationBilling,
  canManageOrganizationOwners,
  invitableOrganizationRoles,
  isOrganizationOwnerRole,
  ORGANIZATION_AI_ATTRIBUTION_ROLES,
  ORGANIZATION_BILLING_ROLES,
  ORGANIZATION_DELEGATION_ROLES,
  ORGANIZATION_MANAGE_ROLES,
  ORGANIZATION_OWNER_ROLES,
  ORGANIZATION_PARENT_ACCESS_ROLES,
  ORGANIZATION_ROLE_PRIORITY,
  ORGANIZATION_ROLES,
  ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES,
  organizationRolesRequiredToInvite,
  organizationRolesRequiredToManageTarget,
} from './roles';

describe('ORGANIZATION_ROLES', () => {
  it('is exactly owner, admin, member, billing_manager', () => {
    expect(ORGANIZATION_ROLES).toEqual(['owner', 'admin', 'member', 'billing_manager']);
  });
});

describe('ORGANIZATION_ROLE_PRIORITY', () => {
  it('ranks owner, admin, billing_manager, member in that order', () => {
    expect(ORGANIZATION_ROLE_PRIORITY).toEqual(['owner', 'admin', 'billing_manager', 'member']);
  });

  it('ranks every canonical role exactly once', () => {
    expect([...ORGANIZATION_ROLE_PRIORITY].sort()).toEqual([...ORGANIZATION_ROLES].sort());
    expect(ORGANIZATION_ROLE_PRIORITY).toHaveLength(ORGANIZATION_ROLES.length);
  });
});

describe('ORGANIZATION_MANAGE_ROLES', () => {
  it('is owner and admin', () => {
    expect(ORGANIZATION_MANAGE_ROLES).toEqual(['owner', 'admin']);
  });
});

describe('ORGANIZATION_PARENT_ACCESS_ROLES', () => {
  it('grants parent inheritance to owner, admin and billing_manager only', () => {
    expect(ORGANIZATION_PARENT_ACCESS_ROLES).toEqual(['owner', 'admin', 'billing_manager']);
  });
});

describe('ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES', () => {
  it('is owner and billing_manager, narrower than the billing roles', () => {
    expect(ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES).toEqual(['owner', 'billing_manager']);
    expect(ORGANIZATION_BILLING_ROLES).toContain('admin');
    expect(ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES).not.toContain('admin');
  });
});

describe('canManageOrganizationBilling', () => {
  it('is true for owner, admin and billing_manager', () => {
    expect(canManageOrganizationBilling('owner')).toBe(true);
    expect(canManageOrganizationBilling('admin')).toBe(true);
    expect(canManageOrganizationBilling('billing_manager')).toBe(true);
  });

  it('is false for member and undefined', () => {
    expect(canManageOrganizationBilling('member')).toBe(false);
    expect(canManageOrganizationBilling(undefined)).toBe(false);
  });
});

describe('canManageOrganizationOwners', () => {
  it('is true only for owner', () => {
    expect(canManageOrganizationOwners('owner')).toBe(true);
  });

  it('excludes admin so admins cannot appoint or remove owners', () => {
    expect(canManageOrganizationOwners('admin')).toBe(false);
    expect(canManageOrganizationOwners('billing_manager')).toBe(false);
    expect(canManageOrganizationOwners('member')).toBe(false);
    expect(canManageOrganizationOwners(undefined)).toBe(false);
  });
});

describe('canManageOrganization', () => {
  it('includes owner and admin', () => {
    expect(canManageOrganization('owner')).toBe(true);
    expect(canManageOrganization('admin')).toBe(true);
  });

  it('is false for billing_manager, member and undefined', () => {
    expect(canManageOrganization('billing_manager')).toBe(false);
    expect(canManageOrganization('member')).toBe(false);
    expect(canManageOrganization(undefined)).toBe(false);
  });
});

describe('narrow role subsets', () => {
  it('keeps attribution roles to owner and member', () => {
    expect(ORGANIZATION_AI_ATTRIBUTION_ROLES).toEqual(['owner', 'member']);
  });

  it('keeps delegation roles to owner, admin and member', () => {
    expect(ORGANIZATION_DELEGATION_ROLES).toEqual(['owner', 'admin', 'member']);
    expect(ORGANIZATION_DELEGATION_ROLES).not.toContain('billing_manager');
  });

  it('keeps the owner subset to owner alone', () => {
    expect(ORGANIZATION_OWNER_ROLES).toEqual(['owner']);
  });

  it('recognizes owner role values only', () => {
    expect(isOrganizationOwnerRole('owner')).toBe(true);
    expect(isOrganizationOwnerRole('admin')).toBe(false);
    expect(isOrganizationOwnerRole(null)).toBe(false);
    expect(isOrganizationOwnerRole(undefined)).toBe(false);
  });
});

describe('invitableOrganizationRoles', () => {
  it('offers every canonical role to an owner and to Kilo staff', () => {
    expect(invitableOrganizationRoles('owner')).toEqual([...ORGANIZATION_ROLES]);
    expect(invitableOrganizationRoles('member', true)).toEqual([...ORGANIZATION_ROLES]);
  });

  it('stops an admin below owner', () => {
    expect(invitableOrganizationRoles('admin')).toEqual(['admin', 'member', 'billing_manager']);
  });

  it('leaves a billing manager the plain member role', () => {
    expect(invitableOrganizationRoles('billing_manager')).toEqual(['member']);
  });

  it('offers nothing to a non-inviting role', () => {
    expect(invitableOrganizationRoles('member')).toEqual([]);
    expect(invitableOrganizationRoles(undefined)).toEqual([]);
  });
});

describe('assignableOrganizationRoles', () => {
  it('offers every canonical role to an owner and to Kilo staff', () => {
    expect(assignableOrganizationRoles('owner')).toEqual([...ORGANIZATION_ROLES]);
    expect(assignableOrganizationRoles('billing_manager', true)).toEqual([...ORGANIZATION_ROLES]);
  });

  it('stops an admin below owner', () => {
    expect(assignableOrganizationRoles('admin')).toEqual(['admin', 'member', 'billing_manager']);
  });

  it('offers nothing to billing managers, members and undefined', () => {
    expect(assignableOrganizationRoles('billing_manager')).toEqual([]);
    expect(assignableOrganizationRoles('member')).toEqual([]);
    expect(assignableOrganizationRoles(undefined)).toEqual([]);
  });
});

describe('canActOnOrganizationMember', () => {
  it('reserves owner targets for owners unless Kilo staff override', () => {
    expect(canActOnOrganizationMember('owner', 'owner')).toBe(true);
    expect(canActOnOrganizationMember('admin', 'owner')).toBe(false);
    expect(canActOnOrganizationMember('billing_manager', 'owner')).toBe(false);
    expect(canActOnOrganizationMember('member', 'owner')).toBe(false);
    expect(canActOnOrganizationMember('admin', 'owner', true)).toBe(true);
  });

  it('allows acting on non-owner targets', () => {
    expect(canActOnOrganizationMember('admin', 'admin')).toBe(true);
    expect(canActOnOrganizationMember('owner', 'member')).toBe(true);
  });
});

describe('required-role derivation', () => {
  it('requires owner for any owner target and management roles otherwise', () => {
    expect(organizationRolesRequiredToManageTarget('owner')).toEqual(['owner']);
    expect(organizationRolesRequiredToManageTarget('member', 'owner')).toEqual(['owner']);
    expect(organizationRolesRequiredToManageTarget('admin')).toEqual(['owner', 'admin']);
  });

  it('derives invite requirements from the invited role', () => {
    expect(organizationRolesRequiredToInvite('owner')).toEqual(['owner']);
    expect(organizationRolesRequiredToInvite('member')).toEqual([
      'owner',
      'admin',
      'billing_manager',
    ]);
    expect(organizationRolesRequiredToInvite('admin')).toEqual(['owner', 'admin']);
    expect(organizationRolesRequiredToInvite('billing_manager')).toEqual(['owner', 'admin']);
  });
});
