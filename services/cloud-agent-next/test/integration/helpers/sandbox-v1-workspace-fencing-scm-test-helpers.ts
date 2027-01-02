import { runInDurableObject } from 'cloudflare:test';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { expect } from 'vitest';
import { awsEc2Ref } from '../../../src/sandbox-control/aws-ec2-lifecycle.js';
import type { AwsEc2Workspace } from '../../../src/sandbox-control/aws-ec2-lifecycle.js';
import { awsEc2WorkspaceStorage } from '../../../src/control-plane/sandbox/aws-ec2-storage.js';
import {
  readWorkspaceScmGrant,
  writeWorkspaceScmGrant,
  type WorkspaceScmGrant,
} from '../../../src/control-plane/sandbox/workspace-scm-grant.js';
import { EC2_TEST_CONFIG } from '../../fixtures/aws-ec2.js';
import { fakeOutboundContainerId } from './fake-credentials.js';
import { waitFor } from '../wait-for.js';
import {
  SANDBOX_ID,
  adoptedStub,
  connect,
  ec2Placement,
  prepareSpec,
  type fakeProvider,
} from '../sandbox-v1-workspace.helpers.js';

export const TARGET = 'https://github.com/o/r.git/info/refs?service=git-upload-pack';
export const INSTANCE_ID = 'i-0123456789abcdef0';
export type Kind = 'kilo-managed' | 'aws-ec2';

/**
 * A ready repository sandbox on `kind` with no chat, admitted through the DO's own SCM
 * admission. On EC2 only the BYOC stack lookup is replaced; the instance record is stored as
 * the EC2 provider stores it.
 */
export async function readySandbox(
  kind: Kind,
  testEnv: Record<string, unknown> = {},
  whilePreparing?: (sandbox: {
    status: () => Promise<string | undefined>;
    admit: (credential: string) => Promise<unknown>;
    alias: string;
    admitted: unknown;
  }) => Promise<void>,
  beforePrepare?: (provider: ReturnType<typeof fakeProvider>) => void
) {
  const { stub, provider } = await adoptedStub(
    {
      mode: 'repository',
      repositories: [{ fullName: 'o/r' }],
      ...(kind === 'aws-ec2' ? ec2Placement : {}),
    },
    testEnv
  );
  beforePrepare?.(provider);
  if (kind === 'aws-ec2')
    await runInDurableObject(stub, async (instance, state) => {
      Reflect.set(instance, 'resolveAwsEc2Configuration', async () => EC2_TEST_CONFIG);
      const storage = awsEc2WorkspaceStorage(state.storage);
      provider.adapter.create = async intent => {
        const workspace: AwsEc2Workspace = {
          sandboxId: SANDBOX_ID,
          config: { ...EC2_TEST_CONFIG },
          generation: crypto.randomUUID(),
          phase: 'active',
          instanceId: INSTANCE_ID,
          createdForAllocation: intent.intentId,
          allocation: { id: intent.intentId, startedAt: Date.now(), granted: true },
        };
        await storage.put(workspace);
        return { providerRef: awsEc2Ref(workspace) };
      };
    });
  await stub.prepareWorkspaceSandbox({
    spec: { ...prepareSpec, mode: 'repository', git: { url: 'https://github.com/o/r' } },
  });
  const { wrapper, allocationId } = await connect(provider);
  await wrapper.hello({ wrapperId: 'wr_scm', allocationId, sandboxV1: true });
  const frame = await wrapper.nextSkipping(['heartbeat_ack', 'sandbox.process.credit']);
  if (frame?.type !== 'sandbox.prepare') throw new Error('Expected sandbox preparation');
  const alias = frame.credentials?.git?.token;
  if (alias === undefined) throw new Error('Expected a workspace alias');
  const admit = (credential: string, elsewhere = false) =>
    kind === 'aws-ec2'
      ? stub.admitAwsScm(
          { instanceId: elsewhere ? 'i-0fffffffffffffff0' : INSTANCE_ID, allocationId },
          {
            target: { url: TARGET, method: 'GET' },
            authorization: { authorization: `Bearer ${credential}` },
          }
        )
      : stub.resolveCredential({
          credential,
          outboundContainerId: elsewhere ? 'oc_other' : fakeOutboundContainerId(SANDBOX_ID),
          url: TARGET,
          method: 'GET',
        });
  const admitted =
    kind === 'aws-ec2'
      ? {
          ok: true,
          authority: {
            type: 'managed',
            provider: 'github',
            // oxlint-disable-next-line typescript/no-unsafe-assignment -- Asymmetric matcher for tests.
            capability: expect.stringMatching(/^kgh2\./),
            outboundContainerId: SANDBOX_ID,
          },
        }
      : // oxlint-disable-next-line typescript/no-unsafe-assignment -- Asymmetric matcher for tests.
        { credential: expect.stringMatching(/^kgh2\./) };
  // The wrapper clones before it answers the preparation, so admission must not wait for ready.
  await whilePreparing?.({
    status: async () => (await stub.getWorkspaceSandboxStatus()).workspace?.desiredState,
    admit,
    alias,
    admitted,
  });
  wrapper.send({
    type: 'sandbox.result',
    requestId: frame.requestId,
    ok: true,
    result: { outcome: 'blank', setupExecuted: false },
  });
  await waitFor(async () =>
    expect((await stub.getWorkspaceSandboxStatus()).workspace?.desiredState).toBe('ready')
  );
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- Asymmetric matcher for tests.
  const refused = kind === 'aws-ec2' ? expect.objectContaining({ ok: false }) : null;
  // oxlint-disable-next-line typescript/no-unsafe-assignment -- Asymmetric matcher for tests.
  return { stub, provider, allocationId, wrapper, alias, admit, admitted, refused };
}

export async function changeGrant(
  stub: Awaited<ReturnType<typeof adoptedStub>>['stub'],
  change: (grant: WorkspaceScmGrant) => WorkspaceScmGrant
) {
  await runInDurableObject(stub, async (_instance, state) => {
    const db = drizzle(state.storage, { logger: false });
    const grant = readWorkspaceScmGrant(db);
    if (grant === null) throw new Error('Expected a workspace grant');
    writeWorkspaceScmGrant(db, change(grant));
  });
}

export const readGrant = (stub: Awaited<ReturnType<typeof adoptedStub>>['stub']) =>
  runInDurableObject(stub, async (_instance, state) =>
    readWorkspaceScmGrant(drizzle(state.storage, { logger: false }))
  );

/** Moves the grant inside the renewal window, as time would. */
export const dueForRenewal = (grant: WorkspaceScmGrant) => ({
  ...grant,
  expiresAt: Date.now() + 60_000,
});

export type Sandbox = Awaited<ReturnType<typeof readySandbox>>;
