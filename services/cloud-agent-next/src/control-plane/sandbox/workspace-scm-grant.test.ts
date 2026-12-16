import { describe, expect, it } from 'vitest';
import { ScmCapabilityIssueError } from '../../scm-broker/failure.js';
import { workspaceScmIssueFailure } from './workspace-scm-grant.js';

describe('workspace SCM issuance failures', () => {
  it.each([
    [
      'a GitHub repository the installation does not cover',
      new ScmCapabilityIssueError('github', 'repository_not_installed'),
      { code: 'repository_access_denied', retryable: false, reason: 'repository_not_installed' },
    ],
    [
      'no GitHub installation for the repository',
      new ScmCapabilityIssueError('github', 'no_installation_found'),
      { code: 'repository_access_denied', retryable: false, reason: 'no_installation_found' },
    ],
    [
      'two eligible GitHub installations, which the account can already use',
      new ScmCapabilityIssueError(
        'github',
        'no_installation_found',
        'ambiguous_eligible_installations'
      ),
      {
        code: 'repository_credential_unavailable',
        retryable: true,
        reason: 'ambiguous_github_installation',
      },
    ],
    [
      'a GitLab project without an integration',
      new ScmCapabilityIssueError('gitlab', 'no_integration_found'),
      { code: 'repository_access_denied', retryable: false, reason: 'scm_capability_denied' },
    ],
    [
      'a broker outage',
      new ScmCapabilityIssueError('github', 'service_unavailable'),
      {
        code: 'repository_credential_unavailable',
        retryable: true,
        reason: 'scm_capability_unavailable',
      },
    ],
  ])('maps %s', (_case, error, failure) => {
    expect(workspaceScmIssueFailure(error)).toEqual(failure);
  });
});
