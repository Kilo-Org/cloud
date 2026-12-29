import { describe, expect, it } from 'vitest';

import { i18n } from '@/i18n';
import {
  localSessionSyncAccess,
  readLocalSessionSyncPolicy,
  unreadableLocalSessionSyncGuidance,
} from '@/lib/organization/local-session-sync';

describe('readLocalSessionSyncPolicy', () => {
  it('resolves an absent setting to allow and explicit values to themselves', () => {
    expect(readLocalSessionSyncPolicy(undefined)).toEqual({ kind: 'allow' });
    expect(readLocalSessionSyncPolicy('allow')).toEqual({ kind: 'allow' });
    expect(readLocalSessionSyncPolicy('deny')).toEqual({ kind: 'deny' });
  });

  it('flags every unrecognized stored value as unreadable instead of a clean deny', () => {
    for (const invalid of ['off', '', null, true, 0, [], {}]) {
      expect(readLocalSessionSyncPolicy(invalid)).toEqual({ kind: 'unreadable' });
    }
  });
});

describe('localSessionSyncAccess', () => {
  it('lets owners and admins edit unless the trial has expired', () => {
    expect(localSessionSyncAccess({ canManage: true, isTrialExpiredForEnforcement: false })).toBe(
      'editable'
    );
    expect(localSessionSyncAccess({ canManage: true, isTrialExpiredForEnforcement: true })).toBe(
      'trial-locked'
    );
  });

  it('keeps every other member read-only regardless of the trial state', () => {
    expect(localSessionSyncAccess({ canManage: false, isTrialExpiredForEnforcement: false })).toBe(
      'readonly'
    );
    expect(localSessionSyncAccess({ canManage: false, isTrialExpiredForEnforcement: true })).toBe(
      'readonly'
    );
  });
});

describe('unreadableLocalSessionSyncGuidance', () => {
  it('tells an editable admin to choose a repair policy below', () => {
    expect(unreadableLocalSessionSyncGuidance('editable')).toBe(
      i18n.t('organizationLocalSessionSync.unreadableEditable')
    );
    expect(unreadableLocalSessionSyncGuidance('editable')).toContain('below');
  });

  it('does not point read-only members at hidden repair controls', () => {
    const message = unreadableLocalSessionSyncGuidance('readonly');
    expect(message).toBe(i18n.t('organizationLocalSessionSync.unreadableReadonly'));
    expect(message).toContain('owner or admin');
    expect(message).not.toContain('below');
  });

  it('does not point trial-locked admins at hidden repair controls', () => {
    const message = unreadableLocalSessionSyncGuidance('trial-locked');
    expect(message).toBe(i18n.t('organizationLocalSessionSync.unreadableTrialLocked'));
    expect(message).toContain('active trial or subscription');
    expect(message).not.toContain('below');
  });
});
