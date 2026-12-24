import { describe, expect, it } from 'vitest';

import {
  SECURITY_GITHUB_INTEGRATION_ERROR_CODES,
  SECURITY_GITHUB_REPOSITORY_NOT_FOUND_CODE,
  SECURITY_SYNC_PRECONDITION_CODES,
  isSecurityGitHubIntegrationErrorCode,
  securitySyncPreconditionForCode,
} from './sync-preconditions';

describe('securitySyncPreconditionForCode', () => {
  it('maps each wire code onto its precondition', () => {
    expect(securitySyncPreconditionForCode(SECURITY_SYNC_PRECONDITION_CODES.noRepositories)).toBe(
      'noRepositories'
    );
    expect(
      securitySyncPreconditionForCode(SECURITY_SYNC_PRECONDITION_CODES.integrationInactive)
    ).toBe('integrationInactive');
    expect(
      securitySyncPreconditionForCode(SECURITY_SYNC_PRECONDITION_CODES.missingPermission)
    ).toBe('missingPermission');
  });

  it('answers null for a missing or unknown code', () => {
    expect(securitySyncPreconditionForCode(undefined)).toBeNull();
    expect(securitySyncPreconditionForCode('')).toBeNull();
    expect(securitySyncPreconditionForCode('some_other_upstream_failure')).toBeNull();
  });

  it('never resolves an inherited object name as a precondition', () => {
    // A plain-object lookup would return `Object.prototype.constructor` here.
    expect(securitySyncPreconditionForCode('constructor')).toBeNull();
    expect(securitySyncPreconditionForCode('toString')).toBeNull();
    expect(securitySyncPreconditionForCode('__proto__')).toBeNull();
  });
});

describe('isSecurityGitHubIntegrationErrorCode', () => {
  it.each(SECURITY_GITHUB_INTEGRATION_ERROR_CODES)(
    'recognizes canonical GitHub integration code %s',
    code => {
      expect(isSecurityGitHubIntegrationErrorCode(code)).toBe(true);
    }
  );

  it('includes the repository-not-found code alongside the integration preconditions', () => {
    expect(SECURITY_GITHUB_INTEGRATION_ERROR_CODES).toContain(
      SECURITY_GITHUB_REPOSITORY_NOT_FOUND_CODE
    );
  });

  it('excludes non-GitHub preconditions and unknown codes', () => {
    expect(
      isSecurityGitHubIntegrationErrorCode(SECURITY_SYNC_PRECONDITION_CODES.noRepositories)
    ).toBe(false);
    expect(isSecurityGitHubIntegrationErrorCode(undefined)).toBe(false);
    expect(isSecurityGitHubIntegrationErrorCode('')).toBe(false);
    expect(isSecurityGitHubIntegrationErrorCode('some_other_upstream_failure')).toBe(false);
  });
});
