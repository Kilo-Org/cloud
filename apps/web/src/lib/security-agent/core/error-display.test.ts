import { describe, expect, it } from '@jest/globals';
import {
  AUTH_FAILED_USER_MESSAGE,
  CLONE_FAILED_ERROR_PREFIX,
  CLONE_FAILED_USER_MESSAGE,
  GITHUB_AUTH_ERROR_PREFIX,
  REPO_NOT_FOUND_ERROR_PREFIX,
  REPO_NOT_FOUND_USER_MESSAGE,
  classifyAnalysisError,
} from './error-classification';
import { isGitHubIntegrationError } from './error-display';

describe('isGitHubIntegrationError', () => {
  it.each(['GitHub token is invalid', 'Bad credentials', 'Resource not accessible by integration'])(
    'recognizes raw GitHub error %s',
    rawMessage => {
      expect(isGitHubIntegrationError(new Error(rawMessage))).toBe(true);
    }
  );

  it.each(['CLONE_FAILED', 'AUTH_FAILED', 'REPO_NOT_FOUND'] as const)(
    'recognizes classified GitHub error %s',
    code => {
      const raw = {
        CLONE_FAILED: 'git clone failed',
        AUTH_FAILED: 'Bad credentials',
        REPO_NOT_FOUND: 'repository owner/name not found',
      }[code];
      const classified = classifyAnalysisError(new Error(raw));
      expect(classified.code).toBe(code);
      expect(isGitHubIntegrationError(new Error(classified.userMessage))).toBe(true);
    }
  );

  it('recognizes the canonical message prefixes shared with classifyAnalysisError', () => {
    expect(isGitHubIntegrationError(new Error(GITHUB_AUTH_ERROR_PREFIX))).toBe(true);
    expect(isGitHubIntegrationError(new Error(CLONE_FAILED_ERROR_PREFIX))).toBe(true);
    expect(isGitHubIntegrationError(new Error(REPO_NOT_FOUND_ERROR_PREFIX))).toBe(true);
  });

  it('keeps the classified user messages aligned with the canonical prefixes', () => {
    expect(CLONE_FAILED_USER_MESSAGE.startsWith(CLONE_FAILED_ERROR_PREFIX)).toBe(true);
    expect(AUTH_FAILED_USER_MESSAGE.startsWith(GITHUB_AUTH_ERROR_PREFIX)).toBe(true);
    expect(REPO_NOT_FOUND_USER_MESSAGE.startsWith(REPO_NOT_FOUND_ERROR_PREFIX)).toBe(true);
    expect(classifyAnalysisError(new Error('git clone failed')).userMessage).toBe(
      CLONE_FAILED_USER_MESSAGE
    );
    expect(classifyAnalysisError(new Error('Bad credentials')).userMessage).toBe(
      AUTH_FAILED_USER_MESSAGE
    );
    expect(classifyAnalysisError(new Error('repository owner/name not found')).userMessage).toBe(
      REPO_NOT_FOUND_USER_MESSAGE
    );
  });

  it.each(['SANDBOX_FAILED', 'UNKNOWN'] as const)(
    'does not treat classified %s errors as GitHub integration errors',
    code => {
      const raw =
        code === 'SANDBOX_FAILED' ? 'ConfigInvalidError: bad config' : 'unexpected failure';
      const classified = classifyAnalysisError(new Error(raw));
      expect(classified.code).toBe(code);
      expect(isGitHubIntegrationError(new Error(classified.userMessage))).toBe(false);
    }
  );
});
