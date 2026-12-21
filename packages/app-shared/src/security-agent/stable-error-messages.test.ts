import { describe, expect, it } from 'vitest';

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
    expect(SECURITY_OPERATION_IN_PROGRESS_MESSAGE).toBe('operation_in_progress');
  });

  it('pins the exact wire sentence for the service-unavailable marker', () => {
    expect(SECURITY_SERVICE_UNAVAILABLE_MESSAGE).toBe('Security service is unavailable');
  });
});
