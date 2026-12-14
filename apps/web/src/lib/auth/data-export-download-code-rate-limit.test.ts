jest.mock('next/headers', () => ({
  headers: jest.fn(async () => new Headers()),
}));
jest.mock('./firewall-rate-limit', () => ({
  checkFirewallRateLimit: jest.fn(),
}));

import { checkFirewallRateLimit } from './firewall-rate-limit';
import { isDataExportDownloadCodeRateLimited } from './data-export-download-code-rate-limit';

const mockCheckFirewallRateLimit = jest.mocked(checkFirewallRateLimit);

describe('isDataExportDownloadCodeRateLimited', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('refuses issuance when the limiter cannot answer', async () => {
    mockCheckFirewallRateLimit.mockResolvedValue('unavailable');
    await expect(isDataExportDownloadCodeRateLimited('user-1')).resolves.toBe(true);
  });

  it('refuses issuance when the account is limited', async () => {
    mockCheckFirewallRateLimit.mockResolvedValue('limited');
    await expect(isDataExportDownloadCodeRateLimited('user-1')).resolves.toBe(true);
  });

  it('allows issuance only on an allowed verdict', async () => {
    mockCheckFirewallRateLimit.mockResolvedValue('allowed');
    await expect(isDataExportDownloadCodeRateLimited('user-1')).resolves.toBe(false);
  });
});
