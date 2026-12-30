import { describe, expect, it } from 'vitest';

import {
  assignableOrganizationRoles,
  ATTRIBUTION_ORGANIZATION_ROLES,
  canManageOrganization,
  canManageOrganizationBilling,
  canManageOrganizationOwners,
  canViewOrganizationAuditLogs,
  invitableOrganizationRoles,
  isAttributionOrganizationRole,
  ORGANIZATION_BILLING_ROLES,
  ORGANIZATION_MANAGE_ROLES,
  ORGANIZATION_PARENT_ACCESS_ROLES,
  ORGANIZATION_ROLE_LABELS,
  ORGANIZATION_ROLE_PRIORITY,
  ORGANIZATION_ROLES,
  ORGANIZATION_SESSION_ACCESS_ROLES,
  ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES,
} from './roles';

describe('ORGANIZATION_ROLES', () => {
  it('is exactly owner, admin, member, billing_manager', () => {
    expect(ORGANIZATION_ROLES).toEqual(['owner', 'admin', 'member', 'billing_manager']);
  });
});

describe('ATTRIBUTION_ORGANIZATION_ROLES', () => {
  it('is exactly owner and member', () => {
    expect(ATTRIBUTION_ORGANIZATION_ROLES).toEqual(['owner', 'member']);
  });
});

describe('isAttributionOrganizationRole', () => {
  it('admits owner and member only', () => {
    expect(isAttributionOrganizationRole('owner')).toBe(true);
    expect(isAttributionOrganizationRole('member')).toBe(true);
    expect(isAttributionOrganizationRole('admin')).toBe(false);
    expect(isAttributionOrganizationRole('billing_manager')).toBe(false);
    expect(isAttributionOrganizationRole(undefined)).toBe(false);
  });
});

describe('ORGANIZATION_ROLE_LABELS', () => {
  it('labels every canonical role', () => {
    expect(ORGANIZATION_ROLE_LABELS).toEqual({
      owner: 'Owner',
      admin: 'Admin',
      member: 'Member',
      billing_manager: 'Billing Manager',
    });
  });
});

describe('ORGANIZATION_SESSION_ACCESS_ROLES', () => {
  it('is owner, admin, and member, excluding billing_manager', () => {
    expect(ORGANIZATION_SESSION_ACCESS_ROLES).toEqual(['owner', 'admin', 'member']);
    expect(ORGANIZATION_SESSION_ACCESS_ROLES).not.toContain('billing_manager');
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

  it('is true for Kilo admins regardless of role', () => {
    const roles = ['owner', 'admin', 'billing_manager', 'member', undefined] as const;
    for (const role of roles) {
      expect(canManageOrganizationBilling(role, { isKiloAdmin: true })).toBe(true);
    }
  });

  it('treats explicit isKiloAdmin false the same as omitting options', () => {
    const roles = ['owner', 'admin', 'billing_manager', 'member', undefined] as const;
    for (const role of roles) {
      expect(canManageOrganizationBilling(role, { isKiloAdmin: false })).toBe(
        canManageOrganizationBilling(role)
      );
    }
  });
});

describe('canViewOrganizationAuditLogs', () => {
  it('admits only enterprise owners', () => {
    expect(canViewOrganizationAuditLogs('owner', 'enterprise')).toBe(true);
  });

  it('refuses non-owner roles and non-enterprise or missing plans', () => {
    expect(canViewOrganizationAuditLogs('admin', 'enterprise')).toBe(false);
    expect(canViewOrganizationAuditLogs('billing_manager', 'enterprise')).toBe(false);
    expect(canViewOrganizationAuditLogs('member', 'enterprise')).toBe(false);
    expect(canViewOrganizationAuditLogs(undefined, 'enterprise')).toBe(false);
    expect(canViewOrganizationAuditLogs('owner', 'teams')).toBe(false);
    expect(canViewOrganizationAuditLogs('owner', undefined)).toBe(false);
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

describe('invitableOrganizationRoles', () => {
  it('offers every role to owners and Kilo admins, owner included', () => {
    expect(invitableOrganizationRoles('owner')).toEqual([...ORGANIZATION_ROLES]);
    expect(invitableOrganizationRoles('member', { isKiloAdmin: true })).toEqual([
      ...ORGANIZATION_ROLES,
    ]);
  });

  it('stops admins at every role below owner', () => {
    expect(invitableOrganizationRoles('admin')).toEqual(['admin', 'member', 'billing_manager']);
  });

  it('lets billing managers invite only plain members', () => {
    expect(invitableOrganizationRoles('billing_manager')).toEqual(['member']);
  });

  it('offers nothing to members and undefined', () => {
    expect(invitableOrganizationRoles('member')).toEqual([]);
    expect(invitableOrganizationRoles(undefined)).toEqual([]);
  });

  it('lets Kilo admins override every caller role', () => {
    const roles = ['owner', 'admin', 'billing_manager', 'member', undefined] as const;
    for (const role of roles) {
      expect(invitableOrganizationRoles(role, { isKiloAdmin: true })).toEqual([
        ...ORGANIZATION_ROLES,
      ]);
    }
  });

  it('treats explicit isKiloAdmin false the same as omitting options', () => {
    const roles = ['owner', 'admin', 'billing_manager', 'member', undefined] as const;
    for (const role of roles) {
      expect(invitableOrganizationRoles(role, { isKiloAdmin: false })).toEqual(
        invitableOrganizationRoles(role)
      );
    }
    expect(invitableOrganizationRoles('admin', { isKiloAdmin: false })).toEqual([
      'admin',
      'member',
      'billing_manager',
    ]);
    expect(invitableOrganizationRoles('owner', { isKiloAdmin: false })).toEqual([
      ...ORGANIZATION_ROLES,
    ]);
  });

  it('returns isolated arrays per branch', () => {
    const cases: Array<
      [Parameters<typeof invitableOrganizationRoles>[0], { isKiloAdmin?: boolean }?]
    > = [['owner'], ['admin'], ['billing_manager'], ['member'], [undefined, { isKiloAdmin: true }]];
    for (const [role, options] of cases) {
      const expected = [...invitableOrganizationRoles(role, options)];
      const returned = invitableOrganizationRoles(role, options);
      returned.push('owner');
      expect(invitableOrganizationRoles(role, options)).toEqual(expected);
      expect([...ORGANIZATION_ROLES]).toEqual(['owner', 'admin', 'member', 'billing_manager']);
    }
  });
});

describe('assignableOrganizationRoles', () => {
  it('offers every role to owners and Kilo admins, owner included', () => {
    expect(assignableOrganizationRoles('owner')).toEqual([...ORGANIZATION_ROLES]);
    expect(assignableOrganizationRoles(undefined, { isKiloAdmin: true })).toEqual([
      ...ORGANIZATION_ROLES,
    ]);
  });

  it('stops admins at every role below owner', () => {
    expect(assignableOrganizationRoles('admin')).toEqual(['admin', 'member', 'billing_manager']);
  });

  it('offers nothing to billing managers, members and undefined', () => {
    expect(assignableOrganizationRoles('billing_manager')).toEqual([]);
    expect(assignableOrganizationRoles('member')).toEqual([]);
    expect(assignableOrganizationRoles(undefined)).toEqual([]);
  });

  it('lets Kilo admins override every caller role', () => {
    const roles = ['owner', 'admin', 'billing_manager', 'member', undefined] as const;
    for (const role of roles) {
      expect(assignableOrganizationRoles(role, { isKiloAdmin: true })).toEqual([
        ...ORGANIZATION_ROLES,
      ]);
    }
  });

  it('treats explicit isKiloAdmin false the same as omitting options', () => {
    const roles = ['owner', 'admin', 'billing_manager', 'member', undefined] as const;
    for (const role of roles) {
      expect(assignableOrganizationRoles(role, { isKiloAdmin: false })).toEqual(
        assignableOrganizationRoles(role)
      );
    }
    expect(assignableOrganizationRoles('admin', { isKiloAdmin: false })).toEqual([
      'admin',
      'member',
      'billing_manager',
    ]);
  });

  it('returns isolated arrays per branch', () => {
    const cases: Array<
      [Parameters<typeof assignableOrganizationRoles>[0], { isKiloAdmin?: boolean }?]
    > = [['owner'], ['admin'], ['member'], [undefined, { isKiloAdmin: true }]];
    for (const [role, options] of cases) {
      const expected = [...assignableOrganizationRoles(role, options)];
      const returned = assignableOrganizationRoles(role, options);
      returned.push('owner');
      expect(assignableOrganizationRoles(role, options)).toEqual(expected);
      expect([...ORGANIZATION_ROLES]).toEqual(['owner', 'admin', 'member', 'billing_manager']);
    }
  });
});
