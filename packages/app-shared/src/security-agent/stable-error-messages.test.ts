import { describe, expect, it } from 'vitest';

import {
  OPERATION_AMBIGUOUS_PR_MESSAGE,
  OPERATION_AMBIGUOUS_SECURITY_MESSAGE,
  OPERATION_IN_PROGRESS_MESSAGE,
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
  OPERATION_PERSISTENCE_FAILED_MESSAGE,
  OPERATION_REPLAY_FAILED_MESSAGE,
  OPERATION_RESULT_UNREADABLE_MESSAGE,
  OPERATION_SETTLE_FAILED_MESSAGE,
  OPERATION_SETTLED_MERGE_CONFLICT_MESSAGE,
} from '../operation-ledger-errors';
import {
  SECURITY_ANALYSIS_REJECTED_MESSAGE,
  SECURITY_OPERATION_IN_PROGRESS_MESSAGE,
  SECURITY_REMEDIATION_REJECTED_MESSAGE,
  SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE,
} from './stable-error-messages';

// Drift guard: the mobile ledger maps these sentences onto localized copy by
// exact string match (apps/mobile/src/lib/security-agent-ledger.ts,
// markerKeyFor), so a reword here silently un-maps the mobile copy.
describe('stable error sentences', () => {
  it('pins the exact wire sentence for the not-configured marker', () => {
    expect(SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE).toBe('Security service is not configured');
  });

  it('pins the exact wire sentence for the remediation-rejection marker', () => {
    expect(SECURITY_REMEDIATION_REJECTED_MESSAGE).toBe(
      'Security remediation service request was rejected'
    );
  });

  it('pins the exact wire sentence for the analysis-rejection marker', () => {
    expect(SECURITY_ANALYSIS_REJECTED_MESSAGE).toBe(
      'Security analysis service request was rejected'
    );
  });

  it('pins the exact wire sentence for the operation-in-progress marker', () => {
    expect(SECURITY_OPERATION_IN_PROGRESS_MESSAGE).toBe('operation_in_progress');
    expect(SECURITY_OPERATION_IN_PROGRESS_MESSAGE).toBe(OPERATION_IN_PROGRESS_MESSAGE);
  });
});

// Drift guard for the canonical operation-ledger markers: clients and workers
// classify retries by exact string equality on these values.
describe('operation-ledger error markers', () => {
  it.each([
    ['operation_in_progress', OPERATION_IN_PROGRESS_MESSAGE],
    ['operation_key_reuse_mismatch', OPERATION_KEY_REUSE_MISMATCH_MESSAGE],
    ["Couldn't confirm — check the PR before retrying.", OPERATION_AMBIGUOUS_PR_MESSAGE],
    [
      "Couldn't confirm — check the security review before retrying.",
      OPERATION_AMBIGUOUS_SECURITY_MESSAGE,
    ],
    ['This action did not complete. Please try again.', OPERATION_REPLAY_FAILED_MESSAGE],
    [
      'The action completed, but we could not record the result. Please try again.',
      OPERATION_SETTLE_FAILED_MESSAGE,
    ],
    [
      'We could not record this action. Please try again later.',
      OPERATION_PERSISTENCE_FAILED_MESSAGE,
    ],
    [
      'We could not read the recorded result of this action. Please try again.',
      OPERATION_RESULT_UNREADABLE_MESSAGE,
    ],
    ['GitHub reported a conflict for this PR', OPERATION_SETTLED_MERGE_CONFLICT_MESSAGE],
  ])('pins %s', (expected, actual) => {
    expect(actual).toBe(expected);
  });
});
