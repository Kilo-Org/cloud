import { describe, expect, it } from 'vitest';
import { EnvironmentMemberCredentialError } from '../../sandbox-control/session-credential-members.js';
import { SessionCredentialUpgradeRequiredError } from '../../sandbox-control/session-credentials.js';
import { ScmCapabilityIssueError } from '../../scm-broker/failure.js';
import { grantIssueFailure } from './routes.js';
import { OrganizationMembershipUnavailableError } from './organization-membership.js';
import {
  MixedCredentialClassError,
  ScopeHandleConflictError,
  ScopeMemberLimitError,
} from './scope-handle-adoption.js';

// `startAttempt` and the restart re-bind in the Sandbox DO both fail a route
// through this one mapping, so it fixes what the user and the diagnostics see.
describe('grantIssueFailure', () => {
  it('fails a member that cannot be issued with its own reason and a stage that names it', () => {
    const error = new EnvironmentMemberCredentialError('acme/gadgets', {
      cause: new Error('GitHub capability issuance is unavailable'),
    });

    expect(grantIssueFailure(error, 'credential_grant_failed')).toEqual({
      reason: 'repository_access_failed',
      stage: 'member_credential_failed:acme_gadgets',
    });
    expect(grantIssueFailure(error, 'runtime_proxy_bind_failed').reason).toBe(
      'repository_access_failed'
    );
  });

  it('keeps the credential upgrade reason', () => {
    expect(
      grantIssueFailure(new SessionCredentialUpgradeRequiredError(), 'credential_grant_failed')
    ).toEqual({
      reason: 'credential_upgrade_required',
      stage: 'credential_upgrade_required',
    });
  });

  it('keeps a bounded GitHub installation-token denial as its own non-permanent reason', () => {
    expect(
      grantIssueFailure(
        new ScmCapabilityIssueError('github', 'github_installation_token_rejected'),
        'credential_grant_failed'
      )
    ).toEqual({
      reason: 'github_installation_token_rejected',
      stage: 'credential_grant_failed',
    });
  });

  it('keeps a member installation-token denial bounded with the member stage', () => {
    const error = new EnvironmentMemberCredentialError('acme/gadgets', {
      cause: new ScmCapabilityIssueError('github', 'github_installation_token_rejected'),
    });
    expect(grantIssueFailure(error, 'credential_grant_failed')).toEqual({
      reason: 'github_installation_token_rejected',
      stage: 'member_credential_failed:acme_gadgets',
    });
  });

  it('names an IP allow-list denial with its own reason', () => {
    expect(
      grantIssueFailure(
        new ScmCapabilityIssueError('github', 'github_ip_allow_list'),
        'credential_grant_failed'
      )
    ).toEqual({
      reason: 'github_ip_allow_list',
      stage: 'credential_grant_failed',
    });
  });

  it('names a member IP allow-list denial with its own reason and the member stage', () => {
    const error = new EnvironmentMemberCredentialError('acme/gadgets', {
      cause: new ScmCapabilityIssueError('github', 'github_ip_allow_list'),
    });
    expect(grantIssueFailure(error, 'credential_grant_failed')).toEqual({
      reason: 'github_ip_allow_list',
      stage: 'member_credential_failed:acme_gadgets',
    });
  });

  it('leaves a known member denial on the repository-access reason', () => {
    const error = new EnvironmentMemberCredentialError('acme/gadgets', {
      cause: new ScmCapabilityIssueError('github', 'repository_not_installed'),
    });
    expect(grantIssueFailure(error, 'credential_grant_failed')).toEqual({
      reason: 'repository_access_failed',
      stage: 'member_credential_failed:acme_gadgets',
    });
  });

  it('names a member integration_mismatch with its own reason and the member stage', () => {
    const error = new EnvironmentMemberCredentialError('acme/gadgets', {
      cause: new ScmCapabilityIssueError('github', 'integration_mismatch'),
    });
    expect(grantIssueFailure(error, 'credential_grant_failed')).toEqual({
      reason: 'github_integration_mismatch',
      stage: 'member_credential_failed:acme_gadgets',
    });
  });

  it.each(['no_installation_found', 'repository_not_installed'] as const)(
    'names GitHub %s as a repository-access denial',
    reason => {
      expect(
        grantIssueFailure(new ScmCapabilityIssueError('github', reason), 'credential_grant_failed')
      ).toEqual({
        reason: 'github_repository_access_denied',
        stage: 'credential_grant_failed',
      });
    }
  );

  it('names GitHub integration_mismatch with its own connection-mismatch reason', () => {
    expect(
      grantIssueFailure(
        new ScmCapabilityIssueError('github', 'integration_mismatch'),
        'credential_grant_failed'
      )
    ).toEqual({
      reason: 'github_integration_mismatch',
      stage: 'credential_grant_failed',
    });
  });

  it('keeps another GitHub broker refusal on the generic workspace failure', () => {
    expect(
      grantIssueFailure(
        new ScmCapabilityIssueError('github', 'invalid_grant'),
        'credential_grant_failed'
      )
    ).toEqual({
      reason: 'workspace_setup_failed',
      stage: 'credential_grant_failed',
    });
  });

  it('keeps an ambiguous installation lookup on the generic workspace failure', () => {
    expect(
      grantIssueFailure(
        new ScmCapabilityIssueError(
          'github',
          'no_installation_found',
          'ambiguous_eligible_installations'
        ),
        'credential_grant_failed'
      )
    ).toEqual({
      reason: 'workspace_setup_failed',
      stage: 'credential_grant_failed',
    });
  });

  it.each([
    [new ScopeMemberLimitError(), 'scope_member_limit'],
    [new MixedCredentialClassError(), 'mixed_credential_class'],
    [new ScopeHandleConflictError(), 'scope_handle_conflict'],
  ])('keeps the admission stage of %s', (error, stage) => {
    expect(grantIssueFailure(error, 'credential_grant_failed')).toEqual({
      reason: 'workspace_setup_failed',
      stage,
    });
  });

  it('names an unreadable membership instead of the caller stage', () => {
    // The two callers fall back to different grant stages, so the deny would
    // otherwise read as a grant-mint fault on both paths.
    const error = new OrganizationMembershipUnavailableError();

    expect(grantIssueFailure(error, 'credential_grant_failed')).toEqual({
      reason: 'workspace_setup_failed',
      stage: 'organization_membership_unavailable',
    });
    expect(grantIssueFailure(error, 'runtime_proxy_bind_failed').stage).toBe(
      'organization_membership_unavailable'
    );
  });

  it('gives any other error, a timeout included, the generic reason and the caller stage', () => {
    // A timeout bounds the whole grant, so it cannot name the member that was slow.
    expect(
      grantIssueFailure(new Error('Credential binding timed out'), 'runtime_proxy_bind_failed')
    ).toEqual({
      reason: 'workspace_setup_failed',
      stage: 'runtime_proxy_bind_failed',
    });
  });

  it('does not put the upstream error text in the stage', () => {
    const error = new EnvironmentMemberCredentialError('acme/gadgets', {
      cause: new Error('token ghs_secret rejected'),
    });
    expect(grantIssueFailure(error, 'credential_grant_failed').stage).not.toContain('ghs_secret');
  });
});
