/* eslint-disable @typescript-eslint/no-require-imports -- @swc/jest does not hoist jest.mock above imports, so the module under test is required after registration. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

const mockIncr = jest.fn<(key: string) => Promise<number>>();
const mockExpire = jest.fn<(key: string, seconds: number) => Promise<number>>();
const mockGetRedisClient = jest.fn(async () => ({
  incr: mockIncr,
  expire: mockExpire,
}));

jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getRedisClient: () => mockGetRedisClient(),
}));

const {
  AVATAR_UPLOAD_RATE_LIMIT,
  AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS,
  isAvatarUploadRateLimited,
} = require('./avatar-rate-limit') as {
  AVATAR_UPLOAD_RATE_LIMIT: number;
  AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS: number;
  isAvatarUploadRateLimited: (userId: string) => Promise<boolean>;
};

describe('isAvatarUploadRateLimited', () => {
  beforeEach(() => {
    mockIncr.mockReset();
    mockExpire.mockReset();
    mockGetRedisClient.mockClear();
  });

  it('allows up to AVATAR_UPLOAD_RATE_LIMIT requests per hour and sets TTL on first hit', async () => {
    mockIncr.mockResolvedValueOnce(1);
    mockExpire.mockResolvedValueOnce(1);
    await expect(isAvatarUploadRateLimited('user-1')).resolves.toBe(false);
    expect(mockExpire).toHaveBeenCalledWith(
      expect.stringMatching(/^user:avatar-upload:v1:user-1:\d+$/),
      AVATAR_UPLOAD_RATE_LIMIT_WINDOW_SECONDS * 2
    );

    mockIncr.mockResolvedValueOnce(AVATAR_UPLOAD_RATE_LIMIT);
    await expect(isAvatarUploadRateLimited('user-1')).resolves.toBe(false);
    expect(mockExpire).toHaveBeenCalledTimes(1);

    mockIncr.mockResolvedValueOnce(AVATAR_UPLOAD_RATE_LIMIT + 1);
    await expect(isAvatarUploadRateLimited('user-1')).resolves.toBe(true);
  });

  it('fails open when Redis is unavailable', async () => {
    mockIncr.mockRejectedValueOnce(new Error('redis down'));
    await expect(isAvatarUploadRateLimited('user-1')).resolves.toBe(false);
  });
});
