import { describe, expect, it } from 'vitest';
import { CurrentSessionMetadataSchema } from '../../persistence/session-metadata.js';
import type { ControlPlaneRouteSpec } from '../../shared/control-plane-protocol.js';
import {
  isLaunchObservation,
  launchRepoFullName,
  nextRegistrationSpecForConfiguredBranch,
  nextRegistrationSpecForDefaultBranch,
  nextRegistrationSpecForObservedBranch,
  shouldAdoptObservedBranch,
} from './observed-branch.js';

const ENVIRONMENT_ID = '33333333-3333-4333-8333-333333333333';

function metadata(overrides: {
  createdOnPlatform?: string;
  baseBranch?: string;
  repositories?: Array<{ repoFullName: string; branch?: string }>;
  repository?: Record<string, unknown>;
  generatedBranch?: string;
  workspacePath?: string;
  branchName?: string;
}) {
  const repositories =
    overrides.repositories === undefined
      ? undefined
      : {
          environmentId: ENVIRONMENT_ID,
          owner: { type: 'user' as const, id: 'usr_1' },
          configurationRevision: 1,
          repositories: overrides.repositories.map(member => ({
            identity: { platform: 'github' as const, repoFullName: member.repoFullName },
            repoFullName: member.repoFullName,
            leaf: member.repoFullName.split('/')[1],
            ...(member.branch === undefined ? {} : { branch: member.branch }),
          })),
        };
  return CurrentSessionMetadataSchema.parse({
    metadataSchemaVersion: 2,
    identity: {
      sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
      userId: 'usr_1',
      createdOnPlatform: overrides.createdOnPlatform ?? 'cloud-agent-web',
    },
    auth: { kiloSessionId: 'ses_12345678901234567890123456' },
    agent: { mode: 'code', model: 'kilo/fake-deterministic' },
    repository: {
      type: 'github',
      repo: 'acme/launch',
      ...(overrides.baseBranch === undefined
        ? {}
        : { baseBranch: overrides.baseBranch, baseSha: 'a'.repeat(40) }),
      ...overrides.repository,
    },
    ...(repositories === undefined ? {} : { environment: repositories }),
    workspace: {
      branchName: overrides.branchName ?? 'kilo/generated',
      ...(overrides.workspacePath === undefined ? {} : { workspacePath: overrides.workspacePath }),
      ...(overrides.generatedBranch === undefined
        ? {}
        : { generatedBranchName: overrides.generatedBranch }),
    },
    lifecycle: { version: 1, timestamp: 1 },
  });
}

function spec(overrides: Partial<ControlPlaneRouteSpec> = {}): ControlPlaneRouteSpec {
  return {
    sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
    kiloSessionId: 'ses_12345678901234567890123456',
    directory: '/workspace',
    attemptId: 'attempt-1',
    ...overrides,
  };
}

describe('shouldAdoptObservedBranch', () => {
  it('adopts a normal session', () => {
    expect(shouldAdoptObservedBranch(metadata({}))).toBe(true);
  });

  it('does not adopt a code-review checkout', () => {
    expect(shouldAdoptObservedBranch(metadata({ createdOnPlatform: 'code-review' }))).toBe(false);
  });

  it('does not adopt a stacked workspace branch', () => {
    expect(shouldAdoptObservedBranch(metadata({ baseBranch: 'release/1' }))).toBe(false);
  });
});

describe('launchRepoFullName', () => {
  it('reads the single repository', () => {
    expect(launchRepoFullName(metadata({}))).toBe('acme/launch');
  });

  it('finds the launch member of an environment listed second', () => {
    const value = metadata({
      repositories: [{ repoFullName: 'acme/other' }, { repoFullName: 'acme/launch' }],
    });
    expect(launchRepoFullName(value)).toBe('acme/launch');
    expect(isLaunchObservation(value, { branch: 'feature/x', repoFullName: 'acme/launch' })).toBe(
      true
    );
    expect(isLaunchObservation(value, { branch: 'feature/x', repoFullName: 'acme/other' })).toBe(
      false
    );
  });
});

describe('nextRegistrationSpecForObservedBranch', () => {
  it('updates only the observed root when the launch repository is listed second', () => {
    const input = spec({
      git: { url: 'https://github.com/acme/launch.git', platform: 'github' },
      branchMode: 'working',
      roots: [
        {
          directory: '/workspace/other',
          repoFullName: 'acme/other',
          git: { url: 'https://github.com/acme/other.git', platform: 'github' },
          branch: 'feature/other',
        },
        {
          directory: '/workspace/launch',
          repoFullName: 'acme/launch',
          git: { url: 'https://github.com/acme/launch.git', platform: 'github' },
          branch: 'main',
          branchMode: 'working',
        },
      ],
    });

    const next = nextRegistrationSpecForObservedBranch(
      input,
      { branch: 'feature/unpushed', repoFullName: 'acme/launch' },
      true
    );

    expect(next.roots).toEqual([
      {
        directory: '/workspace/other',
        repoFullName: 'acme/other',
        git: { url: 'https://github.com/acme/other.git', platform: 'github' },
        branch: 'feature/other',
      },
      {
        directory: '/workspace/launch',
        repoFullName: 'acme/launch',
        git: { url: 'https://github.com/acme/launch.git', platform: 'github' },
        branch: 'feature/unpushed',
        branchMode: 'observed',
      },
    ]);
  });

  it('updates the route-level branch for a single-repository route', () => {
    const input = spec({
      branch: 'main',
      branchMode: 'working',
      requestedBranch: 'main',
    });
    expect(
      nextRegistrationSpecForObservedBranch(input, { branch: 'feature/unpushed' }, true)
    ).toEqual({
      ...input,
      branch: 'feature/unpushed',
      branchMode: 'observed',
    });
  });

  it('leaves a non-launch route-level observation unchanged', () => {
    const input = spec({ branch: 'main', branchMode: 'working' });
    expect(nextRegistrationSpecForObservedBranch(input, { branch: 'feature/x' }, false)).toBe(
      input
    );
  });
});

describe('nextRegistrationSpecForConfiguredBranch', () => {
  it('restores the generated branch and its working mode on the launch root only', () => {
    const value = metadata({
      generatedBranch: 'kilo/generated',
      repositories: [{ repoFullName: 'acme/launch', branch: 'kilo/generated' }],
      workspacePath: '/workspace/app',
    });
    const input = spec({
      branch: 'feature/switched',
      branchMode: 'observed',
      roots: [
        {
          directory: '/workspace/other',
          repoFullName: 'acme/other',
          git: { url: 'https://github.com/acme/other.git', platform: 'github' },
          branch: 'feature/switched',
          branchMode: 'observed',
        },
        {
          directory: '/workspace/launch',
          repoFullName: 'acme/launch',
          git: { url: 'https://github.com/acme/launch.git', platform: 'github' },
          branch: 'feature/switched',
          branchMode: 'observed',
        },
      ],
    });

    const next = nextRegistrationSpecForConfiguredBranch(input, value);

    expect(next.roots?.[0]).toEqual(input.roots?.[0]);
    expect(next.roots?.[1]).toEqual({
      directory: '/workspace/launch',
      repoFullName: 'acme/launch',
      git: { url: 'https://github.com/acme/launch.git', platform: 'github' },
      branch: 'kilo/generated',
      branchMode: 'working',
    });
  });

  it('restores the generated branch in working mode for a single-repository route', () => {
    const input = spec({ branch: 'feature/switched', branchMode: 'observed' });
    expect(nextRegistrationSpecForConfiguredBranch(input, metadata({}))).toEqual({
      branch: 'kilo/generated',
      branchMode: 'working',
      sessionId: input.sessionId,
      kiloSessionId: input.kiloSessionId,
      directory: input.directory,
      attemptId: input.attemptId,
    });
  });

  it('keeps an explicit requested branch explicit on a single-repository route', () => {
    const input = spec({ branch: 'feature/switched', branchMode: 'observed' });
    expect(
      nextRegistrationSpecForConfiguredBranch(
        input,
        metadata({
          branchName: 'release/1',
          repository: { upstreamBranch: 'release/1' },
        })
      )
    ).toEqual({
      branch: 'release/1',
      sessionId: input.sessionId,
      kiloSessionId: input.kiloSessionId,
      directory: input.directory,
      attemptId: input.attemptId,
    });
  });
});

describe('nextRegistrationSpecForDefaultBranch', () => {
  it('returns the route-level checkout to the repository default', () => {
    const input = spec({ branch: 'master', branchMode: 'observed' });
    expect(nextRegistrationSpecForDefaultBranch(input, metadata({}))).toEqual({
      sessionId: input.sessionId,
      kiloSessionId: input.kiloSessionId,
      directory: input.directory,
      attemptId: input.attemptId,
      branchMode: 'default',
    });
  });

  it('returns the launch root to default and leaves another root alone', () => {
    const value = metadata({
      repositories: [
        { repoFullName: 'acme/other', branch: 'master' },
        { repoFullName: 'acme/launch', branch: 'master' },
      ],
    });
    const other = {
      directory: '/workspace/other',
      repoFullName: 'acme/other',
      git: { url: 'https://github.com/acme/other.git', platform: 'github' as const },
      branchMode: 'working' as const,
    };
    const launch = {
      directory: '/workspace/launch',
      repoFullName: 'acme/launch',
      git: { url: 'https://github.com/acme/launch.git', platform: 'github' as const },
      branch: 'master',
      branchMode: 'observed' as const,
    };
    const next = nextRegistrationSpecForDefaultBranch(spec({ roots: [other, launch] }), value);
    expect(next.roots?.[0]).toEqual(other);
    expect(next.roots?.[1]).toEqual({
      directory: '/workspace/launch',
      repoFullName: 'acme/launch',
      git: { url: 'https://github.com/acme/launch.git', platform: 'github' },
      branchMode: 'default',
    });
  });
});
