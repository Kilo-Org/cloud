import { describe, expect, it } from 'vitest';
import { controlPlaneWrapperFrameSchema } from './control-plane-protocol.js';

const failureFrame = {
  type: 'session.failed',
  sessionId: 'session-1',
  reason: 'workspace_setup_failed',
  step: 'clone',
  subtype: 'workspace_setup_unknown',
} as const;

const gitFailure = {
  matcher: 'unmatched',
  operation: 'clone',
  route: 'managed',
  termination: 'nonzero_exit',
  httpStatus: 404,
  errorClass: 'repository_not_found',
} as const;

describe('git failure evidence frame field', () => {
  it('keeps an older failure frame without the optional field valid', () => {
    expect(controlPlaneWrapperFrameSchema.parse(failureFrame)).toEqual(failureFrame);
  });

  it('keeps the closed classifier evidence on the failure frame', () => {
    const frame = controlPlaneWrapperFrameSchema.parse({ ...failureFrame, gitFailure });

    expect(frame).toMatchObject({ gitFailure });
  });

  it('accepts evidence from an older wrapper without the error class', () => {
    const { errorClass: _errorClass, ...olderEvidence } = gitFailure;
    const frame = controlPlaneWrapperFrameSchema.parse({
      ...failureFrame,
      gitFailure: olderEvidence,
    });

    expect(frame).toMatchObject({ gitFailure: olderEvidence });
  });

  it('drops invalid evidence without dropping the failure', () => {
    const invalid = [
      { ...gitFailure, matcher: 'made-up' },
      { ...gitFailure, httpStatus: 99 },
      { ...gitFailure, termination: 'killed' },
      { ...gitFailure, errorClass: 'made-up' },
      // The object is strict: free text cannot ride along with the enums.
      { ...gitFailure, url: 'https://example.com/o/r.git' },
    ];

    for (const value of invalid) {
      expect(controlPlaneWrapperFrameSchema.parse({ ...failureFrame, gitFailure: value })).toEqual(
        failureFrame
      );
    }
  });
});
