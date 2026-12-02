import { describe, expect, it, vi } from 'vitest';
import { cloudAgentScopeFor, trpcScopeFor, utsCredential } from './account-credential';
import { UTS_TARGETS } from './uts-target';

const tokenFor = vi.fn(async () => 'token');

describe('account credential', () => {
  it('takes its product origin and cache identity from the confirmed grant', () => {
    const credential = utsCredential(UTS_TARGETS.production, {
      grantId: 'grant-1',
      subject: 'subject-1',
    });

    expect(credential.apiBaseUrl).toBe(UTS_TARGETS.production.resource);
    expect(credential.identity).toBe('uts:grant-1');
  });

  it('reads the repository picker with the read scope in both variants', () => {
    for (const path of [
      'cloudAgentNext.listGitHubRepositories',
      'organizations.cloudAgentNext.listGitHubRepositories',
    ]) {
      expect(trpcScopeFor(path)).toBe('kilo-api:cloud-agent.sessions.read');
    }
    expect(cloudAgentScopeFor('cloudAgentNext.prepareSession')).toBe(
      'kilo-api:cloud-agent.sessions.write'
    );
  });

  it('routes preferences to their own scopes', () => {
    expect(trpcScopeFor('modelPreferences.get')).toBe('kilo-api:model-preferences.read');
    expect(trpcScopeFor('modelPreferences.addFavorite')).toBe(
      'kilo-api:model-preferences.write'
    );
  });
});
