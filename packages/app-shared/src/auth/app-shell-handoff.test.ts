import { describe, expect, it } from 'vitest';

import {
  APP_SHELL_HANDOFF_PATH,
  APP_SHELL_HANDOFF_START_PATH,
  APP_SHELL_PLATFORMS,
  APP_SHELL_PREFIX,
  appShellTargetSchema,
} from './app-shell-handoff';

const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000001';

describe('app-shell hand-off contract', () => {
  it('derives the start route from the single hand-off path', () => {
    expect(APP_SHELL_HANDOFF_PATH).toBe(`${APP_SHELL_PREFIX}/handoff`);
    expect(APP_SHELL_HANDOFF_START_PATH).toBe(`${APP_SHELL_PREFIX}/handoff/start`);
  });

  it('accepts every hosted platform and target shape', () => {
    expect(APP_SHELL_PLATFORMS).toEqual(['github', 'gitlab', 'slack', 'linear', 'discord']);
    for (const platform of APP_SHELL_PLATFORMS) {
      expect(appShellTargetSchema.safeParse({ page: 'integration', platform }).success).toBe(true);
    }
    expect(
      appShellTargetSchema.safeParse({ page: 'organization-sso', organizationId: ORGANIZATION_ID })
        .success
    ).toBe(true);
  });

  it('rejects an unhosted platform and a malformed organization id', () => {
    expect(
      appShellTargetSchema.safeParse({ page: 'integration', platform: 'bitbucket' }).success
    ).toBe(false);
    expect(
      appShellTargetSchema.safeParse({ page: 'github-app', organizationId: '../../credits' })
        .success
    ).toBe(false);
  });
});
