import { readableSessionError } from './session-error-copy';

describe('readableSessionError', () => {
  it.each([
    ['workspace_setup_failed', 'Workspace setup failed'],
    ['workspace_setup_unknown', 'Workspace setup failed'],
    ['commit_read_timeout', 'Reading the repository commit timed out'],
    ['workspace_snapshot_start_failed', 'Workspace snapshot could not be restored'],
    ['environment_snapshot_required', 'Sandbox could not start from the environment snapshot'],
    [' git_authentication_failed ', 'Repository authentication failed'],
    [
      'compute_account_limit_reached',
      'The compute account reached its quota limit. Free unused resources or request a quota increase in the compute account, then try again.',
    ],
  ])('maps the bare code %j to its sentence', (code, sentence) => {
    expect(readableSessionError(code)).toBe(sentence);
  });

  it.each(['Workspace setup failed: sandbox storage full', 'Session not found', 'failed'])(
    'keeps the readable message %j unchanged',
    message => {
      expect(readableSessionError(message)).toBe(message);
    }
  );
});
