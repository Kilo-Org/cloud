import { describe, expect, it } from 'vitest';
import {
  OPERATION_IN_PROGRESS_MESSAGE,
  OPERATION_LEDGER_PERSISTENCE_FAILED_MESSAGE,
  OPERATION_LEDGER_RESULT_UNREADABLE_MESSAGE,
  OPERATION_LEDGER_SETTLE_FAILED_MESSAGE,
  OPERATION_REPLAY_FAILED_MESSAGE,
} from '@kilocode/session-ingest-contracts';

import {
  SECURITY_AMBIGUOUS_MESSAGE,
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
    expect(SECURITY_OPERATION_IN_PROGRESS_MESSAGE).toBe('operation_in_progress');
  });

  it('pins the exact wire sentence for the service-unavailable marker', () => {
    expect(SECURITY_SERVICE_UNAVAILABLE_MESSAGE).toBe('Security service is unavailable');
  });

  it('pins the security-specific ambiguous marker', () => {
    expect(SECURITY_AMBIGUOUS_MESSAGE).toBe(
      "Couldn't confirm — check the security review before retrying."
    );
  });

  it('aliases the generic operation-ledger markers to their canonical wire sentences', () => {
    expect(OPERATION_IN_PROGRESS_MESSAGE).toBe('operation_in_progress');
    expect(SECURITY_OPERATION_IN_PROGRESS_MESSAGE).toBe(OPERATION_IN_PROGRESS_MESSAGE);
    expect(OPERATION_REPLAY_FAILED_MESSAGE).toBe('This action did not complete. Please try again.');
    expect(OPERATION_LEDGER_SETTLE_FAILED_MESSAGE).toBe(
      'The action completed, but we could not record the result. Please try again.'
    );
    expect(OPERATION_LEDGER_PERSISTENCE_FAILED_MESSAGE).toBe(
      'We could not record this action. Please try again later.'
    );
    expect(OPERATION_LEDGER_RESULT_UNREADABLE_MESSAGE).toBe(
      'We could not read the recorded result of this action. Please try again.'
    );
  });
});
