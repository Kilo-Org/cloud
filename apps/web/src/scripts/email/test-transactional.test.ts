jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendOrgSubscriptionEmail: jest.fn(),
  sendOrgRenewedEmail: jest.fn(),
  sendOrgCancelledEmail: jest.fn(),
  sendOrgSSOUserJoinedEmail: jest.fn(),
}));

import {
  sendOrgCancelledEmail,
  sendOrgRenewedEmail,
  sendOrgSSOUserJoinedEmail,
  sendOrgSubscriptionEmail,
} from '@kilocode/web-shared/lib/email';
import { run } from '@/scripts/email/test-transactional';

const sendMocks = [
  sendOrgSubscriptionEmail,
  sendOrgRenewedEmail,
  sendOrgCancelledEmail,
  sendOrgSSOUserJoinedEmail,
];

describe('test-transactional run', () => {
  let logSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    logSpy.mockRestore();
  });

  test.each([[''], [undefined]])(
    'rejects missing recipient %p without sending any email',
    async toAddress => {
      await expect(run(toAddress as string)).rejects.toThrow('toAddress is required');
      for (const sendMock of sendMocks) {
        expect(sendMock).not.toHaveBeenCalled();
      }
    }
  );
});
