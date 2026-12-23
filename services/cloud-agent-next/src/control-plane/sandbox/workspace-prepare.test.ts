import { describe, expect, it, vi } from 'vitest';
import type { SandboxPrepareSpec } from '../../shared/control-plane-protocol.js';
import type * as WorkspaceSnapshotModule from './workspace-snapshot.js';
import type * as WorkspaceSpecModule from './workspace-spec.js';
import { initialAllocationState } from './allocation.js';
import {
  prepareCredentialRefusal,
  prepareRefusal,
  wakeDecision,
  wakeDiskRefusal,
  workspaceDiskCanRestore,
} from './workspace-prepare.js';

const snapshotState = vi.hoisted(() => ({
  workspaceSpec: null as unknown,
  snapshot: null as unknown,
  allocation: undefined as unknown,
}));

vi.mock('./workspace-spec.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSpecModule>()),
  readWorkspaceSpec: () => snapshotState.workspaceSpec,
  isSandboxV1Workspace: () => false,
}));
vi.mock('./workspace-snapshot.js', async importOriginal => ({
  ...(await importOriginal<typeof WorkspaceSnapshotModule>()),
  readWorkspaceSnapshot: () => snapshotState.snapshot,
  readWorkspaceSnapshotAllocation: () => snapshotState.allocation,
}));

const WORKSPACE_ID = 'worktree_11111111-1111-4111-8111-111111111111';
const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const NOW = 1_000_000;

const blankSpec: SandboxPrepareSpec = {
  workspaceId: WORKSPACE_ID,
  sessionId: SESSION_ID,
  directory: '/workspace',
  rootAlias: '/workspace',
  mode: 'blank',
  specRevision: 1,
  attemptId: 'attempt-1',
};

const repositorySpec: SandboxPrepareSpec = {
  ...blankSpec,
  mode: 'repository',
  git: { url: 'https://github.com/o/r' },
};

/** An environment workspace's preparation: one git root per admitted repository. */
function rootsSpec(...names: string[]): SandboxPrepareSpec {
  return {
    ...blankSpec,
    mode: 'repository',
    roots: names.map(name => ({
      directory: `/workspace/${name.split('/')[1]}`,
      repoFullName: name,
      git: { url: `https://github.com/${name}`, platform: 'github' },
      branch: 'main',
    })),
  };
}

const twoRepositories = workspace({
  mode: 'repository',
  repositories: [{ fullName: 'o/r' }, { fullName: 'o/s' }],
});

type RepositoryIdentity =
  | { platform: 'github'; repoFullName: string }
  | { platform: 'gitlab'; cloneUrl: string };

/** A workspace whose environment admits these repositories, by name and clone identity. */
function environmentWorkspace(...members: Array<[string, RepositoryIdentity]>) {
  return workspace({
    mode: 'repository',
    repositories: members.map(([fullName]) => ({ fullName })),
    environment: {
      environmentId: '22222222-2222-4222-8222-222222222222',
      owner: { type: 'user', id: 'user-1' },
      configurationRevision: 1,
      repositories: members.map(([repoFullName, identity]) => ({
        identity,
        repoFullName,
        leaf: repoFullName.split('/')[1]!,
      })),
    },
  });
}

const githubEnvironment = environmentWorkspace(
  ['o/r', { platform: 'github', repoFullName: 'o/r' }],
  ['o/s', { platform: 'github', repoFullName: 'o/s' }]
);

type PrepareFacts = Parameters<typeof prepareRefusal>[0];

/** A blank workspace's first preparation on a connected allocation. */
function prepareFacts(overrides: Partial<PrepareFacts> = {}): PrepareFacts {
  return {
    spec: blankSpec,
    workspace: {
      workspaceId: WORKSPACE_ID,
      specRevision: 1,
      prepareSpecJson: null,
      spec: {
        directory: '/workspace',
        mode: 'blank',
        environmentSetupCommandCount: 0,
        repositories: [],
        environment: null,
      },
    },
    allocation: { kind: 'connected', unconfirmedProviderRef: null },
    v1: true,
    ...overrides,
  };
}

function workspace(overrides: Partial<PrepareFacts['workspace']['spec']>) {
  const base = prepareFacts().workspace;
  return { ...base, spec: { ...base.spec, ...overrides } };
}

/** The refusal reduced to what a caller sees: the error code, or the fault's message. */
function answer(refusal: ReturnType<typeof prepareRefusal>): string | null {
  if (refusal === null) return null;
  return 'fault' in refusal ? `fault: ${refusal.fault}` : refusal.error.code;
}

describe('prepareRefusal', () => {
  it.each<[string, Partial<PrepareFacts>, string | null]>([
    ['accepts a matching preparation', {}, null],
    [
      'faults another session before another workspace',
      {
        spec: {
          ...blankSpec,
          sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
          workspaceId: 'worktree_33333333-3333-4333-8333-333333333333',
        },
      },
      'fault: The preparation session does not match the workspace',
    ],
    [
      'faults another workspace before another directory',
      {
        spec: {
          ...blankSpec,
          workspaceId: 'worktree_33333333-3333-4333-8333-333333333333',
          directory: '/elsewhere',
        },
      },
      'fault: The workspace spec names another workspace',
    ],
    [
      'faults another directory before another spec revision',
      { spec: { ...blankSpec, directory: '/elsewhere', specRevision: 2 } },
      'fault: The workspace directory does not match its record',
    ],
    [
      'faults another spec revision before a repository mismatch',
      { spec: { ...repositorySpec, specRevision: 2 } },
      'fault: The preparation does not match the workspace spec',
    ],
    [
      'faults another setup command count',
      { spec: { ...blankSpec, environmentSetupCommandCount: 1 } },
      'fault: The preparation does not match the workspace spec',
    ],
    [
      'faults a repository the stored preparation did not clone, though the workspace admits it',
      {
        spec: { ...repositorySpec, git: { url: 'https://github.com/o/other' } },
        workspace: {
          ...workspace({ mode: 'repository', repositories: [{ fullName: 'o/other' }] }),
          prepareSpecJson: JSON.stringify(repositorySpec),
        },
      },
      'fault: The preparation repository does not match the workspace spec',
    ],
    [
      'faults a repository the workspace did not admit',
      {
        spec: { ...repositorySpec, git: { url: 'https://github.com/o/other.git' } },
        workspace: workspace({ mode: 'repository', repositories: [{ fullName: 'o/r' }] }),
      },
      'fault: The preparation repository does not match the workspace spec',
    ],
    [
      'accepts the admitted repository',
      {
        spec: { ...repositorySpec, git: { url: 'https://github.com/o/r.git' } },
        workspace: workspace({ mode: 'repository', repositories: [{ fullName: 'o/r' }] }),
      },
      null,
    ],
    [
      'accepts git roots naming the admitted repositories',
      { spec: rootsSpec('o/r', 'o/s'), workspace: twoRepositories },
      null,
    ],
    [
      'faults a git root the workspace did not admit',
      { spec: rootsSpec('o/r', 'o/other'), workspace: twoRepositories },
      'fault: The preparation repository does not match the workspace spec',
    ],
    [
      'accepts a launch repository that is one of the admitted roots',
      {
        spec: { ...rootsSpec('o/r', 'o/s'), git: { url: 'https://github.com/o/r.git' } },
        workspace: twoRepositories,
      },
      null,
    ],
    [
      'faults a launch repository the workspace did not admit next to admitted roots',
      {
        spec: { ...rootsSpec('o/r', 'o/s'), git: { url: 'https://github.com/o/other' } },
        workspace: twoRepositories,
      },
      'fault: The preparation repository does not match the workspace spec',
    ],
    [
      'faults a root whose clone URL names another repository than it admits',
      {
        spec: (() => {
          const spec = rootsSpec('o/r', 'o/s');
          spec.roots![1]!.git.url = 'https://github.com/o/other';
          return spec;
        })(),
        workspace: twoRepositories,
      },
      'fault: The preparation repository does not match the workspace spec',
    ],
    [
      'accepts the git roots of the repositories the environment admitted',
      { spec: rootsSpec('o/r', 'o/s'), workspace: githubEnvironment },
      null,
    ],
    [
      'faults a GitLab root standing in for a GitHub repository the environment admitted',
      {
        spec: (() => {
          const spec = rootsSpec('o/r', 'o/s');
          spec.roots![0]!.git = { url: 'https://gitlab.com/o/r', platform: 'gitlab' };
          return spec;
        })(),
        workspace: githubEnvironment,
      },
      'fault: The preparation repository does not match the workspace spec',
    ],
    [
      'faults a root on another GitLab host than the environment admitted',
      {
        spec: (() => {
          const spec = rootsSpec('o/r');
          spec.roots![0]!.git = { url: 'https://gitlab.example.com/o/r', platform: 'gitlab' };
          return spec;
        })(),
        workspace: environmentWorkspace([
          'o/r',
          { platform: 'gitlab', cloneUrl: 'https://gitlab.com/o/r' },
        ]),
      },
      'fault: The preparation repository does not match the workspace spec',
    ],
    [
      'accepts a self-hosted GitLab root under a sub-path that the environment admitted',
      {
        spec: (() => {
          const spec = rootsSpec('o/r', 'o/s');
          spec.roots![0]!.git = {
            url: 'https://git.example.com/gitlab/o/r.git',
            platform: 'gitlab',
          };
          return spec;
        })(),
        workspace: environmentWorkspace(
          ['o/r', { platform: 'gitlab', cloneUrl: 'https://git.example.com/gitlab/o/r.git' }],
          ['o/s', { platform: 'github', repoFullName: 'o/s' }]
        ),
      },
      null,
    ],
    [
      'faults a launch repository whose platform contradicts its host',
      {
        spec: { ...repositorySpec, git: { url: 'https://github.com/o/r', platform: 'gitlab' } },
        workspace: workspace({ mode: 'repository', repositories: [{ fullName: 'o/r' }] }),
      },
      'fault: The preparation repository does not match the workspace spec',
    ],
    [
      'faults a repository on a workspace with none admitted before a stopping allocation',
      {
        spec: { ...repositorySpec, mode: 'blank' },
        allocation: { kind: 'stopping', unconfirmedProviderRef: null },
      },
      'fault: The workspace has no admitted repository',
    ],
    [
      'refuses a stopping allocation',
      { allocation: { kind: 'stopping', unconfirmedProviderRef: null } },
      'workspace_stopping',
    ],
    [
      'refuses an unconfirmed stop of a v1 workspace',
      { allocation: { ...initialAllocationState(), unconfirmedProviderRef: 'i-1' } },
      'workspace_stopping',
    ],
    [
      'accepts an unconfirmed stop of a workspace before v1',
      {
        allocation: { ...initialAllocationState(), unconfirmedProviderRef: 'i-1' },
        v1: false,
      },
      null,
    ],
  ])('%s', (_name, overrides, expected) => {
    expect(answer(prepareRefusal(prepareFacts(overrides)))).toBe(expected);
  });

  it('logs a directory mismatch', () => {
    expect(
      prepareRefusal(prepareFacts({ spec: { ...blankSpec, directory: '/elsewhere' } }))?.diagnostic
    ).toEqual({ event: 'sandbox_v1_prepare_refused', reason: 'directory_mismatch' });
  });
});

type CredentialFacts = Parameters<typeof prepareCredentialRefusal>[0];

const ENVELOPE_SECRET = { TOKEN: { envelope: 'sealed' } };

/** Credentials that fit an EC2 workspace. */
function credentialFacts(overrides: Partial<CredentialFacts> = {}): CredentialFacts {
  return {
    provider: 'aws-ec2',
    credentials: { sessionId: SESSION_ID, expiresAt: NOW + 1 },
    sessionId: SESSION_ID,
    now: NOW,
    ...overrides,
  };
}

describe('prepareCredentialRefusal', () => {
  it.each<[string, Partial<CredentialFacts>, string | null]>([
    ['accepts fitting credentials', {}, null],
    ['accepts no credentials', { credentials: undefined }, null],
    [
      'refuses network secrets the provider cannot carry before another session',
      {
        credentials: {
          sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
          networkSecrets: ENVELOPE_SECRET,
        },
      },
      'invalid_network_secrets',
    ],
    [
      'faults credentials for another session before their expiry',
      {
        credentials: {
          sessionId: 'workspace_22222222-2222-4222-8222-222222222222',
          expiresAt: NOW,
        },
      },
      'fault: The preparation credential names another workspace identity',
    ],
    [
      'refuses expired network-secret credentials',
      { credentials: { sessionId: SESSION_ID, networkSecrets: {}, expiresAt: NOW } },
      'credential_expired',
    ],
    [
      'ignores the bound of credentials that carry only Git tokens',
      {
        credentials: {
          sessionId: SESSION_ID,
          git: { token: 'caller-token', platform: 'github' },
          expiresAt: NOW,
        },
      },
      null,
    ],
    [
      'refuses legacy RSA network secrets when kmsBound is true',
      {
        provider: 'cloudflare-containers',
        kmsBound: true,
        credentials: {
          sessionId: SESSION_ID,
          networkSecrets: ENVELOPE_SECRET,
          expiresAt: NOW + 1,
        },
      },
      'invalid_network_secrets',
    ],
    [
      'accepts KMS network secrets when kmsBound is true',
      {
        provider: 'cloudflare-containers',
        kmsBound: true,
        credentials: {
          sessionId: SESSION_ID,
          networkSecrets: {
            TOKEN: {
              envelope: {
                scheme: 'gcp-kms-aes-256-gcm',
                version: 1,
                kmsKeyVersionName:
                  'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1',
                wrappedDek: 'AAAA',
                iv: 'BBBB',
                tag: 'CCCC',
                ciphertext: 'DDDD',
                aad: 'aad',
              },
            },
          },
          expiresAt: NOW + 1,
        },
      },
      null,
    ],
    [
      'accepts legacy RSA network secrets when kmsBound is false',
      {
        provider: 'cloudflare-containers',
        kmsBound: false,
        credentials: {
          sessionId: SESSION_ID,
          networkSecrets: ENVELOPE_SECRET,
          expiresAt: NOW + 1,
        },
      },
      null,
    ],
  ])('%s', (_name, overrides, expected) => {
    expect(answer(prepareCredentialRefusal(credentialFacts(overrides)))).toBe(expected);
  });
});

type WakeFacts = Parameters<typeof wakeDecision>[0];

describe('wakeDecision', () => {
  const facts = (overrides: Partial<WakeFacts>): WakeFacts => ({
    durable: true,
    allocation: { kind: 'stopped', unconfirmedProviderRef: null },
    preparation: blankSpec,
    ...overrides,
  });
  const code = (decision: ReturnType<typeof wakeDecision>) =>
    'error' in decision ? decision.error.code : 'prepare';

  it.each<[string, Partial<WakeFacts>, string]>([
    ['prepares a stopped durable workspace', {}, 'prepare'],
    [
      'refuses a disconnected durable allocation before a missing preparation',
      {
        allocation: { kind: 'disconnected', unconfirmedProviderRef: null },
        preparation: null,
      },
      'disk_recovery_pending',
    ],
    [
      'refuses a stopping durable allocation',
      { allocation: { kind: 'stopping', unconfirmedProviderRef: null } },
      'disk_recovery_pending',
    ],
    [
      'refuses an unconfirmed durable stop',
      { allocation: { kind: 'stopped', unconfirmedProviderRef: 'i-1' } },
      'disk_recovery_pending',
    ],
    [
      'goes on for a disconnected ephemeral allocation',
      { durable: false, allocation: { kind: 'disconnected', unconfirmedProviderRef: null } },
      'prepare',
    ],
    ['refuses a workspace with no preparation', { preparation: null }, 'not_ready'],
  ])('%s', (_name, overrides, expected) => {
    expect(code(wakeDecision(facts(overrides)))).toBe(expected);
  });
});

type DiskFacts = Parameters<typeof wakeDiskRefusal>[0];

describe('wakeDiskRefusal', () => {
  it.each<[string, DiskFacts, string | null]>([
    [
      'refuses a fresh disk for layers not rebuilt',
      { freshDisk: true, needsRebuiltLayers: true },
      'layers_required',
    ],
    [
      'accepts a fresh disk with rebuilt layers, since the sandbox issues its clone credential',
      { freshDisk: true, needsRebuiltLayers: false },
      null,
    ],
    ['accepts a restored disk', { freshDisk: false, needsRebuiltLayers: true }, null],
  ])('%s', (_name, facts, expected) => {
    expect(answer(wakeDiskRefusal(facts))).toBe(expected);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

describe('workspaceDiskCanRestore', () => {
  function restoreFixture() {
    snapshotState.workspaceSpec = null;
    snapshotState.snapshot = null;
    snapshotState.allocation = {
      allocationId: 'allocation-1',
      runtimeIdentity: 'runtime-1',
      owner: {
        sandboxId: 'sbx_test',
        workspaceId: WORKSPACE_ID,
        directory: '/workspace',
        userId: 'user-1',
        orgId: null,
      },
      idleConnectionId: 'connection-1',
      prepared: true,
      lastMutationAt: 0,
    };
    const availableCalled = deferred<void>();
    const hung = deferred<boolean>();
    const available = vi.fn(() => {
      availableCalled.resolve();
      return hung.promise;
    });
    const owners = {
      teardown: { releaseStarted: vi.fn(() => false) },
      stop: { read: vi.fn(async () => undefined) },
      provider: {
        adapter: vi.fn(() => ({ retainedWorkspace: { available } })),
      },
    } as never;
    const platform = {
      sandboxId: 'sbx_test',
      timers: () => ({ providerStopAttemptMs: 25 }),
    } as never;
    const workspace = {
      workspaceId: WORKSPACE_ID,
      spec: { directory: '/workspace', repositoryPolicy: undefined },
    } as never;
    return { owners, platform, workspace, available, availableCalled, hung };
  }

  it('returns true when the provider confirms the retained disk is available', async () => {
    const fixture = restoreFixture();
    fixture.hung.resolve(true);
    await expect(
      workspaceDiskCanRestore(fixture.platform, {} as never, fixture.owners, fixture.workspace)
    ).resolves.toBe(true);
  });

  it('bounds a hung retainedWorkspace.available() check', async () => {
    vi.useFakeTimers();
    try {
      const fixture = restoreFixture();
      let settled = false;
      let rejection: unknown;
      const check = workspaceDiskCanRestore(
        fixture.platform,
        {} as never,
        fixture.owners,
        fixture.workspace
      ).then(
        () => {
          settled = true;
        },
        error => {
          settled = true;
          rejection = error;
        }
      );
      await fixture.availableCalled.promise;
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).message).toBe('Retained workspace availability check timed out');
      expect(fixture.available).toHaveBeenCalledWith(undefined);
      await check;
    } finally {
      vi.useRealTimers();
    }
  });
});
