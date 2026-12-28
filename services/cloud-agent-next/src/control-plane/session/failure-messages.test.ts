import { describe, expect, it } from 'vitest';
import {
  immediateFailureText,
  isControlPlaneFailureReason,
  messageFailureText,
  specificWorkspaceSubtypeMessage,
  storedDiagnosticText,
} from './failure-messages.js';

describe('immediateFailureText', () => {
  it('shows the stack update copy before a message settles', () => {
    expect(immediateFailureText('byoc_aws_stack_outdated')).toBe(
      'The AWS stack needs an update before this sandbox can start. Update the existing CloudFormation stack, then try again.'
    );
  });

  it('shows the bounded credential denial copy before a message settles', () => {
    expect(immediateFailureText('github_installation_token_rejected')).toBe(
      'GitHub did not issue a repository credential. Try again shortly.'
    );
  });

  it('shows the IP allow-list copy before a message settles', () => {
    expect(immediateFailureText('github_ip_allow_list')).toBe(
      'The GitHub organization IP allow list blocks Kilo from getting a repository credential. Ask a GitHub organization administrator to review the allow list, then try again.'
    );
  });

  it('shows the disk release retry copy before a message settles', () => {
    expect(immediateFailureText('disk_recovery_pending')).toBe(
      'The workspace disk is being released. Send a new message in a few minutes.'
    );
  });

  it('names the EC2 account quota and the account owner action before a message settles', () => {
    expect(immediateFailureText('byoc_aws_quota_exceeded')).toBe(
      'The AWS account reached an EC2 quota limit (volumes, vCPU, instances, IP addresses or Spot capacity). Free unused resources or request a quota increase in the AWS account, then try again.'
    );
  });

  it('shows the repository-access copy before a message settles', () => {
    expect(immediateFailureText('github_repository_access_denied')).toBe(
      'The Kilo GitHub App cannot access this repository. Check the GitHub connection in Kilo, and check that the app can access this repository on GitHub. Then try again.'
    );
  });

  it('shows the connection-mismatch copy before a message settles', () => {
    expect(immediateFailureText('github_integration_mismatch')).toBe(
      'This session can no longer use its original GitHub connection. Check that the Kilo GitHub App can access this repository on GitHub, or start a new session if you reconnected GitHub.'
    );
  });

  it('keeps other reasons and free text unchanged until settlement', () => {
    expect(immediateFailureText('sandbox_create_failed')).toBe('sandbox_create_failed');
    expect(immediateFailureText('A specific failure')).toBe('A specific failure');
  });
});

describe('messageFailureText', () => {
  it('preserves retry advice for an interrupted restore and rebuild advice for a bad archive', () => {
    expect(messageFailureText('environment_restore_unavailable')).toContain(
      'Send a new message to retry'
    );
    expect(messageFailureText('environment_restore_unavailable')).not.toContain('Rebuild');
    expect(messageFailureText('environment_restore_failed')).toContain('Rebuild');
  });
  it('shows the specific recovery message for unconfirmed completion', () => {
    expect(isControlPlaneFailureReason('completion_unconfirmed')).toBe(true);
    expect(messageFailureText('completion_unconfirmed')).toBe(
      'The assistant finished its reply, but session completion could not be confirmed. Send a new message to continue.'
    );
  });

  it('keeps the missing-outcome message distinct', () => {
    expect(messageFailureText('no_outcome')).toBe('The turn did not complete');
  });

  it('explains that background work timed out after the reply', () => {
    expect(isControlPlaneFailureReason('completion_quiet_drain')).toBe(true);
    expect(messageFailureText('completion_quiet_drain')).toBe(
      'The assistant finished its reply, but background work did not finish in time. Send a new message to continue.'
    );
  });

  it('passes through wrapper or Kilo user messages', () => {
    expect(messageFailureText('A specific failure')).toBe('A specific failure');
  });

  it('shows the specific cause only for the reviewed opt-in subtypes', () => {
    expect(specificWorkspaceSubtypeMessage('commit_read_timeout')).toBe(
      'Reading the repository commit timed out'
    );
    expect(specificWorkspaceSubtypeMessage('git_ip_allow_list_blocked')).toContain('IP allow list');
    expect(specificWorkspaceSubtypeMessage('git_remote_server_error')).toBe(
      'Repository server error'
    );
    expect(specificWorkspaceSubtypeMessage('workspace_setup_unknown')).toBeUndefined();
    expect(specificWorkspaceSubtypeMessage('git_clone_timeout')).toBeUndefined();
    expect(specificWorkspaceSubtypeMessage(undefined)).toBeUndefined();
  });

  it('keeps the legacy reason copy for every pre-existing subtype', () => {
    expect(messageFailureText('workspace_setup_failed')).toBe('Workspace setup failed');
    expect(messageFailureText('preparation_timeout')).toBe('Environment preparation timed out');
  });

  it('names the bounded GitHub credential denial and keeps retry advice', () => {
    expect(messageFailureText('github_installation_token_rejected')).toBe(
      'GitHub did not issue a repository credential. Try again shortly.'
    );
  });

  it('names the IP allow-list denial without listing addresses', () => {
    expect(messageFailureText('github_ip_allow_list')).toBe(
      'The GitHub organization IP allow list blocks Kilo from getting a repository credential. Ask a GitHub organization administrator to review the allow list, then try again.'
    );
  });

  it('names the repository-access denial and the account action', () => {
    expect(messageFailureText('github_repository_access_denied')).toBe(
      'The Kilo GitHub App cannot access this repository. Check the GitHub connection in Kilo, and check that the app can access this repository on GitHub. Then try again.'
    );
    expect(storedDiagnosticText('github_repository_access_denied')).toBe(
      'The Kilo GitHub App cannot access this repository. Check the GitHub connection in Kilo, and check that the app can access this repository on GitHub. Then try again.'
    );
  });

  it('names the GitHub connection mismatch and both recovery actions', () => {
    expect(messageFailureText('github_integration_mismatch')).toBe(
      'This session can no longer use its original GitHub connection. Check that the Kilo GitHub App can access this repository on GitHub, or start a new session if you reconnected GitHub.'
    );
    expect(storedDiagnosticText('github_integration_mismatch')).toBe(
      'This session can no longer use its original GitHub connection. Check that the Kilo GitHub App can access this repository on GitHub, or start a new session if you reconnected GitHub.'
    );
  });

  it('keeps the generic stored diagnostic for every other reason', () => {
    expect(storedDiagnosticText('workspace_setup_failed')).toBeUndefined();
    expect(storedDiagnosticText('github_ip_allow_list')).toBeUndefined();
    expect(storedDiagnosticText(null)).toBeUndefined();
  });
});
