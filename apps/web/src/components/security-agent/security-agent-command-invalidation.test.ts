import { describe, expect, it } from '@jest/globals';
import {
  deletedSecurityAgentFindingsScopes,
  getSecurityAgentInvalidationScopesForCommand,
} from './security-agent-command-invalidation';

describe('getSecurityAgentInvalidationScopesForCommand', () => {
  it('refreshes permission and freshness data after sync terminals', () => {
    expect(getSecurityAgentInvalidationScopesForCommand('sync')).toEqual(
      expect.arrayContaining(['lastSyncTime', 'repositories', 'permissionStatus'])
    );
  });

  it('keeps dismissal terminals scoped to finding-derived views', () => {
    const scopes = getSecurityAgentInvalidationScopesForCommand('dismiss_finding');

    expect(scopes).toEqual(expect.arrayContaining(['findings', 'stats', 'dashboardStats']));
    expect(scopes).not.toContain('lastSyncTime');
    expect(scopes).not.toContain('repositories');
    expect(scopes).not.toContain('permissionStatus');
  });

  it('keeps analysis terminals scoped to finding analysis and eligibility views', () => {
    const scopes = getSecurityAgentInvalidationScopesForCommand('start_analysis');

    expect(scopes).toEqual(expect.arrayContaining(['findings', 'analysis', 'autoDismissEligible']));
    expect(scopes).not.toContain('repositories');
    expect(scopes).not.toContain('permissionStatus');
  });

  it('refreshes remediation terminals without repository freshness data', () => {
    const scopes = getSecurityAgentInvalidationScopesForCommand('apply_auto_remediation');

    expect(scopes).toEqual(
      expect.arrayContaining(['findings', 'findingDetails', 'analysis', 'stats', 'dashboardStats'])
    );
    expect(scopes).not.toContain('repositories');
    expect(scopes).not.toContain('permissionStatus');
  });

  it('refreshes cached finding details after bulk delete', () => {
    expect(deletedSecurityAgentFindingsScopes).toEqual(
      expect.arrayContaining(['findings', 'findingDetails', 'orphanedRepositories'])
    );
  });

  it.each(['sync', 'dismiss_finding', 'start_analysis', 'apply_auto_remediation'] as const)(
    'invalidates cached audit reports after %s terminals',
    commandType => {
      expect(getSecurityAgentInvalidationScopesForCommand(commandType)).toContain('auditReport');
    }
  );
});
