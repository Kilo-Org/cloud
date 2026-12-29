import { describe, expect, it, vi } from 'vitest';

import {
  canViewOrgAuditLog,
  type OrgInAppSettingsGate,
  type OrgSettingsGate,
  visibleInAppSettingsRows,
  visibleOrgSettingsRows,
} from '@/components/organization/organization-settings-rows';
import { i18n } from '@/i18n';

// The row table carries icon components; the pure node project cannot load the
// native icon package, and the icons are not what this suite asserts.
vi.mock('@/components/ui/icons', () => ({
  Cloud: 'Cloud',
  Cpu: 'Cpu',
  Globe: 'Globe',
  KeyRound: 'KeyRound',
  LineChart: 'LineChart',
  Lock: 'Lock',
  ScrollText: 'ScrollText',
  Server: 'Server',
  Shield: 'Shield',
  SlidersHorizontal: 'SlidersHorizontal',
  UsersRound: 'UsersRound',
}));

// The request-logs row mirrors its glyph with the screen that owns it, so the
// row table reads the direction-aware wrapper rather than the raw icon.
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalLogs: 'DirectionalLogs',
}));

// Every row is an absolute web URL, so the suite needs the base the app bakes
// in. The shared setup mocks this module with no value at all.
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'https://app.kilo.ai' }));

function gate(overrides: Partial<OrgSettingsGate> = {}): OrgSettingsGate {
  return {
    plan: 'enterprise',
    ...overrides,
  };
}

function areas(overrides: Partial<OrgSettingsGate> = {}) {
  return visibleOrgSettingsRows(gate(overrides), 'org_1').map(row => row.area);
}

function inAppAreas(overrides: Partial<OrgInAppSettingsGate> = {}) {
  return visibleInAppSettingsRows(
    {
      role: 'owner',
      plan: 'enterprise',
      guardrailsEnabled: true,
      ...overrides,
    },
    'org_1'
  ).map(row => row.area);
}

describe('visibleOrgSettingsRows', () => {
  it('lists the shell card an enterprise organization shows', () => {
    expect(areas()).toEqual(['ssoAndDomain']);
  });

  it('shows the teams data collection card where enterprise shows providers and models', () => {
    // Data collection is the teams dashboard card the shell hosts, so it
    // replaces the enterprise card rather than joining it.
    expect(areas({ plan: 'teams' })).toEqual(['dataCollection']);
  });

  it('hands every remaining row off to the shell page that owns it', () => {
    // Providers and models, guardrails, request logs and the sub-organization
    // areas are in-app destinations or absent, so no web page row is left: the
    // two dashboard cards the app shell owns are the whole group.
    for (const plan of ['enterprise', 'teams'] as const) {
      for (const row of visibleOrgSettingsRows(gate({ plan }), 'org_1')) {
        expect(row.target.kind).toBe('app-shell');
      }
    }
    expect(visibleOrgSettingsRows(gate(), 'org_1')[0]?.target).toEqual({
      kind: 'app-shell',
      target: { page: 'organization-sso', organizationId: 'org_1' },
    });
    expect(visibleOrgSettingsRows(gate({ plan: 'teams' }), 'org_1')[0]?.target).toEqual({
      kind: 'app-shell',
      target: { page: 'organization-data-collection', organizationId: 'org_1' },
    });
  });
});

describe('visibleInAppSettingsRows', () => {
  it('returns auditLogs only to enterprise owners and hides it from admin and billing_manager', () => {
    expect(inAppAreas({ role: 'owner' })).toEqual([
      'customModes',
      'groups',
      'usageDetails',
      'auditLogs',
      'requestLogs',
      'providersAndModels',
      'guardrails',
      'byok',
      'browserControl',
      'localSessionSync',
    ]);
    expect(inAppAreas({ role: 'admin' })).toEqual([
      'customModes',
      'groups',
      'usageDetails',
      'requestLogs',
      'providersAndModels',
      'guardrails',
      'byok',
      'browserControl',
      'localSessionSync',
    ]);
    // A billing manager reaches Model Access, but audit logs stay owner-only
    // and guardrails stays with the roles that manage the organization.
    expect(inAppAreas({ role: 'billing_manager' })).toEqual([
      'customModes',
      'groups',
      'usageDetails',
      'requestLogs',
      'providersAndModels',
      'byok',
      'browserControl',
      'localSessionSync',
    ]);
  });

  it('hides guardrails until the organization enables Kilo Encrypt', () => {
    expect(inAppAreas({ guardrailsEnabled: false })).not.toContain('guardrails');
    expect(inAppAreas({ guardrailsEnabled: undefined })).not.toContain('guardrails');
  });

  it('keeps custom modes, groups and usage for a member of an enterprise organization', () => {
    expect(inAppAreas({ role: 'member' })).toEqual([
      'customModes',
      'groups',
      'usageDetails',
      'browserControl',
      'localSessionSync',
    ]);
    expect(inAppAreas({ role: undefined })).toEqual([
      'customModes',
      'groups',
      'usageDetails',
      'browserControl',
      'localSessionSync',
    ]);
  });

  it('opens Auto routing to every member of a non-enterprise organization', () => {
    expect(inAppAreas({ plan: 'teams', role: 'member' })).toEqual([
      'customModes',
      'usageDetails',
      'providersAndModels',
      'browserControl',
      'localSessionSync',
    ]);
    expect(inAppAreas({ plan: 'teams', role: undefined })).toEqual([
      'customModes',
      'usageDetails',
      'providersAndModels',
      'browserControl',
      'localSessionSync',
    ]);
  });

  it('keeps the keys for a billing role on the teams plan, where the audit log is refused', () => {
    expect(inAppAreas({ plan: 'teams', guardrailsEnabled: false })).toEqual([
      'customModes',
      'usageDetails',
      'requestLogs',
      'providersAndModels',
      'byok',
      'browserControl',
      'localSessionSync',
    ]);
  });

  it('opens the native screen that owns each setting', () => {
    const rows = visibleInAppSettingsRows(
      {
        role: 'owner',
        plan: 'enterprise',
        guardrailsEnabled: true,
      },
      'org_1'
    );
    const byArea = new Map(rows.map(row => [row.area, row]));
    expect(byArea.get('customModes')?.href).toBe('/(app)/(tabs)/(3_profile)/organization/modes');
    expect(byArea.get('groups')?.href).toBe('/(app)/(tabs)/(3_profile)/organization/groups');
    expect(byArea.get('usageDetails')?.href).toBe('/(app)/(tabs)/(3_profile)/organization/usage');
    expect(byArea.get('auditLogs')?.href).toBe('/(app)/(tabs)/(3_profile)/organization/audit-log');
    expect(byArea.get('requestLogs')?.href).toBe(
      '/(app)/(tabs)/(3_profile)/organization/request-logs'
    );
    // The row and the screen's empty state draw one glyph, and it mirrors in
    // right-to-left, so neither reads as a different list from the other.
    expect(byArea.get('requestLogs')?.icon).toBe('DirectionalLogs');
    expect(byArea.get('auditLogs')?.icon).toBe('ScrollText');
    expect(byArea.get('providersAndModels')?.href).toBe(
      '/(app)/(tabs)/(3_profile)/organization/providers-and-models'
    );
    expect(byArea.get('guardrails')?.href).toBe(
      '/(app)/(tabs)/(3_profile)/organization/guardrails'
    );
    expect(byArea.get('byok')?.href).toEqual({
      pathname: '/(app)/(tabs)/(3_profile)/provider-keys',
      params: { org: 'org_1' },
    });
    expect(byArea.get('browserControl')?.href).toBe(
      '/(app)/(tabs)/(3_profile)/organization/browser-control'
    );
    expect(byArea.get('browserControl')?.icon).toBe('Globe');
    expect(byArea.get('localSessionSync')?.href).toBe(
      '/(app)/(tabs)/(3_profile)/organization/local-session-sync'
    );
    expect(byArea.get('localSessionSync')?.icon).toBe('Cloud');
  });

  it('names the providers and models row for the plan page it opens', () => {
    const enterprise = visibleInAppSettingsRows(
      { role: 'owner', plan: 'enterprise', guardrailsEnabled: true },
      'org_1'
    ).find(entry => entry.area === 'providersAndModels');
    expect(enterprise?.title).toBe(i18n.t('organization.settingsOnWeb.providersAndModels'));

    const teams = visibleInAppSettingsRows(
      { role: 'member', plan: 'teams', guardrailsEnabled: true },
      'org_1'
    ).find(entry => entry.area === 'providersAndModels');
    expect(teams?.title).toBe(i18n.t('organizationModelAccess.autoRouting'));
    expect(teams?.href).toBe('/(app)/(tabs)/(3_profile)/organization/providers-and-models');
  });

  it('names the guardrails row with the destination screen title', () => {
    // The row opens the app's own guardrails screen, so it reads that screen's
    // title: one feature has one name instead of a second copy to keep in step.
    const row = visibleInAppSettingsRows(
      { role: 'owner', plan: 'enterprise', guardrailsEnabled: true },
      'org_1'
    ).find(entry => entry.area === 'guardrails');
    expect(row?.title).toBe(i18n.t('organizationGuardrails.title'));
  });

  it('names the organization policy rows with their screen titles', () => {
    const rows = visibleInAppSettingsRows(
      { role: 'owner', plan: 'enterprise', guardrailsEnabled: true },
      'org_1'
    );
    expect(rows.find(entry => entry.area === 'browserControl')?.title).toBe(
      i18n.t('organization.browserControl.title')
    );
    expect(rows.find(entry => entry.area === 'localSessionSync')?.title).toBe(
      i18n.t('organization.localSessionSync.title')
    );
  });

  it('names the usage row for the organization a billing role reads', () => {
    for (const role of ['owner', 'admin', 'billing_manager'] as const) {
      const row = visibleInAppSettingsRows(
        { role, plan: 'enterprise', guardrailsEnabled: true },
        'org_1'
      ).find(entry => entry.area === 'usageDetails');
      expect(row?.title).toBe(i18n.t('organization.settingsOnWeb.usageDetails'));
      expect(row).not.toHaveProperty('subtitle');
      expect(row?.href).toBe('/(app)/(tabs)/(3_profile)/organization/usage');
    }
  });

  it('names the usage row for the self scope when the screen answers self-scoped', () => {
    for (const role of ['member', undefined] as const) {
      const row = visibleInAppSettingsRows(
        { role, plan: 'enterprise', guardrailsEnabled: true },
        'org_1'
      ).find(entry => entry.area === 'usageDetails');
      expect(row?.title).toBe(i18n.t('usage.orgSelfEntryTitle'));
      expect(row).not.toHaveProperty('subtitle');
      expect(row?.href).toBe('/(app)/(tabs)/(3_profile)/organization/usage');
    }
  });
});

describe('canViewOrgAuditLog', () => {
  it('admits only owners on the enterprise plan', () => {
    expect(canViewOrgAuditLog('owner', 'enterprise')).toBe(true);
  });

  it('refuses non-owner roles on enterprise and every role on teams', () => {
    expect(canViewOrgAuditLog('admin', 'enterprise')).toBe(false);
    expect(canViewOrgAuditLog('billing_manager', 'enterprise')).toBe(false);
    expect(canViewOrgAuditLog('member', 'enterprise')).toBe(false);
    expect(canViewOrgAuditLog(undefined, 'enterprise')).toBe(false);
    expect(canViewOrgAuditLog('owner', 'teams')).toBe(false);
  });
});
