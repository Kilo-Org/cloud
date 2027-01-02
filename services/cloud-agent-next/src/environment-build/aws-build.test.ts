import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import { EC2_TEST_CONFIG } from '../../test/fixtures/aws-ec2.js';
import { awsEc2FilesystemBase } from '../byoc/aws-ec2-provider.js';
import type { ByocSource } from '../byoc/owner.js';
import type { AwsEc2Workspace } from '../sandbox-control/aws-ec2-lifecycle.js';
import type { Env } from '../types.js';
import type { EnvironmentActorAccess } from './access.js';
import {
  awsBuildEgressContext,
  createAwsByocConfigurationCache,
  createAwsEnvironmentBuildServices,
  createAwsEgressCache,
} from './aws-build.js';
import { createAwsBuildContexts } from './aws-build-context.js';
import { createBuilderLifecycleState } from './builder-state.js';
import { builderSandboxIdForBuild } from './builder-identity.js';
import {
  ContainerAccountBlockedError,
  ContainerCapacityUnavailableError,
} from '../container-concurrency.js';
import {
  BuildInactiveError,
  BuilderRetryableError,
  BuilderStateInvalidError,
  type BuilderRefusal,
} from './builder-errors.js';
import * as ScmCredentials from './scm-credentials.js';
import * as EgressPolicy from '../sandbox-control/egress-policy.js';
import {
  buildInputRecordSchema,
  parseProviderState,
  type BuildInputRecord,
  type BuildRow,
} from './store.js';
import {
  AWS_BYOC_CONFIGURATION_CACHE_TTL_MS,
  awsEc2BuildTargetSchema,
  invalidateAwsEc2BuildTargetRuntimeCache,
} from './aws-ec2-build-target.js';
import type * as AwsCredentialResolver from '../byoc/aws-credential-resolver.js';

const resolveByocConfig = vi.hoisted(() => vi.fn());
const resolveBuildScmCredential = vi.hoisted(() => vi.fn());
vi.mock('../byoc/aws-credential-resolver.js', async importOriginal => ({
  ...(await importOriginal<typeof AwsCredentialResolver>()),
  resolveAwsEc2ByocConfiguration: resolveByocConfig,
}));
vi.mock('./scm-credentials.js', async importOriginal => ({
  ...(await importOriginal<typeof ScmCredentials>()),
  resolveBuildScmCredential,
}));
vi.mock('../sandbox-control/egress-policy.js', async importOriginal => {
  const actual = await importOriginal<typeof EgressPolicy>();
  return {
    ...actual,
    buildNativeEgressAllowlist: vi.fn(actual.buildNativeEgressAllowlist),
  };
});

beforeEach(() => {
  resolveByocConfig.mockReset();
  resolveByocConfig.mockResolvedValue(EC2_TEST_CONFIG);
  resolveBuildScmCredential.mockReset();
  resolveBuildScmCredential.mockImplementation(async input => ({
    grant: input.grant,
    credential: input.grant.scm!.capability!.credential,
  }));
});

const credentialId = '11111111-1111-4111-8111-111111111111';
const environmentId = '22222222-2222-4222-8222-222222222222';
const buildId = '33333333-3333-4333-8333-333333333333';
const allocationId = '44444444-4444-4444-8444-444444444444';
const env = {} as Env;

const input: BuildInputRecord = {
  reference: {
    environmentId,
    owner: { type: 'organization', id: '55555555-5555-4555-8555-555555555555' },
    configurationRevision: 1,
    repository: { platform: 'github', repoFullName: 'acme/widgets' },
  },
  repoFullName: 'acme/widgets',
  commands: [],
  plainVars: {},
  target: {
    provider: 'aws-ec2',
    instance: 'aws-ec2-8g',
    credentialId,
    baseImage: awsEc2FilesystemBase(credentialId, EC2_TEST_CONFIG),
  },
};

function buildRow(state: BuildRow['state']): BuildRow {
  return {
    id: buildId,
    revision: 1,
    trigger: 'manual',
    actor_user_id: 'user-1',
    input: JSON.stringify(input),
    state,
    allocation_id: allocationId,
    deadline_at: 2_000_000,
  } as BuildRow;
}

function mutableContexts(
  options: {
    row?: BuildRow;
    environment?: { environmentId: string; deletedAt: number | null } | null;
    now?: () => number;
    reference?: () => Promise<EnvironmentReference | null>;
    actorAccess?: () => Promise<EnvironmentActorAccess>;
    refuse?: (buildId: string, reason: BuilderRefusal) => Promise<void>;
  } = {}
) {
  let row = options.row ?? buildRow('preparing');
  let environment =
    options.environment === undefined ? { environmentId, deletedAt: null } : options.environment;
  const reads = { build: 0, environment: 0, providerState: 0 };
  const refuse = options.refuse ?? vi.fn(async () => {});
  const contexts = createAwsBuildContexts({
    env: { BYOC_AWS_IDS: input.reference.owner.id } as unknown as Env,
    store: {
      build: () => {
        reads.build += 1;
        return row;
      },
      environment: () => {
        reads.environment += 1;
        return environment;
      },
      providerState: () => {
        reads.providerState += 1;
        return parseProviderState(row.provider_state ?? null);
      },
      setProviderState: () => {},
    },
    transaction: write => write(),
    reference:
      options.reference ?? (async () => input.reference as unknown as EnvironmentReference),
    actorAccess: options.actorAccess ?? (async () => 'manage' as const),
    refuse,
    now: options.now ?? (() => 1_000_000),
  });
  return {
    contexts,
    reads,
    refuse,
    setRow(next: BuildRow) {
      row = next;
    },
    setEnvironment(next: typeof environment) {
      environment = next;
    },
    getRow: () => row,
  };
}

function contextsFor(row: BuildRow) {
  return createAwsBuildContexts({
    env,
    store: {
      build: () => row,
      environment: () => ({ environmentId, deletedAt: null }),
      providerState: () => undefined,
      setProviderState: () => {},
    },
    transaction: write => write(),
    reference: async () => null,
    actorAccess: async () => {
      throw new Error('Actor access must not be read for an inactive build');
    },
    refuse: async () => {},
    now: () => 1_000_000,
  });
}

const pinned = contextsFor(buildRow('preparing')).pinned(buildId);
const grant = { buildId } as unknown as ScmCredentials.BuildScmGrant;
const withGrant = { ...pinned, state: { ...pinned.state, scm: grant } };
const retired = { ...pinned, state: { ...pinned.state, scm: 'retired' as const } };

describe('awsBuildEgressContext', () => {
  it('admits the build grant only while the build is available and the grant is live', () => {
    const active = awsBuildEgressContext(env, withGrant, true);
    expect(active.grants).toEqual([grant]);
    expect(active.liveMemberIds).toEqual([buildId]);
  });

  it('removes SCM authority once the grant is retired', () => {
    const context = awsBuildEgressContext(env, retired, true);
    expect(context.grants).toEqual([]);
    expect(context.liveMemberIds).toEqual([]);
  });

  it('removes SCM authority once the build is no longer available', () => {
    const context = awsBuildEgressContext(env, withGrant, false);
    expect(context.available).toBe(false);
    expect(context.allocation.active).toBe(false);
    expect(context.grants).toEqual([]);
    expect(context.liveMemberIds).toEqual([]);
  });

  it('changes the identity binding on retirement so in-flight admissions are fenced', () => {
    const inputJson = JSON.stringify(input);
    expect(awsBuildEgressContext(env, withGrant, true).identityBinding).toBe(
      JSON.stringify([buildId, 1, 2_000_000, inputJson, 'active'])
    );
    expect(awsBuildEgressContext(env, retired, true).identityBinding).toBe(
      JSON.stringify([buildId, 1, 2_000_000, inputJson, 'retired'])
    );
  });

  it('never claims that build egress is audited', () => {
    expect(awsBuildEgressContext(env, withGrant, true).audit).toBe(false);
  });

  it('includes every build repository host in the compiled allowlist', () => {
    const repoInput: BuildInputRecord = {
      reference: {
        environmentId: input.reference.environmentId,
        owner: input.reference.owner,
        configurationRevision: input.reference.configurationRevision,
        repositories: [
          {
            identity: { platform: 'gitlab', cloneUrl: 'https://gitlab.one.example/team/one.git' },
            repoFullName: 'team/one',
            leaf: 'one',
          },
          {
            identity: { platform: 'gitlab', cloneUrl: 'https://gitlab.two.example/team/two.git' },
            repoFullName: 'team/two',
            leaf: 'two',
          },
        ],
      },
      commands: input.commands,
      plainVars: input.plainVars,
      target: input.target,
      egressPolicy: {
        egressMode: 'allowlist',
        egressAllowlist: ['registry.example.com'],
      },
    };
    const row = { ...buildRow('preparing'), input: JSON.stringify(repoInput) };
    const context = contextsFor(row).pinned(buildId);
    const result = awsBuildEgressContext(
      { WORKER_URL: 'https://worker.test' } as Env,
      context,
      true
    );
    expect(result.allowlist).toEqual(
      expect.arrayContaining([
        'gitlab.one.example',
        'gitlab.two.example',
        'registry.example.com',
        'worker.test',
      ])
    );
  });

  it('reuses the compiled allowlist and identity prefix until contributing values change', () => {
    const allowlist = vi.mocked(EgressPolicy.buildNativeEgressAllowlist);
    allowlist.mockClear();
    const cache = createAwsEgressCache();
    const allowlistInput: BuildInputRecord = {
      ...input,
      egressPolicy: { egressMode: 'allowlist', egressAllowlist: ['registry.example.com'] },
    };
    const row = { ...buildRow('preparing'), input: JSON.stringify(allowlistInput) };
    const context = contextsFor(row).pinned(buildId);
    const envA = { WORKER_URL: 'https://worker-a.test' } as Env;
    const envB = { WORKER_URL: 'https://worker-b.test' } as Env;

    const first = awsBuildEgressContext(envA, context, true, cache);
    expect(allowlist).toHaveBeenCalledTimes(1);
    expect(first.allowlist).toContain('worker-a.test');
    expect(first.identityBinding).toBe(
      JSON.stringify([buildId, 1, 2_000_000, row.input, 'active'])
    );

    const second = awsBuildEgressContext(envA, context, true, cache);
    expect(allowlist).toHaveBeenCalledTimes(1);
    expect(second.allowlist).toBe(first.allowlist);
    expect(second.identityBinding).toBe(first.identityBinding);

    const retiredContext = { ...context, state: { ...context.state, scm: 'retired' as const } };
    const retiredEgress = awsBuildEgressContext(envA, retiredContext, true, cache);
    expect(allowlist).toHaveBeenCalledTimes(1);
    expect(retiredEgress.identityBinding).toBe(
      JSON.stringify([buildId, 1, 2_000_000, row.input, 'retired'])
    );
    expect(retiredEgress.grants).toEqual([]);

    const changedEnvironment = awsBuildEgressContext(envB, context, true, cache);
    expect(allowlist).toHaveBeenCalledTimes(2);
    expect(changedEnvironment.allowlist).toContain('worker-b.test');
    expect(changedEnvironment.allowlist).not.toContain('worker-a.test');

    const revisedContext = {
      ...context,
      build: { ...context.build, revision: 2, deadline_at: 3_000_000 },
    };
    const revised = awsBuildEgressContext(envB, revisedContext, true, cache);
    expect(allowlist).toHaveBeenCalledTimes(3);
    expect(revised.identityBinding).toBe(
      JSON.stringify([buildId, 2, 3_000_000, row.input, 'active'])
    );

    const changedInput: BuildInputRecord = {
      ...allowlistInput,
      egressPolicy: {
        egressMode: 'allowlist',
        egressAllowlist: ['registry.example.com', 'extra.example.com'],
      },
    };
    const changedRow = { ...row, input: JSON.stringify(changedInput) };
    const changedContext = contextsFor(changedRow).pinned(buildId);
    const changed = awsBuildEgressContext(envB, changedContext, true, cache);
    expect(allowlist).toHaveBeenCalledTimes(4);
    expect(changed.allowlist).toContain('extra.example.com');
    expect(changed.identityBinding).toBe(
      JSON.stringify([buildId, 1, 2_000_000, changedRow.input, 'active'])
    );
  });

  it('expires cached egress derivations and evicts entries past 64 builds', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const allowlist = vi.mocked(EgressPolicy.buildNativeEgressAllowlist);
      allowlist.mockClear();
      const uniqueBuildId = '00000000-0000-4000-8000-000000000900';
      const allowlistInput: BuildInputRecord = {
        ...input,
        egressPolicy: { egressMode: 'allowlist', egressAllowlist: ['registry.example.com'] },
      };
      const row = {
        ...buildRow('preparing'),
        id: uniqueBuildId,
        input: JSON.stringify(allowlistInput),
      };
      const context = contextsFor(row).pinned(uniqueBuildId);
      const envA = { WORKER_URL: 'https://worker-a.test' } as Env;
      const cache = createAwsEgressCache();
      awsBuildEgressContext(envA, context, true, cache);
      awsBuildEgressContext(envA, context, true, cache);
      expect(allowlist).toHaveBeenCalledTimes(1);

      vi.setSystemTime(1_060_000);
      awsBuildEgressContext(envA, context, true, cache);
      expect(allowlist).toHaveBeenCalledTimes(2);

      allowlist.mockClear();
      const base = contextsFor(row).pinned(uniqueBuildId);
      const ids = Array.from(
        { length: 65 },
        (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
      );
      const contexts = ids.map(id => ({
        ...base,
        build: { ...base.build, id },
        allocation: { ...base.allocation, buildId: id, sandboxId: builderSandboxIdForBuild(id) },
      }));
      for (const candidate of contexts) awsBuildEgressContext(envA, candidate, true, cache);
      expect(allowlist).toHaveBeenCalledTimes(65);
      awsBuildEgressContext(envA, contexts[0], true, cache);
      expect(allowlist).toHaveBeenCalledTimes(66);
      awsBuildEgressContext(envA, contexts[2], true, cache);
      expect(allowlist).toHaveBeenCalledTimes(66);
      awsBuildEgressContext(envA, contexts[1], true, cache);
      expect(allowlist).toHaveBeenCalledTimes(67);
      awsBuildEgressContext(envA, contexts[1], true, cache);
      expect(allowlist).toHaveBeenCalledTimes(67);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('createAwsBuildContexts', () => {
  it('treats a build that left preparing as inactive', async () => {
    await expect(contextsFor(buildRow('capturing')).active(buildId)).rejects.toBeInstanceOf(
      BuildInactiveError
    );
  });

  it('reuses the pinned input and refreshes build and provider state after authority', async () => {
    let releaseReference = () => {};
    const referenceGate = new Promise<void>(resolve => {
      releaseReference = resolve;
    });
    const initialRow = buildRow('preparing');
    const inputJson = initialRow.input;
    const refreshedRow = {
      ...initialRow,
      launched_at: 1_234_567,
      provider_state: JSON.stringify({ format: 1, scm: 'retired' }),
    } as BuildRow;
    let row = initialRow;
    const reads = { build: 0, environment: 0, providerState: 0 };
    const reference = vi.fn(async () => {
      await referenceGate;
      row = refreshedRow;
      return input.reference as unknown as EnvironmentReference;
    });
    const parse = vi.spyOn(JSON, 'parse');
    try {
      const contexts = createAwsBuildContexts({
        env: { BYOC_AWS_IDS: input.reference.owner.id } as unknown as Env,
        store: {
          build: () => {
            reads.build += 1;
            return row;
          },
          environment: () => {
            reads.environment += 1;
            return { environmentId, deletedAt: null };
          },
          providerState: () => {
            reads.providerState += 1;
            return parseProviderState(row.provider_state ?? null);
          },
          setProviderState: () => {},
        },
        transaction: write => write(),
        reference,
        actorAccess: async () => 'manage',
        refuse: async () => {},
        now: () => 1_000_000,
      });

      const pending = contexts.active(buildId);
      await vi.waitFor(() => expect(reference).toHaveBeenCalledOnce());
      releaseReference();
      const context = await pending;

      expect(context.build).toBe(refreshedRow);
      expect(context.state).toEqual({ format: 1, scm: 'retired' });
      expect(context.input).toEqual(input);
      expect(reads).toEqual({ build: 2, environment: 2, providerState: 0 });
      expect(parse.mock.calls.filter(([value]) => value === inputJson)).toHaveLength(1);
    } finally {
      parse.mockRestore();
    }
  });

  it('reports an authority verification timeout as retryable', async () => {
    vi.useFakeTimers();
    try {
      const contexts = createAwsBuildContexts({
        env: { BYOC_AWS_IDS: input.reference.owner.id } as unknown as Env,
        store: {
          build: () => buildRow('preparing'),
          environment: () => ({ environmentId, deletedAt: null }),
          providerState: () => undefined,
          setProviderState: () => {},
        },
        transaction: write => write(),
        reference: () => new Promise<null>(() => {}),
        actorAccess: async () => 'manage',
        refuse: async () => {},
        now: () => 1_000_000,
      });
      const active = contexts.active(buildId);
      const rejected = expect(active).rejects.toBeInstanceOf(BuilderRetryableError);
      await vi.advanceTimersByTimeAsync(15_000);
      await rejected;
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses the fetched row, environment, provider state column, and parsed input across local checks', () => {
    const h = mutableContexts();
    const inputParse = vi.spyOn(buildInputRecordSchema, 'parse');
    const targetParse = vi.spyOn(awsEc2BuildTargetSchema, 'safeParse');
    try {
      for (let index = 0; index < 4; index++) {
        const local = h.contexts.local(buildId);
        expect(local.available).toBe(true);
        expect(local.context.input).toEqual(input);
      }
      expect(h.reads).toEqual({ build: 4, environment: 4, providerState: 0 });
      expect(inputParse).toHaveBeenCalledTimes(1);
      expect(targetParse).toHaveBeenCalledTimes(1);
    } finally {
      inputParse.mockRestore();
      targetParse.mockRestore();
    }
  });

  it('expires cached build input after its TTL and evicts entries past 64 builds', () => {
    let current = 1_000_000;
    const h = mutableContexts({ now: () => current });
    const inputParse = vi.spyOn(buildInputRecordSchema, 'parse');
    try {
      h.contexts.local(buildId);
      expect(inputParse).toHaveBeenCalledTimes(1);
      current += 59_999;
      h.contexts.local(buildId);
      expect(inputParse).toHaveBeenCalledTimes(1);
      current += 1;
      h.contexts.local(buildId);
      expect(inputParse).toHaveBeenCalledTimes(2);
    } finally {
      inputParse.mockRestore();
    }

    const ids = Array.from(
      { length: 65 },
      (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    );
    const rows = new Map(ids.map(id => [id, { ...buildRow('preparing'), id }]));
    const readParse = vi.spyOn(buildInputRecordSchema, 'parse');
    try {
      const contexts = createAwsBuildContexts({
        env: { BYOC_AWS_IDS: input.reference.owner.id } as unknown as Env,
        store: {
          build: id => rows.get(id) ?? null,
          environment: () => ({ environmentId, deletedAt: null }),
          providerState: () => undefined,
          setProviderState: () => {},
        },
        transaction: write => write(),
        reference: async () => input.reference as unknown as EnvironmentReference,
        actorAccess: async () => 'manage',
        refuse: async () => {},
        now: () => 1_000_000,
      });
      for (const id of ids) contexts.local(id);
      expect(readParse).toHaveBeenCalledTimes(65);
      contexts.local(ids[0]);
      expect(readParse).toHaveBeenCalledTimes(66);
      contexts.local(ids[2]);
      expect(readParse).toHaveBeenCalledTimes(66);
      contexts.local(ids[1]);
      expect(readParse).toHaveBeenCalledTimes(67);
      contexts.local(ids[1]);
      expect(readParse).toHaveBeenCalledTimes(67);
    } finally {
      readParse.mockRestore();
    }
  });

  it('reparses changed input and rejects malformed provider state and grants', async () => {
    const h = mutableContexts();
    const inputParse = vi.spyOn(buildInputRecordSchema, 'parse');
    try {
      expect(h.contexts.local(buildId).context.input).toEqual(input);
      const changed = { ...input, commands: ['echo changed'] };
      h.setRow({ ...h.getRow(), input: JSON.stringify(changed) });
      expect(h.contexts.local(buildId).context.input).toEqual(changed);
      expect(inputParse).toHaveBeenCalledTimes(2);
    } finally {
      inputParse.mockRestore();
    }

    const malformedState = mutableContexts({
      row: { ...buildRow('preparing'), provider_state: '{not-json' },
    });
    expect(() => malformedState.contexts.local(buildId)).toThrow(BuilderStateInvalidError);

    const malformedGrant = mutableContexts({
      row: {
        ...buildRow('preparing'),
        provider_state: JSON.stringify({ format: 1, scm: { buildId } }),
      },
    });
    expect(() => malformedGrant.contexts.local(buildId)).toThrow(BuilderStateInvalidError);

    const validGrant = await activeBuildGrant();
    const mismatchedGrant = mutableContexts({
      row: {
        ...buildRow('preparing'),
        provider_state: JSON.stringify({
          format: 1,
          scm: { ...validGrant, userId: 'another-user' },
        }),
      },
    });
    expect(() => mismatchedGrant.contexts.local(buildId)).toThrow(BuilderStateInvalidError);
  });

  it('invalidates cached input when admission authority refuses', async () => {
    let deny = true;
    const refuse = vi.fn(async () => {});
    const h = mutableContexts({
      reference: async () => (deny ? null : (input.reference as unknown as EnvironmentReference)),
      refuse,
    });
    const inputParse = vi.spyOn(buildInputRecordSchema, 'parse');
    try {
      expect(h.contexts.local(buildId).available).toBe(true);
      expect(inputParse).toHaveBeenCalledTimes(1);
      await expect(h.contexts.active(buildId)).rejects.toBeInstanceOf(BuildInactiveError);
      expect(refuse).toHaveBeenCalledExactlyOnceWith(buildId, 'environment_deleted');
      deny = false;
      await expect(h.contexts.active(buildId)).resolves.toMatchObject({ input });
      expect(inputParse).toHaveBeenCalledTimes(2);
    } finally {
      inputParse.mockRestore();
    }
  });

  it('revalidates build and environment after authority and rejects retirement or allocation changes', async () => {
    let mode: 'retire' | 'allocation' | 'deleted' = 'retire';
    const h: ReturnType<typeof mutableContexts> = mutableContexts({
      reference: async () => {
        if (mode === 'retire') h.setRow({ ...h.getRow(), state: 'canceled' });
        if (mode === 'allocation')
          h.setRow({ ...h.getRow(), allocation_id: '00000000-0000-4000-8000-000000000098' });
        if (mode === 'deleted') h.setEnvironment({ environmentId, deletedAt: 1 });
        return input.reference as unknown as EnvironmentReference;
      },
    });

    await expect(h.contexts.active(buildId)).rejects.toBeInstanceOf(BuildInactiveError);

    mode = 'allocation';
    h.setRow(buildRow('preparing'));
    h.setEnvironment({ environmentId, deletedAt: null });
    await expect(h.contexts.active(buildId)).rejects.toBeInstanceOf(BuildInactiveError);

    mode = 'deleted';
    h.setRow(buildRow('preparing'));
    h.setEnvironment({ environmentId, deletedAt: null });
    await expect(h.contexts.active(buildId)).rejects.toBeInstanceOf(BuildInactiveError);

    const context = contextsFor(buildRow('preparing')).pinned(buildId);
    const contexts = contextsFor(buildRow('preparing'));
    expect(() =>
      contexts.assertAllocation(context, { ...context.allocation, actorUserId: 'another-user' })
    ).toThrow(BuilderStateInvalidError);
  });
});

const activeProof = { instanceId: 'i-0123456789abcdef0', allocationId };
const publicDownload = {
  target: {
    url: 'https://github.com/cli/cli/releases/download/v2.103.3/gh_2.103.3_linux_amd64.tar.gz',
    method: 'GET' as const,
  },
  authorization: {},
};

async function activeBuildGrant(): Promise<ScmCredentials.BuildScmGrant> {
  const owner = {
    environmentId,
    buildId,
    allocationId,
    sandboxId: builderSandboxIdForBuild(buildId),
    userId: 'user-1',
    orgId: input.reference.owner.id,
  };
  return ScmCredentials.issueBuildScmGrant({
    env: {
      GIT_TOKEN_SERVICE: {
        issueGitHubSessionCapability: vi.fn(async () => ({
          success: true as const,
          capability: 'kgh2.synthetic-build',
          source: 'installation' as const,
          installationId: '123',
          appType: 'standard' as const,
        })),
      },
    } as unknown as Env,
    provider: 'aws-ec2',
    owner,
    outboundContainerId: ScmCredentials.awsBuildOutboundContainerId({
      ...owner,
      provider: 'aws-ec2',
    }),
    members: [
      {
        identity: { platform: 'github', repoFullName: 'acme/widgets' },
        repoFullName: 'acme/widgets',
        leaf: 'widgets',
      },
    ],
    now: 1_000_000,
    deadlineAt: 2_000_000,
  });
}

function managedRequest(scm: ScmCredentials.BuildScmGrant) {
  const header = ['Bearer', scm.scm!.alias].join(' ');
  return {
    target: { url: 'https://github.com/acme/widgets.git/info/refs', method: 'GET' as const },
    authorization: { authorization: header },
  };
}

function activeServices(
  options: {
    now?: () => number;
    reference?: (environmentId: string) => Promise<EnvironmentReference | null>;
    actorAccess?: (
      owner: EnvironmentReference['owner'],
      userId: string
    ) => Promise<EnvironmentActorAccess>;
    refuse?: (buildId: string, reason: BuilderRefusal) => Promise<void>;
    scm?: ScmCredentials.BuildScmGrant;
    setProviderState?: (buildId: string, value: unknown) => void;
  } = {}
) {
  const row = buildRow('preparing');
  const workspace: AwsEc2Workspace = {
    sandboxId: builderSandboxIdForBuild(row.id),
    config: EC2_TEST_CONFIG,
    generation: '66666666-6666-4666-8666-666666666666',
    createdForAllocation: row.allocation_id!,
    phase: 'active',
    instanceId: activeProof.instanceId,
    allocation: { id: row.allocation_id!, startedAt: 1_000_000, granted: true },
  };
  row.provider_state = JSON.stringify({
    format: 1,
    workspace,
    ...(options.scm === undefined ? {} : { scm: options.scm }),
  });
  return createAwsEnvironmentBuildServices({
    env: { BYOC_AWS_IDS: input.reference.owner.id } as unknown as Env,
    store: {
      build: () => row,
      environment: () => ({ environmentId, deletedAt: null }),
      providerState: () => parseProviderState(row.provider_state ?? null),
      setProviderState: options.setProviderState ?? (() => {}),
    },
    transaction: write => write(),
    reference:
      options.reference ?? (async () => input.reference as unknown as EnvironmentReference),
    actorAccess: options.actorAccess ?? (async () => 'manage' as const),
    refuse: options.refuse ?? (async () => {}),
    now: options.now ?? (() => 1_000_000),
  });
}

describe('AWS build admission authority', () => {
  it('refuses a blocked account and stops the build', async () => {
    const actorAccess = vi.fn(async (): Promise<EnvironmentActorAccess> => {
      throw new ContainerAccountBlockedError();
    });
    const refuse = vi.fn(async () => {});
    const services = activeServices({ actorAccess, refuse });

    await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toEqual({
      ok: false,
      status: 403,
      code: 'allocation_unavailable',
    });
    expect(refuse).toHaveBeenCalledExactlyOnceWith(buildId, 'account_blocked');
  });

  it('fails closed when account admission is unavailable without stopping the build', async () => {
    const actorAccess = vi.fn(async (): Promise<EnvironmentActorAccess> => {
      throw new ContainerCapacityUnavailableError();
    });
    const refuse = vi.fn(async () => {});
    const services = activeServices({ actorAccess, refuse });

    await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toEqual({
      ok: false,
      status: 503,
      code: 'egress_unavailable',
    });
    expect(refuse).not.toHaveBeenCalled();
  });

  it('checks PostgreSQL authority concurrently once per admission', async () => {
    let releaseReference = () => {};
    const referenceGate = new Promise<void>(resolve => {
      releaseReference = resolve;
    });
    const reference = vi.fn(async () => {
      await referenceGate;
      return input.reference as unknown as EnvironmentReference;
    });
    const actorAccess = vi.fn(async () => 'manage' as const);
    const services = activeServices({ reference, actorAccess });

    const first = services.admitScm(buildId, activeProof, publicDownload);
    await vi.waitFor(() => {
      expect(reference).toHaveBeenCalledOnce();
      expect(actorAccess).toHaveBeenCalledOnce();
    });

    releaseReference();
    await expect(first).resolves.toEqual({
      ok: true,
      authority: { type: 'unmanaged', exception: 'public-scm-download' },
    });
    expect(reference).toHaveBeenCalledTimes(1);
    expect(actorAccess).toHaveBeenCalledTimes(1);

    await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toMatchObject({
      ok: true,
    });
    expect(reference).toHaveBeenCalledTimes(2);
    expect(actorAccess).toHaveBeenCalledTimes(2);
  });

  it('returns a reference refusal without waiting for actor access', async () => {
    const reference = vi.fn(async () => null);
    const actorAccess = vi.fn(() => new Promise<EnvironmentActorAccess>(() => {}));
    const refuse = vi.fn(async () => {});
    const services = activeServices({ reference, actorAccess, refuse });

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<'stalled'>(resolve => {
      timeout = setTimeout(() => resolve('stalled'), 100);
    });
    let outcome: unknown;
    try {
      outcome = await Promise.race([
        services.admitScm(buildId, activeProof, publicDownload),
        stalled,
      ]);
    } finally {
      clearTimeout(timeout);
    }
    expect(outcome).toEqual({ ok: false, status: 403, code: 'allocation_unavailable' });
    expect(actorAccess).toHaveBeenCalledOnce();
    expect(refuse).toHaveBeenCalledExactlyOnceWith(buildId, 'environment_deleted');
  });

  it('checks authority outside a contended serial admission', async () => {
    const scm = await activeBuildGrant();
    let releaseResolve = () => {};
    resolveBuildScmCredential.mockImplementationOnce(
      input =>
        new Promise(resolve => {
          releaseResolve = () =>
            resolve({ grant: input.grant, credential: input.grant.scm!.capability!.credential });
        })
    );
    let referenceCompleted = 0;
    let accessCompleted = 0;
    const reference = vi.fn(async () => {
      await Promise.resolve();
      referenceCompleted += 1;
      return input.reference as unknown as EnvironmentReference;
    });
    const actorAccess = vi.fn(async () => {
      await Promise.resolve();
      accessCompleted += 1;
      return 'manage' as const;
    });
    const services = activeServices({ reference, actorAccess, scm });

    const first = services.admitScm(buildId, activeProof, managedRequest(scm));
    await vi.waitFor(() => expect(resolveBuildScmCredential).toHaveBeenCalledOnce());
    expect(referenceCompleted).toBe(1);
    expect(accessCompleted).toBe(1);

    const second = services.admitScm(buildId, activeProof, publicDownload);
    await vi.waitFor(() => {
      expect(referenceCompleted).toBe(2);
      expect(accessCompleted).toBe(2);
    });
    releaseResolve();
    await expect(first).resolves.toMatchObject({ ok: true });
    await expect(second).resolves.toEqual({
      ok: true,
      authority: { type: 'unmanaged' },
    });
    // The second admission checked authority while the first held the serial mutex; only the
    // renewed grant's explicit revalidation runs a third lookup inside the serialized section.
    expect(reference).toHaveBeenCalledTimes(3);
    expect(actorAccess).toHaveBeenCalledTimes(3);
  });

  it('revalidates authority inside the serialized admission before persisting a renewal', async () => {
    const scm = await activeBuildGrant();
    let releaseResolve = () => {};
    resolveBuildScmCredential.mockImplementationOnce(
      input =>
        new Promise(resolve => {
          releaseResolve = () =>
            resolve({ grant: input.grant, credential: input.grant.scm!.capability!.credential });
        })
    );
    const reference = vi.fn(async () => input.reference as unknown as EnvironmentReference);
    const actorAccess = vi.fn(async (): Promise<EnvironmentActorAccess> => 'manage');
    const refuse = vi.fn(async () => {});
    const setProviderState = vi.fn();
    const services = activeServices({ reference, actorAccess, refuse, scm, setProviderState });

    const admission = services.admitScm(buildId, activeProof, managedRequest(scm));
    await vi.waitFor(() => expect(resolveBuildScmCredential).toHaveBeenCalledOnce());
    actorAccess.mockResolvedValue('none');
    releaseResolve();

    await expect(admission).resolves.toEqual({
      ok: false,
      status: 403,
      code: 'allocation_unavailable',
    });
    expect(refuse).toHaveBeenCalledExactlyOnceWith(buildId, 'actor_unauthorized');
    expect(setProviderState).not.toHaveBeenCalled();
  });

  it('revalidates with a fresh authority check instead of joining an older in-flight check', async () => {
    const scm = await activeBuildGrant();
    let releaseResolve = () => {};
    resolveBuildScmCredential.mockImplementationOnce(
      input =>
        new Promise(resolve => {
          releaseResolve = () =>
            resolve({ grant: input.grant, credential: input.grant.scm!.capability!.credential });
        })
    );
    let releaseStale = () => {};
    const staleGate = new Promise<void>(resolve => {
      releaseStale = resolve;
    });
    let checks = 0;
    const reference = vi.fn(async () => input.reference as unknown as EnvironmentReference);
    const actorAccess = vi.fn(async (): Promise<EnvironmentActorAccess> => {
      checks += 1;
      if (checks === 1) return 'manage';
      if (checks === 2) {
        await staleGate;
        return 'manage';
      }
      return 'none';
    });
    const refuse = vi.fn(async () => {});
    const setProviderState = vi.fn();
    const services = activeServices({ reference, actorAccess, refuse, scm, setProviderState });

    const admission = services.admitScm(buildId, activeProof, managedRequest(scm));
    await vi.waitFor(() => expect(resolveBuildScmCredential).toHaveBeenCalledOnce());

    // A concurrent request starts an authority check that is still in flight, then the actor is
    // revoked. Releasing the renewal lets the serialized revalidation run against that stale check.
    const stale = services.admitScm(buildId, activeProof, publicDownload);
    await vi.waitFor(() => expect(actorAccess).toHaveBeenCalledTimes(2));
    releaseResolve();

    await expect(admission).resolves.toEqual({
      ok: false,
      status: 403,
      code: 'allocation_unavailable',
    });
    expect(reference).toHaveBeenCalledTimes(3);
    expect(actorAccess).toHaveBeenCalledTimes(3);
    expect(refuse).toHaveBeenCalledExactlyOnceWith(buildId, 'actor_unauthorized');
    expect(setProviderState).not.toHaveBeenCalled();

    releaseStale();
    await expect(stale).resolves.toMatchObject({ ok: true });
  });

  it('passes grantValidated for grants read from validated provider state', async () => {
    const scm = await activeBuildGrant();
    const services = activeServices({ scm });

    await expect(
      services.admitScm(buildId, activeProof, managedRequest(scm))
    ).resolves.toMatchObject({ ok: true });
    expect(resolveBuildScmCredential).toHaveBeenCalledOnce();
    expect(resolveBuildScmCredential.mock.calls[0]?.[0]).toMatchObject({ grantValidated: true });
  });

  it('caches decrypted BYOC configuration within TTL and invalidates failures and explicit clears', async () => {
    let now = 1_000_000;
    const reference = vi.fn(async () => input.reference as unknown as EnvironmentReference);
    const actorAccess = vi.fn(async () => 'manage' as const);
    const services = activeServices({ now: () => now, reference, actorAccess });
    const admit = () => services.admitScm(buildId, activeProof, publicDownload);

    await expect(admit()).resolves.toMatchObject({ ok: true });
    expect(resolveByocConfig).toHaveBeenCalledTimes(1);
    await expect(admit()).resolves.toMatchObject({ ok: true });
    expect(resolveByocConfig).toHaveBeenCalledTimes(1);
    expect(reference).toHaveBeenCalledTimes(2);
    expect(actorAccess).toHaveBeenCalledTimes(2);

    now += 15_000;
    await expect(admit()).resolves.toMatchObject({ ok: true });
    expect(resolveByocConfig).toHaveBeenCalledTimes(2);

    services.invalidateByocConfig();
    await expect(admit()).resolves.toMatchObject({ ok: true });
    expect(resolveByocConfig).toHaveBeenCalledTimes(3);

    services.invalidateByocConfig();
    resolveByocConfig.mockRejectedValueOnce(new Error('configuration unavailable'));
    await expect(admit()).resolves.toMatchObject({ ok: false, status: 503 });
    expect(resolveByocConfig).toHaveBeenCalledTimes(4);
    await expect(admit()).resolves.toMatchObject({ ok: true });
    expect(resolveByocConfig).toHaveBeenCalledTimes(5);
  });

  it('deduplicates concurrent BYOC configuration resolutions', async () => {
    let release = (_: typeof EC2_TEST_CONFIG) => {};
    resolveByocConfig.mockReset();
    resolveByocConfig.mockImplementationOnce(
      () =>
        new Promise<typeof EC2_TEST_CONFIG>(resolve => {
          release = resolve;
        })
    );
    const services = activeServices();

    const both = Promise.all([
      services.admitScm(buildId, activeProof, publicDownload),
      services.admitScm(buildId, activeProof, publicDownload),
    ]);
    await vi.waitFor(() => expect(resolveByocConfig).toHaveBeenCalledOnce());
    release(EC2_TEST_CONFIG);
    const results = await both;
    expect(results.every(result => result.ok)).toBe(true);
    expect(resolveByocConfig).toHaveBeenCalledOnce();
  });

  it('does not clear unrelated owners when a build is refused', async () => {
    const cache = createAwsByocConfigurationCache({
      now: () => 0,
      resolve: resolveByocConfig,
    });
    const other = { organizationId: 'org-unrelated', credentialId } as ByocSource;
    try {
      await cache.resolve(other);
      expect(resolveByocConfig).toHaveBeenCalledTimes(1);
      const refuse = vi.fn(async () => {});
      const services = activeServices({ reference: async () => null, refuse });
      await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toEqual({
        ok: false,
        status: 403,
        code: 'allocation_unavailable',
      });
      expect(refuse).toHaveBeenCalledExactlyOnceWith(buildId, 'environment_deleted');

      await cache.resolve(other);
      expect(resolveByocConfig).toHaveBeenCalledTimes(1);
    } finally {
      invalidateAwsEc2BuildTargetRuntimeCache();
    }
  });

  it('invalidates cached input and egress derivations when the build retires, stops, or refuses', async () => {
    const grant = await activeBuildGrant();
    const allowlistInput: BuildInputRecord = {
      ...input,
      egressPolicy: { egressMode: 'allowlist', egressAllowlist: ['registry.example.com'] },
    };
    const row = { ...buildRow('preparing'), input: JSON.stringify(allowlistInput) };
    const workspace: AwsEc2Workspace = {
      sandboxId: builderSandboxIdForBuild(row.id),
      config: EC2_TEST_CONFIG,
      generation: '66666666-6666-4666-8666-666666666666',
      createdForAllocation: row.allocation_id!,
      phase: 'active',
      instanceId: activeProof.instanceId,
      allocation: { id: row.allocation_id!, startedAt: 1_000_000, granted: true },
    };
    row.provider_state = JSON.stringify({ format: 1, workspace, scm: grant });
    const inputParse = vi.spyOn(buildInputRecordSchema, 'parse');
    const allowlist = vi.mocked(EgressPolicy.buildNativeEgressAllowlist);
    allowlist.mockClear();
    const setProviderState = vi.fn((_buildId: string, value: unknown) => {
      row.provider_state = value === undefined ? null : JSON.stringify(value);
    });
    let referenceAvailable = true;
    const refuse = vi.fn(async () => {});
    const services = createAwsEnvironmentBuildServices({
      env: {
        BYOC_AWS_IDS: input.reference.owner.id,
        WORKER_URL: 'https://worker-a.test',
      } as Env,
      store: {
        build: () => row,
        environment: () => ({ environmentId, deletedAt: null }),
        providerState: () => parseProviderState(row.provider_state ?? null),
        setProviderState,
      },
      transaction: write => write(),
      reference: async () =>
        referenceAvailable ? (input.reference as unknown as EnvironmentReference) : null,
      actorAccess: async () => 'manage',
      refuse,
      now: () => 1_000_000,
    });
    try {
      await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toMatchObject({
        ok: true,
      });
      expect(inputParse).toHaveBeenCalledTimes(1);
      expect(allowlist).toHaveBeenCalledTimes(1);

      services.retireScm(buildId);
      await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toMatchObject({
        ok: true,
      });
      expect(inputParse).toHaveBeenCalledTimes(2);
      expect(allowlist).toHaveBeenCalledTimes(2);

      // Stop succeeds without AWS calls once the workspace has been torn down.
      row.provider_state = JSON.stringify({ format: 1, scm: 'retired' });
      const allocation = {
        environmentId,
        buildId,
        allocationId,
        actorUserId: 'user-1',
        owner: input.reference.owner,
        provider: 'aws-ec2' as const,
        sandboxId: builderSandboxIdForBuild(buildId),
        target: awsEc2BuildTargetSchema.parse(input.target),
      };
      const lifecycle = createBuilderLifecycleState({
        read: () => parseProviderState(row.provider_state ?? null),
        write: value => {
          row.provider_state = value === undefined ? null : JSON.stringify(value);
        },
        transaction: write => write(),
      });
      await expect(services.stop(allocation, lifecycle)).resolves.toBe('terminal');
      // The stopped build keeps a workspace for admission to prove its allocation again.
      row.provider_state = JSON.stringify({ format: 1, workspace, scm: 'retired' });
      await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toMatchObject({
        ok: true,
      });
      expect(inputParse).toHaveBeenCalledTimes(3);
      expect(allowlist).toHaveBeenCalledTimes(3);

      referenceAvailable = false;
      await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toEqual({
        ok: false,
        status: 403,
        code: 'allocation_unavailable',
      });
      expect(refuse).toHaveBeenCalledExactlyOnceWith(buildId, 'environment_deleted');

      referenceAvailable = true;
      await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toMatchObject({
        ok: true,
      });
      expect(inputParse).toHaveBeenCalledTimes(4);
      expect(allowlist).toHaveBeenCalledTimes(4);
    } finally {
      inputParse.mockRestore();
    }
  });

  it('expires cached egress derivations against the injected clock', async () => {
    let now = 1_000_000;
    const allowlistInput: BuildInputRecord = {
      ...input,
      egressPolicy: { egressMode: 'allowlist', egressAllowlist: ['registry.example.com'] },
    };
    const row = { ...buildRow('preparing'), input: JSON.stringify(allowlistInput) };
    const workspace: AwsEc2Workspace = {
      sandboxId: builderSandboxIdForBuild(row.id),
      config: EC2_TEST_CONFIG,
      generation: '66666666-6666-4666-8666-666666666666',
      createdForAllocation: row.allocation_id!,
      phase: 'active',
      instanceId: activeProof.instanceId,
      allocation: { id: row.allocation_id!, startedAt: 1_000_000, granted: true },
    };
    row.provider_state = JSON.stringify({ format: 1, workspace });
    const allowlist = vi.mocked(EgressPolicy.buildNativeEgressAllowlist);
    allowlist.mockClear();
    const services = createAwsEnvironmentBuildServices({
      env: {
        BYOC_AWS_IDS: input.reference.owner.id,
        WORKER_URL: 'https://worker-a.test',
      } as Env,
      store: {
        build: () => row,
        environment: () => ({ environmentId, deletedAt: null }),
        providerState: () => parseProviderState(row.provider_state ?? null),
        setProviderState: () => {},
      },
      transaction: write => write(),
      reference: async () => input.reference as unknown as EnvironmentReference,
      actorAccess: async () => 'manage',
      refuse: async () => {},
      now: () => now,
    });

    await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toMatchObject({
      ok: true,
    });
    expect(allowlist).toHaveBeenCalledTimes(1);

    now += 59_999;
    await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toMatchObject({
      ok: true,
    });
    expect(allowlist).toHaveBeenCalledTimes(1);

    now += 1;
    await expect(services.admitScm(buildId, activeProof, publicDownload)).resolves.toMatchObject({
      ok: true,
    });
    expect(allowlist).toHaveBeenCalledTimes(2);
  });
});

describe('createAwsByocConfigurationCache', () => {
  it('bounds entries to 32 and evicts the least recently used source', async () => {
    const resolve = vi.fn(async () => EC2_TEST_CONFIG);
    const cache = createAwsByocConfigurationCache({ now: () => 0, resolve });
    const sources = Array.from(
      { length: 33 },
      (_, index) =>
        ({
          organizationId: `org-${index}`,
          credentialId: `credential-${index}`,
        }) as ByocSource
    );

    for (const source of sources.slice(0, 32)) await cache.resolve(source);
    expect(resolve).toHaveBeenCalledTimes(32);
    await cache.resolve(sources[0]);
    expect(resolve).toHaveBeenCalledTimes(32);
    await cache.resolve(sources[32]);
    expect(resolve).toHaveBeenCalledTimes(33);
    await cache.resolve(sources[0]);
    expect(resolve).toHaveBeenCalledTimes(33);
    await cache.resolve(sources[1]);
    expect(resolve).toHaveBeenCalledTimes(34);
  });

  it('re-resolves cached configuration after the shared build-target cache invalidates the owner', async () => {
    const resolve = vi.fn(async () => EC2_TEST_CONFIG);
    const cache = createAwsByocConfigurationCache({ now: () => 0, resolve });
    const source = { organizationId: 'org-a', credentialId: 'cred-a' } as ByocSource;
    try {
      await cache.resolve(source);
      await cache.resolve(source);
      expect(resolve).toHaveBeenCalledTimes(1);

      invalidateAwsEc2BuildTargetRuntimeCache({ owner: { organizationId: 'org-a' } });
      await cache.resolve(source);
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      invalidateAwsEc2BuildTargetRuntimeCache();
    }
  });

  it('does not reuse or repopulate an in-flight resolution invalidated by the shared cache', async () => {
    const gate = Promise.withResolvers<void>();
    const resolve = vi.fn(async () => {
      await gate.promise;
      return EC2_TEST_CONFIG;
    });
    const cache = createAwsByocConfigurationCache({ now: () => 0, resolve });
    const source = { organizationId: 'org-b', credentialId: 'cred-b' } as ByocSource;
    try {
      const pending = cache.resolve(source);
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
      invalidateAwsEc2BuildTargetRuntimeCache({ owner: { organizationId: 'org-b' } });
      gate.resolve();
      await pending;
      await cache.resolve(source);
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      invalidateAwsEc2BuildTargetRuntimeCache();
    }
  });

  it('keeps unrelated owners cached when a different owner invalidates', async () => {
    const resolve = vi.fn(async () => EC2_TEST_CONFIG);
    const cache = createAwsByocConfigurationCache({ now: () => 0, resolve });
    const source = { organizationId: 'org-a', credentialId: 'cred-a' } as ByocSource;
    const other = { organizationId: 'org-b', credentialId: 'cred-b' } as ByocSource;
    try {
      await cache.resolve(source);
      await cache.resolve(other);
      expect(resolve).toHaveBeenCalledTimes(2);

      cache.invalidate(source);
      await cache.resolve(other);
      expect(resolve).toHaveBeenCalledTimes(2);
      await cache.resolve(source);
      expect(resolve).toHaveBeenCalledTimes(3);
    } finally {
      invalidateAwsEc2BuildTargetRuntimeCache();
    }
  });

  it('does not discard an unrelated in-flight resolution when another owner invalidates', async () => {
    const gate = Promise.withResolvers<void>();
    const resolve = vi.fn(async () => {
      await gate.promise;
      return EC2_TEST_CONFIG;
    });
    const cache = createAwsByocConfigurationCache({ now: () => 0, resolve });
    const source = { organizationId: 'org-a', credentialId: 'cred-a' } as ByocSource;
    const other = { organizationId: 'org-b', credentialId: 'cred-b' } as ByocSource;
    try {
      const pending = cache.resolve(other);
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
      cache.invalidate(source);
      gate.resolve();
      await pending;
      await cache.resolve(other);
      expect(resolve).toHaveBeenCalledTimes(1);
    } finally {
      invalidateAwsEc2BuildTargetRuntimeCache();
    }
  });

  it('retains invalidation epochs across many other owner invalidations', async () => {
    const now = 1_000_000;
    const resolve = vi.fn(async () => EC2_TEST_CONFIG);
    const cache = createAwsByocConfigurationCache({ now: () => now, resolve });
    const source = { organizationId: 'org-stable', credentialId: 'cred-stable' } as ByocSource;
    const invalidated = { organizationId: 'org-evict', credentialId: 'cred-evict' } as ByocSource;
    try {
      await cache.resolve(source);
      await cache.resolve(invalidated);
      invalidateAwsEc2BuildTargetRuntimeCache({ owner: { organizationId: 'org-evict' } }, now);
      await cache.resolve(invalidated);
      expect(resolve).toHaveBeenCalledTimes(3);
      for (let index = 0; index < 128; index++) {
        invalidateAwsEc2BuildTargetRuntimeCache(
          { owner: { organizationId: `org-other-${index}` } },
          now
        );
      }
      await cache.resolve(source);
      await cache.resolve(invalidated);
      expect(resolve).toHaveBeenCalledTimes(3);
    } finally {
      invalidateAwsEc2BuildTargetRuntimeCache();
    }
  });

  it('re-resolves after invalidation epoch retention elapses without serving stale values', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const resolve = vi.fn(async () => EC2_TEST_CONFIG);
    const cache = createAwsByocConfigurationCache({ now: () => now, resolve });
    const source = { organizationId: 'org-aged', credentialId: 'cred-aged' } as ByocSource;
    try {
      await cache.resolve(source);
      invalidateAwsEc2BuildTargetRuntimeCache({ owner: { organizationId: 'org-aged' } });
      now += 15_000;
      await cache.resolve(source);
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      invalidateAwsEc2BuildTargetRuntimeCache();
      nowSpy.mockRestore();
    }
  });

  it('does not reuse an in-flight resolution older than the cache TTL', async () => {
    let now = 1_000_000;
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const resolve = vi.fn(async () => {
      calls++;
      if (calls === 1) await gate.promise;
      return EC2_TEST_CONFIG;
    });
    const cache = createAwsByocConfigurationCache({ now: () => now, resolve });
    const source = { organizationId: 'org-expired', credentialId: 'cred-expired' } as ByocSource;
    try {
      const first = cache.resolve(source);
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
      now += AWS_BYOC_CONFIGURATION_CACHE_TTL_MS;
      await expect(cache.resolve(source)).resolves.toEqual(EC2_TEST_CONFIG);
      expect(resolve).toHaveBeenCalledTimes(2);
      gate.resolve();
      await expect(first).resolves.toEqual(EC2_TEST_CONFIG);
    } finally {
      gate.resolve();
      invalidateAwsEc2BuildTargetRuntimeCache();
    }
  });

  it('does not cache a stale in-flight resolution after its invalidation epoch expires', async () => {
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const gate = Promise.withResolvers<void>();
    const resolve = vi.fn(async () => {
      await gate.promise;
      return EC2_TEST_CONFIG;
    });
    const cache = createAwsByocConfigurationCache({ now: () => now, resolve });
    const source = { organizationId: 'org-slow', credentialId: 'cred-slow' } as ByocSource;
    try {
      const pending = cache.resolve(source);
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
      invalidateAwsEc2BuildTargetRuntimeCache({ owner: { organizationId: 'org-slow' } });
      now += AWS_BYOC_CONFIGURATION_CACHE_TTL_MS;
      gate.resolve();
      await pending;

      await cache.resolve(source);
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve();
      invalidateAwsEc2BuildTargetRuntimeCache();
      nowSpy.mockRestore();
    }
  });
});

describe('AWS build admission refusals', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not stop the build with the late answer of an expired admission', async () => {
    vi.useFakeTimers();
    let answerLate: (access: EnvironmentActorAccess) => void = () => {};
    let stall = true;
    const refuse = vi.fn(async () => {});
    const row = buildRow('preparing');
    const services = createAwsEnvironmentBuildServices({
      env: { BYOC_AWS_IDS: input.reference.owner.id } as unknown as Env,
      store: {
        build: () => row,
        environment: () => ({ environmentId, deletedAt: null }),
        providerState: () => parseProviderState(row.provider_state ?? null),
        setProviderState: () => {},
      },
      transaction: write => write(),
      reference: async () => input.reference as unknown as EnvironmentReference,
      actorAccess: () =>
        stall
          ? new Promise(resolve => {
              answerLate = resolve;
            })
          : Promise.resolve('none'),
      refuse,
      now: () => 1_000_000,
    });
    const proof = activeProof;
    const request = {
      target: { url: 'https://github.com/acme/widgets.git/info/refs', method: 'GET' as const },
      authorization: {},
    };

    const late = services.admitScm(buildId, proof, request).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(15_000);
    await late;
    stall = false;
    answerLate('none');
    await vi.advanceTimersByTimeAsync(0);
    expect(refuse).not.toHaveBeenCalled();

    // The same answer stops the build from the input path and from a current admission.
    await expect(services.input(buildId)).rejects.toBeInstanceOf(BuildInactiveError);
    expect(refuse).toHaveBeenCalledExactlyOnceWith(buildId, 'actor_unauthorized');
    // Only the refusal matters here: the admission then fails its unrelated identity check.
    void services.admitScm(buildId, proof, request).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(refuse.mock.calls.length).toBeGreaterThan(1);
  });
});
