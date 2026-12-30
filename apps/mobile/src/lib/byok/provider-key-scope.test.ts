import { describe, expect, it } from 'vitest';

import {
  canEditKiloCreditsFallback,
  providerKeyAddHref,
  providerKeyNewHref,
  providerKeyPermissions,
  providerKeyScope,
  providerKeyScopeInput,
  providerKeysHref,
} from './provider-key-scope';

describe('providerKeyScope', () => {
  it('reads no organization id as the caller’s own keys', () => {
    expect(providerKeyScope(undefined)).toEqual({ kind: 'personal' });
    expect(providerKeyScopeInput({ kind: 'personal' })).toEqual({});
  });

  it('reads an organization id as that organization’s keys', () => {
    expect(providerKeyScope('org_1')).toEqual({ kind: 'organization', organizationId: 'org_1' });
    expect(providerKeyScopeInput({ kind: 'organization', organizationId: 'org_1' })).toEqual({
      organizationId: 'org_1',
    });
  });

  it('carries the scope into every route it opens', () => {
    expect(providerKeysHref({ kind: 'personal' })).toBe('/(app)/(tabs)/(3_profile)/provider-keys');
    expect(providerKeysHref({ kind: 'organization', organizationId: 'org_1' })).toEqual({
      pathname: '/(app)/(tabs)/(3_profile)/provider-keys',
      params: { org: 'org_1' },
    });
    expect(providerKeyAddHref({ kind: 'organization', organizationId: 'org_1' })).toEqual({
      pathname: '/(app)/(tabs)/(3_profile)/provider-key-add',
      params: { org: 'org_1' },
    });
    expect(
      providerKeyNewHref({ kind: 'organization', organizationId: 'org_1' }, 'azure', 'key_1')
    ).toEqual({
      pathname: '/(app)/(tabs)/(3_profile)/provider-key-new',
      params: { provider: 'azure', id: 'key_1', org: 'org_1' },
    });
    expect(providerKeyNewHref({ kind: 'personal' }, 'azure')).toEqual({
      pathname: '/(app)/(tabs)/(3_profile)/provider-key-new',
      params: { provider: 'azure' },
    });
  });
});

describe('providerKeyPermissions', () => {
  it('lets a personal account change its own keys', () => {
    expect(providerKeyPermissions({ kind: 'personal' }, undefined)).toEqual({
      canEdit: true,
      canReorder: true,
    });
  });

  it('takes a billing role for an organization’s keys and a manager role for reordering', () => {
    for (const role of ['owner', 'admin', 'billing_manager', 'member'] as const) {
      expect(
        providerKeyPermissions({ kind: 'organization', organizationId: 'org_1' }, role)
      ).toEqual({
        canEdit: role !== 'member',
        canReorder: role === 'owner' || role === 'admin',
      });
    }
  });

  it('offers no change to a caller the organization list does not place', () => {
    expect(
      providerKeyPermissions({ kind: 'organization', organizationId: 'org_1' }, undefined)
    ).toEqual({ canEdit: false, canReorder: false });
  });
});

describe('canEditKiloCreditsFallback', () => {
  it('lets organization owners and admins change the fallback setting', () => {
    expect(canEditKiloCreditsFallback('owner')).toBe(true);
    expect(canEditKiloCreditsFallback('admin')).toBe(true);
  });

  it('keeps billing managers and members read-only', () => {
    expect(canEditKiloCreditsFallback('billing_manager')).toBe(false);
    expect(canEditKiloCreditsFallback('member')).toBe(false);
  });

  it('offers no change to an unresolved role', () => {
    expect(canEditKiloCreditsFallback(undefined)).toBe(false);
  });
});
