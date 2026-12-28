import { describe, expect, it } from '@jest/globals';
import {
  APP_SHELL_EXPIRED_PATH,
  APP_SHELL_HANDOFF_START_PATH,
  APP_SHELL_PREFIX,
  appShellHandoffStartPath,
  appShellTargetSchema,
  buildAppShellIntegrationPath,
  buildAppShellSignInPath,
  buildAppShellTargetPath,
  isAppShellPath,
  isAppShellPlatform,
} from './shell-paths';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';
const USAGE_ID = '00000000-0000-4000-8000-000000000002';

describe('buildAppShellTargetPath', () => {
  it('builds the personal GitHub install page', () => {
    expect(buildAppShellTargetPath({ page: 'github-app' })).toBe('/app-shell/github-app');
  });

  it('builds the organization GitHub install page', () => {
    expect(buildAppShellTargetPath({ page: 'github-app', organizationId: ORGANIZATION_ID })).toBe(
      `/app-shell/github-app?organizationId=${ORGANIZATION_ID}`
    );
  });

  it('builds both integration shapes', () => {
    expect(buildAppShellTargetPath({ page: 'integration', platform: 'slack' })).toBe(
      '/app-shell/integrations/slack'
    );
    expect(
      buildAppShellTargetPath({
        page: 'integration',
        platform: 'gitlab',
        organizationId: ORGANIZATION_ID,
      })
    ).toBe(`/app-shell/organizations/${ORGANIZATION_ID}/integrations/gitlab`);
  });

  it('builds the account and organization card pages', () => {
    expect(buildAppShellTargetPath({ page: 'connected-accounts' })).toBe(
      '/app-shell/connected-accounts'
    );
    expect(buildAppShellTargetPath({ page: 'kilo-pass-refer' })).toBe('/app-shell/kilo-pass-refer');
    expect(buildAppShellTargetPath({ page: 'personal-access-tokens' })).toBe(
      '/app-shell/personal-access-tokens'
    );
    expect(
      buildAppShellTargetPath({ page: 'organization-sso', organizationId: ORGANIZATION_ID })
    ).toBe(`/app-shell/organizations/${ORGANIZATION_ID}/sso`);
    expect(
      buildAppShellTargetPath({
        page: 'organization-data-collection',
        organizationId: ORGANIZATION_ID,
      })
    ).toBe(`/app-shell/organizations/${ORGANIZATION_ID}/data-collection`);
    expect(
      buildAppShellTargetPath({
        page: 'organization-request-log-details',
        organizationId: ORGANIZATION_ID,
        usageId: USAGE_ID,
      })
    ).toBe(`/app-shell/organizations/${ORGANIZATION_ID}/request-logs/${USAGE_ID}`);
  });

  it('produces only paths the shell owns', () => {
    const targets: Parameters<typeof buildAppShellTargetPath>[0][] = [
      { page: 'github-app' },
      { page: 'github-app', organizationId: ORGANIZATION_ID },
      { page: 'integration', platform: 'slack' },
      { page: 'integration', platform: 'gitlab', organizationId: ORGANIZATION_ID },
      { page: 'connected-accounts' },
      { page: 'kilo-pass-refer' },
      { page: 'personal-access-tokens' },
      { page: 'organization-sso', organizationId: ORGANIZATION_ID },
      { page: 'organization-data-collection', organizationId: ORGANIZATION_ID },
      {
        page: 'organization-request-log-details',
        organizationId: ORGANIZATION_ID,
        usageId: USAGE_ID,
      },
    ];

    for (const target of targets) {
      expect(isAppShellPath(buildAppShellTargetPath(target))).toBe(true);
    }
  });
});

describe('appShellTargetSchema', () => {
  it('refuses a page the shell does not host', () => {
    expect(appShellTargetSchema.safeParse({ page: 'credits' }).success).toBe(false);
  });

  it('refuses a provider the shell does not host', () => {
    expect(
      appShellTargetSchema.safeParse({ page: 'integration', platform: 'bitbucket' }).success
    ).toBe(false);
    expect(
      appShellTargetSchema.safeParse({ page: 'integration', platform: 'dolthub' }).success
    ).toBe(false);
  });

  it('refuses a malformed organization id', () => {
    expect(
      appShellTargetSchema.safeParse({ page: 'github-app', organizationId: '../../credits' })
        .success
    ).toBe(false);
  });

  it('accepts a request-log details target and refuses malformed ids', () => {
    expect(
      appShellTargetSchema.safeParse({
        page: 'organization-request-log-details',
        organizationId: ORGANIZATION_ID,
        usageId: USAGE_ID,
      }).success
    ).toBe(true);
    expect(
      appShellTargetSchema.safeParse({
        page: 'organization-request-log-details',
        organizationId: '../../credits',
        usageId: USAGE_ID,
      }).success
    ).toBe(false);
    expect(
      appShellTargetSchema.safeParse({
        page: 'organization-request-log-details',
        organizationId: ORGANIZATION_ID,
        usageId: 'not-a-uuid',
      }).success
    ).toBe(false);
  });
});

describe('appShellHandoffStartPath', () => {
  it('serializes the target onto the shared hand-off start path', () => {
    expect(appShellHandoffStartPath({ page: 'github-app' })).toBe(
      `${APP_SHELL_HANDOFF_START_PATH}?page=github-app`
    );
    expect(
      appShellHandoffStartPath({
        page: 'integration',
        platform: 'github',
        organizationId: ORGANIZATION_ID,
      })
    ).toBe(
      `${APP_SHELL_HANDOFF_START_PATH}?page=integration&platform=github&organizationId=${ORGANIZATION_ID}`
    );
    expect(
      appShellHandoffStartPath({
        page: 'organization-request-log-details',
        organizationId: ORGANIZATION_ID,
        usageId: USAGE_ID,
      })
    ).toBe(
      `${APP_SHELL_HANDOFF_START_PATH}?page=organization-request-log-details&organizationId=${ORGANIZATION_ID}&usageId=${USAGE_ID}`
    );
  });
});

describe('isAppShellPath', () => {
  it('accepts shell paths and refuses everything else', () => {
    expect(isAppShellPath('/app-shell')).toBe(true);
    expect(isAppShellPath('/app-shell/github-app')).toBe(true);
    expect(isAppShellPath('/credits')).toBe(false);
    expect(isAppShellPath('/app-shellx')).toBe(false);
    expect(isAppShellPath('/app-shell/../credits')).toBe(false);
    expect(isAppShellPath('//evil.example/app-shell')).toBe(false);
    expect(isAppShellPath('/app-shell\\..\\credits')).toBe(false);
  });
});

describe('buildAppShellIntegrationPath', () => {
  it('falls back to the terminal page for a provider the shell does not host', () => {
    expect(buildAppShellIntegrationPath('bitbucket')).toBe(APP_SHELL_EXPIRED_PATH);
    expect(isAppShellPlatform('bitbucket')).toBe(false);
  });
});

describe('buildAppShellSignInPath', () => {
  it('carries the email and the callback path inside the shell', () => {
    const path = buildAppShellSignInPath({
      email: 'owner@example.com',
      callbackPath: '/device-auth?code=ABCD-1234&app=1',
    });

    expect(path.startsWith(`${APP_SHELL_PREFIX}/sign-in?`)).toBe(true);
    const params = new URL(path, 'https://kilo.invalid').searchParams;
    expect(params.get('email')).toBe('owner@example.com');
    expect(params.get('callbackPath')).toBe('/device-auth?code=ABCD-1234&app=1');
  });
});
