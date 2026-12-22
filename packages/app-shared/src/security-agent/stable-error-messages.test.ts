import { describe, expect, it } from 'vitest';

import { OPERATION_IN_PROGRESS_MESSAGE } from '@kilocode/session-ingest-contracts';

import {
  OPERATION_LEDGER_PERSISTENCE_FAILED_MESSAGE,
  OPERATION_LEDGER_RESULT_UNREADABLE_MESSAGE,
  OPERATION_LEDGER_SETTLE_FAILED_MESSAGE,
  OPERATION_REPLAY_FAILED_MESSAGE,
  PR_OPERATION_AMBIGUOUS_MESSAGE,
  PR_SETTLED_MERGE_CONFLICT_MESSAGE,
  SECURITY_OPERATION_AMBIGUOUS_MESSAGE,
} from '../operation-ledger-messages';
import * as prReview from '../pr-review';
import {
  SECURITY_ANALYSIS_REJECTED_MESSAGE,
  SECURITY_OPERATION_IN_PROGRESS_MESSAGE,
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
    expect(SECURITY_OPERATION_IN_PROGRESS_MESSAGE).toBe(OPERATION_IN_PROGRESS_MESSAGE);
    expect(SECURITY_OPERATION_IN_PROGRESS_MESSAGE).toBe('operation_in_progress');
  });

  it('pins the exact wire sentence for the service-unavailable marker', () => {
    expect(SECURITY_SERVICE_UNAVAILABLE_MESSAGE).toBe('Security service is unavailable');
  });
});

// Drift guard: server emitters and mobile retry/key-retention classifiers share
// these exact wire sentences; the canonical module pins every one of them.
describe('shared operation-ledger sentences', () => {
  it.each([
    [OPERATION_REPLAY_FAILED_MESSAGE, 'This action did not complete. Please try again.'],
    [
      OPERATION_LEDGER_SETTLE_FAILED_MESSAGE,
      'The action completed, but we could not record the result. Please try again.',
    ],
    [
      OPERATION_LEDGER_PERSISTENCE_FAILED_MESSAGE,
      'We could not record this action. Please try again later.',
    ],
    [
      OPERATION_LEDGER_RESULT_UNREADABLE_MESSAGE,
      'We could not read the recorded result of this action. Please try again.',
    ],
    [PR_OPERATION_AMBIGUOUS_MESSAGE, "Couldn't confirm — check the PR before retrying."],
    [
      SECURITY_OPERATION_AMBIGUOUS_MESSAGE,
      "Couldn't confirm — check the security review before retrying.",
    ],
    [PR_SETTLED_MERGE_CONFLICT_MESSAGE, 'GitHub reported a conflict for this PR'],
  ] as const)('pins the exact wire sentence for %s', (actual, expected) => {
    expect(actual).toBe(expected);
  });

  it('re-exports the shared sentences through the existing entrypoints', () => {
    expect(prReview.OPERATION_LEDGER_PERSISTENCE_FAILED_MESSAGE).toBe(
      OPERATION_LEDGER_PERSISTENCE_FAILED_MESSAGE
    );
    expect(prReview.PR_OPERATION_AMBIGUOUS_MESSAGE).toBe(PR_OPERATION_AMBIGUOUS_MESSAGE);
  });
});
