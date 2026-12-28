import { describe, expect, it, jest } from '@jest/globals';
import type { PlatformIntegration } from '@kilocode/db/schema';
import { getReauthorizeUrl, hasSecurityReviewPermissions } from './permissions';

jest.mock('@/lib/integrations/platforms/github/app-selector', () => ({
  getGitHubAppName: (appType: string) => (appType === 'lite' ? 'KiloConnect-Lite' : 'KiloConnect'),
}));

function integrationWithPermissions(
  permissions: Record<string, string> | null | undefined
): PlatformIntegration {
  return { permissions } as unknown as PlatformIntegration;
}

describe('hasSecurityReviewPermissions', () => {
  it('accepts vulnerability_alerts at read or write level', () => {
    expect(
      hasSecurityReviewPermissions(integrationWithPermissions({ vulnerability_alerts: 'read' }))
    ).toBe(true);
    expect(
      hasSecurityReviewPermissions(integrationWithPermissions({ vulnerability_alerts: 'write' }))
    ).toBe(true);
  });

  it('rejects missing, null or other permission values', () => {
    expect(
      hasSecurityReviewPermissions(integrationWithPermissions({ vulnerability_alerts: 'admin' }))
    ).toBe(false);
    expect(hasSecurityReviewPermissions(integrationWithPermissions({ contents: 'write' }))).toBe(
      false
    );
    expect(hasSecurityReviewPermissions(integrationWithPermissions({}))).toBe(false);
    expect(hasSecurityReviewPermissions(integrationWithPermissions(null))).toBe(false);
    expect(hasSecurityReviewPermissions(integrationWithPermissions(undefined))).toBe(false);
  });
});

describe('getReauthorizeUrl', () => {
  it('defaults existing one-argument callers to the standard app', () => {
    expect(getReauthorizeUrl('installation-123')).toBe(
      'https://github.com/apps/KiloConnect/installations/installation-123'
    );
    expect(getReauthorizeUrl('installation-123', 'standard')).toBe(
      'https://github.com/apps/KiloConnect/installations/installation-123'
    );
  });

  it('routes lite integrations to the lite app installation page', () => {
    expect(getReauthorizeUrl('installation-123', 'lite')).toBe(
      'https://github.com/apps/KiloConnect-Lite/installations/installation-123'
    );
  });
});
