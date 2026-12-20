import { env, reset, runInDurableObject } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialAllocationState } from '../../src/control-plane/sandbox/allocation.js';
import type { SandboxControlV2 } from '../../src/control-plane/sandbox/sandbox-do.js';
import { workspaceDirectory } from '../../src/control-plane/sandbox/workspace-placement.js';
import {
  readWorkspaceScmGrant,
  workspaceScmFrameCredentials,
  writeWorkspaceScmGrant,
} from '../../src/control-plane/sandbox/workspace-scm-grant.js';
import { preflightIsolatedReadOnlyWorkspaceScm } from '../../src/control-plane/sandbox/workspace-scm.js';
import {
  beginWorkspacePrepare,
  recordWorkspacePrepareSpec,
} from '../../src/control-plane/sandbox/workspace-spec.js';
import type { SandboxPrepareSpec } from '../../src/shared/control-plane-protocol.js';
import type { GitTokenService } from '../../src/types.js';
import {
  fakeOutboundContainerId,
  FAKE_SANDBOX_CONTAINERS_NAMESPACE,
} from './helpers/fake-credentials.js';
import { sandboxDb, seedAllocation, setEnv } from './helpers/sandbox-control.js';

const SANDBOX_ID = 'sbx__isolated_workspace_scm';
const WORKSPACE_UUID = '11111111-1111-4111-8111-111111111111';
const WORKSPACE_ID = `worktree_${WORKSPACE_UUID}` as const;
const OWNER = { userId: 'user-test', orgId: '22222222-2222-4222-8222-222222222222' };
const PIN = { integrationId: '33333333-3333-4333-8333-333333333333', repositoryId: 1729 };
const REPO = 'acme/widgets';
const CLONE_URL = `https://github.com/${REPO}.git`;
const OUTBOUND_ID = fakeOutboundContainerId(SANDBOX_ID);
const SANDBOX = (env as unknown as { SANDBOX_CONTROL: DurableObjectNamespace<SandboxControlV2> })
  .SANDBOX_CONTROL;

function credentialBroker() {
  let sequence = 0;
  const success = () => ({
    success: true as const,
    capability: `kgh2.test-${++sequence}`,
    installationId: '1234',
    appType: 'standard' as const,
    accountLogin: 'acme',
    source: 'installation' as const,
    gitAuthor: { name: 'Acme', email: 'acme@example.com' },
  });
  return {
    supportsReadOnlyGitHubSessionCapability: vi.fn(async () => true as const),
    issueGitHubSessionCapability: vi.fn<GitTokenService['issueGitHubSessionCapability']>(
      async params => ({
        ...success(),
        ...(params.readOnly === true
          ? { ...PIN, ownedByOrganizationId: OWNER.orgId, readOnly: true }
          : {}),
      })
    ),
    unmarked: success,
  };
}

async function scopedWorkspace(broker: ReturnType<typeof credentialBroker>) {
  const stub = SANDBOX.getByName(SANDBOX_ID);
  const directory = workspaceDirectory(WORKSPACE_ID, OWNER, null);
  const spec = {
    workspaceId: WORKSPACE_ID,
    sessionId: `workspace_${WORKSPACE_UUID}`,
    directory,
    rootAlias: '/workspace',
    mode: 'repository',
    specRevision: 1,
    attemptId: 'attempt-1',
    git: { url: CLONE_URL, platform: 'github' },
  } satisfies SandboxPrepareSpec;
  await runInDurableObject(stub, instance =>
    instance.adoptWorkspace({
      workspaceId: WORKSPACE_ID,
      contract: 'sandbox_v1',
      origin: 'sandbox-v1',
      spec: {
        mode: 'repository',
        directory,
        owner: OWNER,
        provider: 'kilo-managed',
        providerBinding: { kind: 'cloudflare-containers' },
        allocation: 'cloudflare-containers-standard-3',
        payer: { type: 'org', id: OWNER.orgId },
        placement: { sandboxKind: 'isolated' },
        repositories: [{ fullName: REPO }],
        repositoryPolicy: 'isolated-read-only',
        repositoryAuthority: PIN,
        environment: null,
        environmentSetupCommandCount: 0,
        environmentId: null,
        profileId: null,
        label: null,
        idleTimeoutMs: null,
      },
    })
  );
  const allocation = {
    ...initialAllocationState(),
    kind: 'connected' as const,
    allocationId: 'allocation-1',
    providerRef: 'fixture-provider-ref',
    connectionId: 'conn-1',
    wrapperId: 'wr-1',
    lastFrameAt: Date.now(),
    lastActivityAt: Date.now(),
  };
  const deadlineAt = Date.now() + 10_000;
  await runInDurableObject(stub, async (instance, state) => {
    setEnv(instance, {
      GIT_TOKEN_SERVICE: broker,
      SANDBOX_CONTAINERS: FAKE_SANDBOX_CONTAINERS_NAMESPACE,
    });
    instance.organizationMembershipFor = async () => true;
    const db = sandboxDb(state);
    seedAllocation(state, allocation);
    beginWorkspacePrepare(db, { allocationGeneration: allocation.allocationId, deadlineAt });
    recordWorkspacePrepareSpec(db, JSON.stringify(spec));
  });
  const issue = (prepareSpec: SandboxPrepareSpec = spec) =>
    runInDurableObject(stub, async (instance, state) => {
      const result = await instance['owners'].workspaceScm.issueForPrepare({
        spec: prepareSpec,
        workspaceId: WORKSPACE_ID,
        allocationId: allocation.allocationId,
        deadlineAt,
      });
      if ('grant' in result && result.grant !== null)
        writeWorkspaceScmGrant(sandboxDb(state), result.grant);
      return result;
    });
  return { stub, spec, issue, allocation };
}

afterEach(async () => reset());

describe('isolated read-only workspace SCM', () => {
  const preflightInput = { organizationId: OWNER.orgId, userId: OWNER.userId, repository: REPO };

  it('returns only the attested IDs from a probe bound to an inert outbound identity', async () => {
    const broker = credentialBroker();
    const binding = { GIT_TOKEN_SERVICE: broker as unknown as GitTokenService };
    await expect(preflightIsolatedReadOnlyWorkspaceScm(binding, preflightInput)).resolves.toEqual(
      PIN
    );
    expect(broker.supportsReadOnlyGitHubSessionCapability).toHaveBeenCalledOnce();
    expect(broker.issueGitHubSessionCapability).toHaveBeenCalledWith({
      userId: OWNER.userId,
      orgId: OWNER.orgId,
      githubRepo: REPO,
      outboundContainerId: expect.stringMatching(/^preflight-[\da-f-]+$/),
      readOnly: true,
      accessPurpose: 'workflow',
      allowUserAuthorization: false,
    });
    await expect(
      preflightIsolatedReadOnlyWorkspaceScm(binding, { ...preflightInput, repositoryId: 1730 })
    ).rejects.toThrow('SCM capability issuance is unavailable');
  });

  it('does not issue against a broker missing the read-only readiness RPC', async () => {
    const { issueGitHubSessionCapability } = credentialBroker();
    await expect(
      preflightIsolatedReadOnlyWorkspaceScm(
        { GIT_TOKEN_SERVICE: { issueGitHubSessionCapability } as unknown as GitTokenService },
        preflightInput
      )
    ).rejects.toThrow('SCM capability issuance is unavailable');
    expect(issueGitHubSessionCapability).not.toHaveBeenCalled();
  });

  it('rejects an attested capability for a different organization', async () => {
    const broker = credentialBroker();
    broker.issueGitHubSessionCapability.mockResolvedValueOnce({
      ...broker.unmarked(),
      ...PIN,
      readOnly: true,
      ownedByOrganizationId: 'other-org',
    });
    await expect(
      preflightIsolatedReadOnlyWorkspaceScm(
        { GIT_TOKEN_SERVICE: broker as unknown as GitTokenService },
        preflightInput
      )
    ).rejects.toThrow('SCM capability issuance is unavailable');
  });

  it('issues, renews and refreshes the workspace alias with the same immutable read-only scope', async () => {
    const broker = credentialBroker();
    const { stub, spec, issue, allocation } = await scopedWorkspace(broker);
    const result = await issue();
    if (!('grant' in result) || result.grant === null) throw new Error(JSON.stringify(result));
    const { grant } = result;
    const alias = workspaceScmFrameCredentials(grant, spec).git?.token;
    const first = grant.scm.capability?.credential;
    expect(alias).toMatch(/^kcp\d+\./);
    expect(alias).not.toBe(first);
    expect(grant).toMatchObject({
      repository: {
        readOnly: true,
        expectedIntegrationId: PIN.integrationId,
        githubRepositoryId: PIN.repositoryId,
      },
      scm: { capability: { readOnly: true } },
    });
    if (alias === undefined) throw new Error('Expected the clone alias');
    const redeem = (url = `${CLONE_URL}/info/refs?service=git-upload-pack`) =>
      stub.resolveCredential({
        credential: alias,
        outboundContainerId: OUTBOUND_ID,
        url,
        method: 'GET',
      });
    await expect(redeem()).resolves.toEqual({ credential: first });
    await expect(
      redeem('https://github.com/acme/other.git/info/refs?service=git-upload-pack')
    ).resolves.toBeNull();

    const renewed = await runInDurableObject(stub, async (instance, state) => {
      const db = sandboxDb(state);
      writeWorkspaceScmGrant(db, { ...grant, expiresAt: Date.now() + 60_000 });
      await instance['owners'].workspaceScm.renewDue(allocation);
      const current = readWorkspaceScmGrant(db);
      if (!current?.scm.capability) throw new Error('Expected a renewed capability');
      return { ...current, scm: { ...current.scm, capability: current.scm.capability } };
    });
    expect(renewed.scm.alias).toBe(alias);
    expect(renewed.scm.capability.credential).not.toBe(first);
    await expect(redeem()).resolves.toEqual({ credential: renewed.scm.capability.credential });

    await runInDurableObject(stub, async (_instance, state) => {
      writeWorkspaceScmGrant(sandboxDb(state), {
        ...renewed,
        scm: {
          ...renewed.scm,
          capability: {
            ...renewed.scm.capability,
            issuedAt: Date.now() - 2_000,
            expiresAt: Date.now() - 1_000,
          },
        },
      });
    });
    broker.issueGitHubSessionCapability.mockResolvedValueOnce(broker.unmarked());
    await expect(redeem()).resolves.toBeNull();
    await expect(redeem()).resolves.toEqual({ credential: expect.stringMatching(/^kgh2\./) });
    expect(broker.issueGitHubSessionCapability.mock.calls.map(([params]) => params)).toEqual(
      Array.from({ length: 4 }, () => ({
        userId: OWNER.userId,
        orgId: OWNER.orgId,
        githubRepo: REPO,
        outboundContainerId: OUTBOUND_ID,
        expectedIntegrationId: PIN.integrationId,
        repositoryId: PIN.repositoryId,
        readOnly: true,
        accessPurpose: 'workflow',
        allowUserAuthorization: false,
      }))
    );

    await runInDurableObject(stub, async (_instance, state) => {
      if (renewed.repository.type !== 'github') throw new Error('Expected the GitHub grant');
      writeWorkspaceScmGrant(sandboxDb(state), {
        ...renewed,
        repository: { ...renewed.repository, readOnly: undefined },
        scm: {
          ...renewed.scm,
          capability: {
            ...renewed.scm.capability,
            credential: broker.unmarked().capability,
            readOnly: undefined,
          },
        },
      });
    });
    await expect(redeem()).resolves.toBeNull();
  });

  it('refuses a preparation targeting a different repository without calling the broker', async () => {
    const broker = credentialBroker();
    const { spec, issue } = await scopedWorkspace(broker);
    await expect(
      issue({ ...spec, git: { url: 'https://github.com/acme/other.git' } })
    ).resolves.toEqual({
      failure: {
        code: 'repository_access_denied',
        retryable: false,
        reason: 'invalid_read_only_repository_scope',
      },
    });
    expect(broker.issueGitHubSessionCapability).not.toHaveBeenCalled();
  });
});
