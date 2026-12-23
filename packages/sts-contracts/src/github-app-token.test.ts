import { describe, expect, it } from 'vitest';
import {
  GITHUB_APP_JWT_BACKDATE_SECONDS,
  GITHUB_APP_JWT_LIFETIME_SECONDS,
  GITHUB_APP_ORGANIZATION_PERMISSION_NAMES,
  GITHUB_APP_PERMISSION_NAMES,
  GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS,
  GITHUB_APP_TOKEN_MAX_TTL_SECONDS,
  SECURITY_REVIEW_GITHUB_PERMISSION,
  SECURITY_REVIEW_GITHUB_PERMISSION_DISMISS_LEVEL,
  SECURITY_REVIEW_GITHUB_PERMISSION_LEVELS,
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_INSTALLATIONS,
  hasSecurityReviewPermission,
  isOrganizationOnlyGithubAppPermissions,
  stsGithubAppRelayInstallationByClientId,
} from './github-app-token';

describe('GitHub App token timing contracts', () => {
  it('keeps the relay assertion lifetime derived from the JWT backdate and lifetime', () => {
    expect(GITHUB_APP_JWT_BACKDATE_SECONDS).toBe(60);
    expect(GITHUB_APP_JWT_LIFETIME_SECONDS).toBe(540);
    expect(STS_GITHUB_APP_RELAY.assertionLifetimeSeconds).toBe(600);
    expect(STS_GITHUB_APP_RELAY.assertionLifetimeSeconds).toBe(
      GITHUB_APP_JWT_BACKDATE_SECONDS + GITHUB_APP_JWT_LIFETIME_SECONDS
    );
  });

  it('pins the installation-token expiry tolerance alongside the one-hour cap', () => {
    expect(GITHUB_APP_TOKEN_MAX_TTL_SECONDS).toBe(3600);
    expect(GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS).toBe(120);
  });
});

describe('Security Reviews GitHub App permission contract', () => {
  it('pins vulnerability_alerts as the canonical permission with read/write acceptance', () => {
    expect(SECURITY_REVIEW_GITHUB_PERMISSION).toBe('vulnerability_alerts');
    expect(SECURITY_REVIEW_GITHUB_PERMISSION_LEVELS).toEqual(['read', 'write']);
    expect(SECURITY_REVIEW_GITHUB_PERMISSION_DISMISS_LEVEL).toBe('write');
  });

  it('accepts exactly read or write for hasSecurityReviewPermission', () => {
    expect(hasSecurityReviewPermission({ vulnerability_alerts: 'read' })).toBe(true);
    expect(hasSecurityReviewPermission({ vulnerability_alerts: 'write' })).toBe(true);
    expect(hasSecurityReviewPermission({ vulnerability_alerts: 'admin' })).toBe(false);
    expect(hasSecurityReviewPermission({ vulnerability_alerts: null })).toBe(false);
    expect(hasSecurityReviewPermission({ contents: 'write' })).toBe(false);
    expect(hasSecurityReviewPermission({})).toBe(false);
    expect(hasSecurityReviewPermission(null)).toBe(false);
    expect(hasSecurityReviewPermission(undefined)).toBe(false);
  });
});

describe('organization-only GitHub App permission classification', () => {
  it('keeps organization-only permissions a strict subset of allowed permission names without metadata', () => {
    const all = new Set<string>(GITHUB_APP_PERMISSION_NAMES);
    for (const name of GITHUB_APP_ORGANIZATION_PERMISSION_NAMES) {
      expect(all.has(name)).toBe(true);
    }
    expect(GITHUB_APP_ORGANIZATION_PERMISSION_NAMES).not.toContain('metadata');
    expect(GITHUB_APP_ORGANIZATION_PERMISSION_NAMES).not.toContain('contents');
    expect(GITHUB_APP_ORGANIZATION_PERMISSION_NAMES).not.toContain('pull_requests');
  });

  it('returns true only when every requested permission is organization-only', () => {
    expect(isOrganizationOnlyGithubAppPermissions({ members: 'read' })).toBe(true);
    expect(
      isOrganizationOnlyGithubAppPermissions({ members: 'read', organization_plan: 'read' })
    ).toBe(true);
    expect(
      isOrganizationOnlyGithubAppPermissions({ organization_self_hosted_runners: 'write' })
    ).toBe(true);
    expect(
      isOrganizationOnlyGithubAppPermissions({
        actions: 'write',
        organization_self_hosted_runners: 'write',
      })
    ).toBe(false);
    expect(isOrganizationOnlyGithubAppPermissions({})).toBe(false);
    expect(isOrganizationOnlyGithubAppPermissions({ metadata: 'read' })).toBe(false);
    expect(isOrganizationOnlyGithubAppPermissions({ members: 'read', metadata: 'read' })).toBe(
      false
    );
    expect(isOrganizationOnlyGithubAppPermissions({ members: 'read', pull_requests: 'read' })).toBe(
      false
    );
  });
});

describe('STS GitHub App relay installations', () => {
  it('pins kwf-publisher to the live kilo-kwf-publisher App identity', () => {
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kwf-publisher']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-publisher',
      clientId: 'Iv23lijtA0k2aHGkvemj',
      installationId: 193195957,
    });
    expect(stsGithubAppRelayInstallationByClientId('Iv23lijtA0k2aHGkvemj')).toEqual({
      name: 'kwf-publisher',
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-publisher',
      clientId: 'Iv23lijtA0k2aHGkvemj',
      installationId: 193195957,
    });
  });

  it('keeps every installation client id and installation id distinct', () => {
    const installations = Object.values(STS_GITHUB_APP_RELAY_INSTALLATIONS);
    expect(new Set(installations.map(({ clientId }) => clientId)).size).toBe(installations.length);
    expect(new Set(installations.map(({ installationId }) => installationId)).size).toBe(
      installations.length
    );
    expect(Object.keys(STS_GITHUB_APP_RELAY_INSTALLATIONS).sort()).toEqual([
      'kilo-env-sync',
      'kilo-kwf-gh-runner',
      'kilo-maintainer',
      'kilo-release-committer',
      'kwf-publisher',
      'kwf-readonly',
    ]);
  });

  it('pins kilo-release-committer to the live kilo-release-committer App identity', () => {
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-release-committer']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-release-committer',
      clientId: 'Iv23liEsn5Oiy5Tcg4uJ',
      installationId: 193273155,
    });
    expect(stsGithubAppRelayInstallationByClientId('Iv23liEsn5Oiy5Tcg4uJ')).toEqual({
      name: 'kilo-release-committer',
      owner: 'Kilo-Org',
      appSlug: 'kilo-release-committer',
      clientId: 'Iv23liEsn5Oiy5Tcg4uJ',
      installationId: 193273155,
    });
  });

  it('pins kilo-env-sync to the live kilo-env-sync App identity', () => {
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-env-sync']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-env-sync',
      clientId: 'Iv23liK0dGlXXpZVIpAB',
      installationId: 193648583,
    });
    expect(stsGithubAppRelayInstallationByClientId('Iv23liK0dGlXXpZVIpAB')).toEqual({
      name: 'kilo-env-sync',
      owner: 'Kilo-Org',
      appSlug: 'kilo-env-sync',
      clientId: 'Iv23liK0dGlXXpZVIpAB',
      installationId: 193648583,
    });
  });

  it('pins kilo-kwf-gh-runner to the live kilo-kwf-gh-runner App identity', () => {
    expect(STS_GITHUB_APP_RELAY_INSTALLATIONS['kilo-kwf-gh-runner']).toEqual({
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-gh-runner',
      clientId: 'Iv23li0082Ov52Kq90Dt',
      installationId: 196514838,
    });
    expect(stsGithubAppRelayInstallationByClientId('Iv23li0082Ov52Kq90Dt')).toEqual({
      name: 'kilo-kwf-gh-runner',
      owner: 'Kilo-Org',
      appSlug: 'kilo-kwf-gh-runner',
      clientId: 'Iv23li0082Ov52Kq90Dt',
      installationId: 196514838,
    });
  });
});
