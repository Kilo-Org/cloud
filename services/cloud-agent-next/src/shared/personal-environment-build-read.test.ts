import { describe, expect, it } from 'vitest';
import {
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE as REGISTRY_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import {
  PERSONAL_ENVIRONMENT_BUILD_READ_PATHS,
  PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES,
  PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE,
} from './personal-environment-build-read.js';

describe('personal environment build read scope', () => {
  it('shares one canonical scope constant with the UTS registry', () => {
    expect(PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE).toBe('cloud-agent-next:environment-build.read');
    expect(REGISTRY_SCOPE).toBe(PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE);
    expect(utsScopeEntry(PERSONAL_ENVIRONMENT_BUILD_READ_SCOPE)).toMatchObject({
      audience: 'cloud-agent-next',
      allowedClients: ['kilo-web'],
      requiresSession: true,
      browserSessionMint: true,
      browserSessionCoalescable: true,
    });
  });

  it('permits only the environment build status and logs reads', () => {
    expect(PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURE_NAMES).toEqual([
      'getEnvironmentBuildStatus',
      'getEnvironmentBuildLogs',
    ]);
    expect(Object.keys(PERSONAL_ENVIRONMENT_BUILD_READ_PATHS)).toEqual([
      '/trpc/getEnvironmentBuildStatus',
      '/trpc/getEnvironmentBuildLogs',
    ]);
  });
});
