import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UserAdminReferrals } from './UserAdminReferrals';
import type { AdminUserReferralsResponse } from '@/app/admin/api/users/[id]/referrals/route';

let mockQueryResult: {
  data: AdminUserReferralsResponse | undefined;
  isLoading: boolean;
  isError: boolean;
  refetch: () => Promise<unknown>;
};

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('@tanstack/react-query', () => ({
  useQuery: () => mockQueryResult,
}));

function render(data: AdminUserReferralsResponse) {
  mockQueryResult = {
    data,
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  };
  return renderToStaticMarkup(React.createElement(UserAdminReferrals, { kilo_user_id: 'user-1' }));
}

describe('UserAdminReferrals', () => {
  it('shows an empty state instead of a blank code and undefined redemptions', () => {
    const html = render({
      userId: 'user-1',
      code: null,
      referrers: [],
      referredUsers: [],
      nextCursor: null,
      hasMore: false,
    });

    expect(html).toContain('This user has no referral code.');
    expect(html).toContain('User referred 0 other users');
    expect(html).not.toContain('Next');
    expect(html).not.toContain('Previous');
    expect(html).not.toContain('Max redemptions');
    expect(html).not.toContain('Copy referral code');
    expect(html).not.toContain('undefined');
  });

  it('renders the code and redemption limit when the user has one', () => {
    const html = render({
      userId: 'user-1',
      code: { code: 'REFERRAL-CODE', maxRedemptions: 5 },
      referrers: [],
      referredUsers: [],
      nextCursor: null,
      hasMore: false,
    });

    expect(html).toContain('REFERRAL-CODE');
    expect(html).toContain('Max redemptions: 5');
  });

  it('renders pagination controls and avoids a misleading total when more pages exist', () => {
    const html = render({
      userId: 'user-1',
      code: null,
      referrers: [],
      referredUsers: [],
      nextCursor: 'cursor-2',
      hasMore: true,
    });

    expect(html).toContain('Referred users (page 1)');
    expect(html).not.toContain('User referred 0 other users');
    expect(html).toContain('Previous');
    expect(html).toContain('Next');
  });
});
