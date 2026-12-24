import { describe, expect, it } from 'vitest';
import {
  GITHUB_USER_TOKEN_ENVELOPE_SCHEME,
  buildGitHubUserTokenAad,
} from './github-user-token-envelope';

describe('GitHub user-token envelope derivation', () => {
  it('keeps the persisted scheme literal stable', () => {
    expect(GITHUB_USER_TOKEN_ENVELOPE_SCHEME).toBe('github-user-token-rsa-aes-256-gcm');
  });

  it('derives historical standard AADs', () => {
    expect(buildGitHubUserTokenAad('user-1', 'standard', '42', 'access')).toBe(
      'github-user-authorization:v1:user-1:standard:42:access'
    );
    expect(buildGitHubUserTokenAad('user-1', 'standard', '42', 'refresh')).toBe(
      'github-user-authorization:v1:user-1:standard:42:refresh'
    );
    expect(buildGitHubUserTokenAad('user-1', 'standard', '42', 'signing_key')).toBe(
      'github-user-authorization:v1:user-1:standard:42:signing_key'
    );
  });

  it('binds the stored app type for lite rows', () => {
    expect(buildGitHubUserTokenAad('user-1', 'lite', '42', 'access')).toBe(
      'github-user-authorization:v1:user-1:lite:42:access'
    );
  });

  it('preserves colons in personal kilo user ids', () => {
    expect(buildGitHubUserTokenAad('personal:user:1', 'standard', '42', 'access')).toBe(
      'github-user-authorization:v1:personal:user:1:standard:42:access'
    );
  });
});
