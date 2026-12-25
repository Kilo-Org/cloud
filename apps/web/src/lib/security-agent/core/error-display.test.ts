import { describe, expect, it } from '@jest/globals';
import {
  SECURITY_GITHUB_INTEGRATION_ERROR_CODES,
  SECURITY_GITHUB_REPOSITORY_NOT_FOUND_CODE,
  SECURITY_SYNC_PRECONDITION_CODES,
} from '@kilocode/app-shared/security-agent';

import { isGitHubIntegrationError } from './error-display';

describe('isGitHubIntegrationError', () => {
  it.each(SECURITY_GITHUB_INTEGRATION_ERROR_CODES)(
    'detects %s from data.upstreamCode even when the message is reworded',
    upstreamCode => {
      expect(
        isGitHubIntegrationError({
          message: 'Server prose changed completely',
          data: { upstreamCode },
        })
      ).toBe(true);
    }
  );

  it('detects canonical codes on shape.data.upstreamCode and cause.upstreamCode', () => {
    expect(
      isGitHubIntegrationError({
        message: 'Server prose changed completely',
        shape: { data: { upstreamCode: SECURITY_GITHUB_REPOSITORY_NOT_FOUND_CODE } },
      })
    ).toBe(true);
    expect(
      isGitHubIntegrationError({
        message: 'Server prose changed completely',
        cause: {
          upstreamCode: SECURITY_SYNC_PRECONDITION_CODES.integrationInactive,
        },
      })
    ).toBe(true);
  });

  it('does not classify non-GitHub upstream codes as integration errors', () => {
    expect(
      isGitHubIntegrationError({
        message: 'No repositories configured for security reviews',
        data: { upstreamCode: SECURITY_SYNC_PRECONDITION_CODES.noRepositories },
      })
    ).toBe(false);
    expect(
      isGitHubIntegrationError({
        message: 'Anything else',
        data: { upstreamCode: 'some_other_upstream_failure' },
      })
    ).toBe(false);
  });

  it('keeps legacy message-substring detection as a fallback', () => {
    expect(isGitHubIntegrationError(new Error('Bad credentials'))).toBe(true);
    expect(isGitHubIntegrationError('Failed to clone the repository')).toBe(true);
    expect(isGitHubIntegrationError(new Error('Something went wrong'))).toBe(false);
    expect(isGitHubIntegrationError(null)).toBe(false);
  });
});
