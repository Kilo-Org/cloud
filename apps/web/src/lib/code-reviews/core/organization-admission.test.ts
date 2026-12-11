const mockIsOrganizationAccessBlocked = jest.fn();
const mockLogExceptInTest = jest.fn();

jest.mock('@kilocode/web-shared/lib/organizations/trial-middleware', () => ({
  isOrganizationAccessBlocked: (...args: unknown[]) => mockIsOrganizationAccessBlocked(...args),
}));

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  logExceptInTest: (...args: unknown[]) => mockLogExceptInTest(...args),
}));

import {
  CODE_REVIEW_ADMISSION_CHECK_FAILED_EVENT,
  CODE_REVIEW_ADMISSION_SKIPPED_EVENT,
  logAutomatedReviewAdmissionSkipped,
  readAutomatedReviewAdmission,
} from './organization-admission';

const orgOwner = { type: 'org' as const, id: 'org-1', userId: 'bot-1' };

beforeEach(() => {
  jest.clearAllMocks();
});

describe('readAutomatedReviewAdmission', () => {
  it('admits a personal owner without an organization lookup', async () => {
    await expect(
      readAutomatedReviewAdmission({ type: 'user', id: 'user-1', userId: 'user-1' }, 'github')
    ).resolves.toBe('admitted');
    expect(mockIsOrganizationAccessBlocked).not.toHaveBeenCalled();
    expect(mockLogExceptInTest).not.toHaveBeenCalled();
  });

  it('admits an active organization', async () => {
    mockIsOrganizationAccessBlocked.mockResolvedValue(false);

    await expect(readAutomatedReviewAdmission(orgOwner, 'gitlab')).resolves.toBe('admitted');
    expect(mockLogExceptInTest).not.toHaveBeenCalled();
  });

  it('reports an access-blocked organization as a confirmed block', async () => {
    mockIsOrganizationAccessBlocked.mockResolvedValue(true);

    await expect(readAutomatedReviewAdmission(orgOwner, 'github')).resolves.toBe('access_blocked');
    expect(mockLogExceptInTest).not.toHaveBeenCalled();
  });

  it('reports a failed lookup as its own answer and never logs the query error', async () => {
    mockIsOrganizationAccessBlocked.mockRejectedValue(
      new Error(
        'Failed query: select "organization_seats_purchases" where organization_id = $1 -- params: sensitive-org-1'
      )
    );

    await expect(
      readAutomatedReviewAdmission(
        { type: 'org', id: 'sensitive-org-1', userId: 'bot-1' },
        'github'
      )
    ).resolves.toBe('check_failed');

    expect(mockLogExceptInTest).toHaveBeenCalledTimes(1);
    const record = JSON.parse(String(mockLogExceptInTest.mock.calls[0]?.[0])) as Record<
      string,
      unknown
    >;
    expect(record).toEqual({
      event: CODE_REVIEW_ADMISSION_CHECK_FAILED_EVENT,
      reason: 'organization_access_lookup_failed',
      platform: 'github',
    });
    expect(record.event).not.toBe(CODE_REVIEW_ADMISSION_SKIPPED_EVENT);

    const logText = JSON.stringify(mockLogExceptInTest.mock.calls);
    expect(logText).not.toContain('sensitive-org-1');
    expect(logText).not.toContain('Failed query');
    expect(logText).not.toContain('params');
  });
});

describe('logAutomatedReviewAdmissionSkipped', () => {
  it('records the confirmed block with a fixed reason and the platform only', () => {
    logAutomatedReviewAdmissionSkipped('gitlab');

    expect(mockLogExceptInTest).toHaveBeenCalledWith(
      JSON.stringify({
        event: CODE_REVIEW_ADMISSION_SKIPPED_EVENT,
        reason: 'organization_access_blocked',
        platform: 'gitlab',
      })
    );
  });
});
