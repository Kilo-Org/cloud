import { describe, expect, it } from 'vitest';

import {
  PERSONAL_ENVIRONMENT_BUILD_READ_PATHS,
  PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURES,
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
} from './environment-build-personal-read';
import { utsScopeEntry } from './scopes';

describe('personal environment-build read contract', () => {
  it('admits the same two procedures on their exact GET paths under one registered scope', () => {
    expect(PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE).toBe('cloud-agent-next:environment-build.read');
    expect(Object.keys(PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURES).sort()).toEqual([
      'getEnvironmentBuildLogs',
      'getEnvironmentBuildStatus',
    ]);
    expect(PERSONAL_ENVIRONMENT_BUILD_READ_PATHS).toEqual({
      '/trpc/getEnvironmentBuildLogs': 'getEnvironmentBuildLogs',
      '/trpc/getEnvironmentBuildStatus': 'getEnvironmentBuildStatus',
    });
    expect(utsScopeEntry(PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE)).toMatchObject({
      audience: 'cloud-agent-next',
      allowedClients: ['kilo-web'],
      requiresSession: true,
    });
  });
});
