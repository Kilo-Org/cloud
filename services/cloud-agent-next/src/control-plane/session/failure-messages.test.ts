import { describe, expect, it } from 'vitest';
import {
  isControlPlaneFailureReason,
  messageFailureText,
  specificWorkspaceSubtypeMessage,
} from './failure-messages.js';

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

  it('shows the specific cause only for the reviewed opt-in subtype', () => {
    expect(specificWorkspaceSubtypeMessage('commit_read_timeout')).toBe(
      'Reading the repository commit timed out'
    );
    expect(specificWorkspaceSubtypeMessage('workspace_setup_unknown')).toBeUndefined();
    expect(specificWorkspaceSubtypeMessage('git_clone_timeout')).toBeUndefined();
    expect(specificWorkspaceSubtypeMessage(undefined)).toBeUndefined();
  });

  it('keeps the legacy reason copy for every pre-existing subtype', () => {
    expect(messageFailureText('workspace_setup_failed')).toBe('Workspace setup failed');
    expect(messageFailureText('preparation_timeout')).toBe('Environment preparation timed out');
  });
});
