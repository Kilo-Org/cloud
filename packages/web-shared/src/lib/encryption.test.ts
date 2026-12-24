import { describe, expect, it } from '@jest/globals';
import {
  GITHUB_USER_TOKEN_ENVELOPE_SCHEME,
  buildGitHubUserTokenAad,
} from '@kilocode/web-shared/lib/encryption';

describe('web-shared encryption entrypoint', () => {
  it('re-exports the shared GitHub user-token envelope helpers', () => {
    expect(GITHUB_USER_TOKEN_ENVELOPE_SCHEME).toBe('github-user-token-rsa-aes-256-gcm');
    expect(buildGitHubUserTokenAad('user-1', 'lite', '42', 'access')).toBe(
      'github-user-authorization:v1:user-1:lite:42:access'
    );
  });
});
