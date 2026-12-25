import { describe, expect, it } from 'vitest';
import {
  GITHUB_TOKEN_EXPIRY_BUFFER_MS,
  hasGitHubTokenSafetyMargin,
  needsGitHubTokenRefresh,
} from './github-token-expiry.js';

const NOW = Date.parse('2026-01-01T00:00:00.000Z');

describe('github-token-expiry', () => {
  it('uses a five minute safety margin', () => {
    expect(GITHUB_TOKEN_EXPIRY_BUFFER_MS).toBe(300_000);
  });

  it('treats the exact safety-margin boundary as usable', () => {
    const expiresAt = NOW + GITHUB_TOKEN_EXPIRY_BUFFER_MS;
    expect(hasGitHubTokenSafetyMargin(expiresAt, NOW)).toBe(true);
    expect(needsGitHubTokenRefresh(expiresAt, NOW)).toBe(false);
  });

  it('requires refresh just inside the safety margin', () => {
    const expiresAt = NOW + GITHUB_TOKEN_EXPIRY_BUFFER_MS - 1;
    expect(hasGitHubTokenSafetyMargin(expiresAt, NOW)).toBe(false);
    expect(needsGitHubTokenRefresh(expiresAt, NOW)).toBe(true);
  });

  it('supports strict boundary checks for cache entries', () => {
    const expiresAt = NOW + GITHUB_TOKEN_EXPIRY_BUFFER_MS;
    expect(hasGitHubTokenSafetyMargin(expiresAt, NOW, { inclusive: false })).toBe(false);
    expect(hasGitHubTokenSafetyMargin(expiresAt + 1, NOW, { inclusive: false })).toBe(true);
  });

  it('parses ISO strings and Date instances', () => {
    const expiresAt = NOW + GITHUB_TOKEN_EXPIRY_BUFFER_MS + 60_000;
    expect(hasGitHubTokenSafetyMargin(new Date(expiresAt).toISOString(), NOW)).toBe(true);
    expect(hasGitHubTokenSafetyMargin(new Date(expiresAt), NOW)).toBe(true);
    expect(needsGitHubTokenRefresh(new Date(NOW + 1_000).toISOString(), NOW)).toBe(true);
  });

  it.each([null, undefined, Number.NaN, Number.POSITIVE_INFINITY, 'not-a-date'])(
    'treats invalid expiration %p as not having a safety margin',
    expiresAt => {
      expect(hasGitHubTokenSafetyMargin(expiresAt, NOW)).toBe(false);
      expect(hasGitHubTokenSafetyMargin(expiresAt, NOW, { inclusive: false })).toBe(false);
      expect(needsGitHubTokenRefresh(expiresAt, NOW)).toBe(true);
    }
  );
});
