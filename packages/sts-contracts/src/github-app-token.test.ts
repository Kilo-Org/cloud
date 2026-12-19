import { describe, expect, it } from 'vitest';
import {
  GITHUB_APP_JWT_BACKDATE_SECONDS,
  GITHUB_APP_JWT_LIFETIME_SECONDS,
  GITHUB_APP_TOKEN_EXPIRY_TOLERANCE_SECONDS,
  GITHUB_APP_TOKEN_MAX_TTL_SECONDS,
  STS_GITHUB_APP_RELAY,
  STS_GITHUB_APP_RELAY_INSTALLATIONS,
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
});
