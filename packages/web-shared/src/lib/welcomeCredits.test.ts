import { db } from '@kilocode/web-shared/lib/drizzle';
import { WELCOME_CREDIT_CATEGORIES } from '@kilocode/web-shared/lib/promoCreditCategories';
import {
  getUsersWithAnyFreeWelcomeCredits,
  hasReceivedAnyFreeWelcomeCredits,
} from './welcomeCredits';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn() },
}));

const mockSelect = jest.mocked(db.select);

describe('welcomeCredits', () => {
  beforeEach(() => {
    mockSelect.mockReset();
  });

  it('treats every catalogue welcome category, including welcome20 and welcome15, as disqualifying', () => {
    expect(WELCOME_CREDIT_CATEGORIES).toEqual(
      expect.arrayContaining([
        'welcome20',
        'welcome15',
        'stytch-validation',
        'card-validation-no-stytch',
        'card-validation-upgrade',
        'automatic-welcome-credits',
      ])
    );
    expect(WELCOME_CREDIT_CATEGORIES).not.toContain('multiplier-promo');
  });

  it('returns the users who received welcome credits', async () => {
    const where = jest.fn().mockResolvedValue([
      { kilo_user_id: 'user-1', credit_category: 'welcome20' },
      { kilo_user_id: 'user-1', credit_category: 'stytch-validation' },
      { kilo_user_id: 'user-2', credit_category: 'automatic-welcome-credits' },
    ]);
    mockSelect.mockReturnValue({ from: () => ({ where }) } as never);

    const users = await getUsersWithAnyFreeWelcomeCredits(['user-1', 'user-3']);

    expect(users).toEqual(new Set(['user-1', 'user-2']));
    expect(where).toHaveBeenCalledTimes(1);
  });

  it('checks a single user for welcome credits', async () => {
    const where = jest
      .fn()
      .mockResolvedValue([{ kilo_user_id: 'user-1', credit_category: 'card-validation-upgrade' }]);
    mockSelect.mockReturnValue({ from: () => ({ where }) } as never);

    await expect(hasReceivedAnyFreeWelcomeCredits('user-1')).resolves.toBe(true);
    await expect(hasReceivedAnyFreeWelcomeCredits('user-2')).resolves.toBe(false);
  });

  it('does not query for an empty user list', async () => {
    await expect(getUsersWithAnyFreeWelcomeCredits([])).resolves.toEqual(new Set());
    expect(mockSelect).not.toHaveBeenCalled();
  });
});
