import { describe, expect, it } from 'vitest';
import {
  CLOUD_AGENT_ADMISSION_FAILURE_CODES,
  RETRYABLE_RESULT_CODES as CANONICAL_RETRYABLE_RESULT_CODES,
  toAdmissionFailureCode,
} from '@kilocode/worker-utils/cloud-agent-failure';

import { RETRYABLE_RESULT_CODES, isRetryableResultCode } from './retryable-result-codes.js';

const canonicalRetryableCodes = [
  'SANDBOX_CONNECT_FAILED',
  'WORKSPACE_SETUP_FAILED',
  'KILO_SERVER_FAILED',
  'WRAPPER_START_FAILED',
  'WRAPPER_FINALIZING',
] as const;

describe('RETRYABLE_RESULT_CODES', () => {
  it('pins the canonical retryable result codes', () => {
    expect([...RETRYABLE_RESULT_CODES]).toEqual(canonicalRetryableCodes);
  });

  it('is frozen against runtime mutation', () => {
    expect(Object.isFrozen(RETRYABLE_RESULT_CODES)).toBe(true);
    expect(() => {
      (RETRYABLE_RESULT_CODES as unknown as string[]).pop();
    }).toThrow(TypeError);
  });

  it('re-exports the canonical list from the admission failure contract', () => {
    expect(RETRYABLE_RESULT_CODES).toBe(CANONICAL_RETRYABLE_RESULT_CODES);
  });

  it.each(canonicalRetryableCodes)(
    'maps retryable code %s to itself through toAdmissionFailureCode',
    code => {
      expect(CLOUD_AGENT_ADMISSION_FAILURE_CODES).toContain(code);
      expect(toAdmissionFailureCode(code)).toBe(code);
    }
  );
});

describe('isRetryableResultCode', () => {
  it.each(canonicalRetryableCodes)('returns true for canonical code %s', code => {
    expect(isRetryableResultCode(code)).toBe(true);
  });

  it.each([
    'INTERNAL',
    'PENDING_QUEUE_FULL',
    'WORKSPACE_SETUP_FAILED_LATER',
    '',
    'workspace_setup_failed',
  ])('returns false for non-retryable or unknown code %s', code => {
    expect(isRetryableResultCode(code)).toBe(false);
  });
});
