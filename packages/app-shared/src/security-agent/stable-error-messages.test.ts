import { describe, expect, it } from 'vitest';

import {
  OPERATION_IN_PROGRESS_MESSAGE,
  PR_AMBIGUOUS_MESSAGE,
  PR_CONFLICT_MESSAGE,
  operationAmbiguousMessage,
} from '../operation-ledger-messages';
import {
  OPERATION_KEY_REUSE_MISMATCH_MESSAGE,
  OPERATION_PERSISTENCE_FAILED_MESSAGE,
  OPERATION_REPLAY_FAILED_MESSAGE,
  OPERATION_SETTLE_FAILED_MESSAGE,
  SECURITY_AMBIGUOUS_MESSAGE,
  SECURITY_ANALYSIS_REJECTED_MESSAGE,
  SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE,
  SECURITY_LEDGER_SETTLE_FAILED_MESSAGE,
  SECURITY_OPERATION_IN_PROGRESS_MESSAGE,
  SECURITY_OPERATION_REPLAY_FAILED_MESSAGE,
  SECURITY_REMEDIATION_REJECTED_MESSAGE,
  SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE,
  SECURITY_SERVICE_UNAVAILABLE_MESSAGE,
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
  });

  it('pins the exact wire sentence for the service-unavailable marker', () => {
    expect(SECURITY_SERVICE_UNAVAILABLE_MESSAGE).toBe('Security service is unavailable');
  });

  it('pins the operation-ledger markers shared with the session and PR contracts', () => {
    expect(OPERATION_IN_PROGRESS_MESSAGE).toBe('operation_in_progress');
    expect(SECURITY_OPERATION_IN_PROGRESS_MESSAGE).toBe(OPERATION_IN_PROGRESS_MESSAGE);
    expect(OPERATION_KEY_REUSE_MISMATCH_MESSAGE).toBe('operation_key_reuse_mismatch');
    expect(SECURITY_AMBIGUOUS_MESSAGE).toBe(
      "Couldn't confirm — check the security review before retrying."
    );
    expect(PR_AMBIGUOUS_MESSAGE).toBe("Couldn't confirm — check the PR before retrying.");
    expect(PR_CONFLICT_MESSAGE).toBe('GitHub reported a conflict for this PR');
    expect(SECURITY_OPERATION_REPLAY_FAILED_MESSAGE).toBe(
      'This action did not complete. Please try again.'
    );
    expect(OPERATION_REPLAY_FAILED_MESSAGE).toBe(SECURITY_OPERATION_REPLAY_FAILED_MESSAGE);
    expect(SECURITY_LEDGER_SETTLE_FAILED_MESSAGE).toBe(
      'The action completed, but we could not record the result. Please try again.'
    );
    expect(OPERATION_SETTLE_FAILED_MESSAGE).toBe(SECURITY_LEDGER_SETTLE_FAILED_MESSAGE);
    expect(SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE).toBe(
      'We could not record this action. Please try again later.'
    );
    expect(OPERATION_PERSISTENCE_FAILED_MESSAGE).toBe(SECURITY_LEDGER_PERSISTENCE_FAILED_MESSAGE);
  });

  it('interpolates the provider term while keeping GitHub PR wording exact', () => {
    expect(operationAmbiguousMessage('pull request')).toBe(
      "Couldn't confirm — check the pull request before retrying."
    );
    expect(operationAmbiguousMessage('merge request')).toBe(
      "Couldn't confirm — check the merge request before retrying."
    );
    expect(operationAmbiguousMessage('PR')).toBe(PR_AMBIGUOUS_MESSAGE);
  });
});
