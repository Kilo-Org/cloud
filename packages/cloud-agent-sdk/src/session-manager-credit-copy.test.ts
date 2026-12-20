import { INSUFFICIENT_CREDITS_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';

import { formatErrorDetail } from './session-manager';

// Mobile suites commonly stub only the utils helpers their screen calls.
// The credit-refusal copy must not depend on the rest of that module.
jest.mock('@kilocode/app-shared/utils', () => ({
  fromMicrodollars: (microdollars: number) => microdollars / 1_000_000,
}));

describe('minimum credit balance copy', () => {
  it('keeps the 402 refusal independent of a partial app-shared utils mock', () => {
    expect(INSUFFICIENT_CREDITS_MESSAGE).toBe('Insufficient credits: $1 minimum required');
    expect(formatErrorDetail({ data: { code: 'PAYMENT_REQUIRED', httpStatus: 402 } })).toEqual({
      message: 'Insufficient credits. Please add at least $1 to continue using Cloud Agent.',
      code: 'insufficient-credits',
    });
  });
});
