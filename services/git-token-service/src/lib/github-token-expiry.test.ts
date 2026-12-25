import { describe, expect, it } from 'vitest';
import {
  GITHUB_TOKEN_EXPIRY_BUFFER_MS,
  hasGitHubTokenExpiryBuffer,
} from './github-token-expiry.js';

const NOW = 1_800_000_000_000;

describe('hasGitHubTokenExpiryBuffer', () => {
  it('uses a five minute safety margin', () => {
    expect(GITHUB_TOKEN_EXPIRY_BUFFER_MS).toBe(5 * 60 * 1000);
  });

  it('requires at least the buffer remaining (epoch ms)', () => {
    expect(hasGitHubTokenExpiryBuffer(NOW + GITHUB_TOKEN_EXPIRY_BUFFER_MS - 1, NOW)).toBe(false);
    expect(hasGitHubTokenExpiryBuffer(NOW + GITHUB_TOKEN_EXPIRY_BUFFER_MS, NOW)).toBe(true);
    expect(hasGitHubTokenExpiryBuffer(NOW + GITHUB_TOKEN_EXPIRY_BUFFER_MS + 1, NOW)).toBe(true);
  });

  it('accepts ISO string timestamps', () => {
    const ahead = new Date(NOW + GITHUB_TOKEN_EXPIRY_BUFFER_MS).toISOString();
    const behind = new Date(NOW + GITHUB_TOKEN_EXPIRY_BUFFER_MS - 1).toISOString();
    expect(hasGitHubTokenExpiryBuffer(ahead, NOW)).toBe(true);
    expect(hasGitHubTokenExpiryBuffer(behind, NOW)).toBe(false);
  });

  it('treats missing or non-finite expiry values as lacking buffer', () => {
    expect(hasGitHubTokenExpiryBuffer(null, NOW)).toBe(false);
    expect(hasGitHubTokenExpiryBuffer(undefined, NOW)).toBe(false);
    expect(hasGitHubTokenExpiryBuffer(Number.NaN, NOW)).toBe(false);
    expect(hasGitHubTokenExpiryBuffer(Number.POSITIVE_INFINITY, NOW)).toBe(false);
    expect(hasGitHubTokenExpiryBuffer('not-a-date', NOW)).toBe(false);
  });
});
