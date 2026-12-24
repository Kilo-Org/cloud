import { z } from 'zod';
import {
  AWS_EC2_INSTANCE_TYPE,
  AWS_EC2_ROOT_VOLUME_GIB,
  AWS_EC2_TAGS,
  awsEc2ImageIdSchema,
  type AwsEc2ByocConfiguration,
  type AwsEc2InstanceType,
} from '@kilocode/worker-utils/aws-ec2';
import type { AwsEc2Image } from '@kilocode/worker-utils/aws-ec2-client';
import {
  awsStackProxyEgress,
  type AwsStackProxyEgressPolicy,
} from '../aws-stack-proxy/egress-grants.js';
import {
  awsEc2Ref,
  createAwsEc2Lifecycle,
  type AwsEc2WorkspaceStorage,
} from '../sandbox-control/aws-ec2-lifecycle.js';
import {
  ProviderCreationError,
  ProviderSnapshotCreationError,
  ProviderStoppedError,
  type ProviderAdapter,
} from '../sandbox-control/provider.js';
import type { SnapshotRestoreRequest } from '../sandbox-control/snapshots.js';
import type { Env } from '../types.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { resolveAwsEc2ByocConfiguration } from './aws-credential-resolver.js';
import { createAwsEc2RuntimeAccess } from './aws-ec2-runtime.js';
import { isApprovedAwsEc2Image } from './aws-ec2-stack.js';
import { ByocAwsProviderError } from './aws-errors.js';
import type { ByocSource } from './owner.js';

const STARTUP_WINDOW_MS = 10 * 60_000;

const AWS_EC2_FILESYSTEM_BASE_PREFIX = 'aws-ec2-image:v1:';

const awsEc2FilesystemBaseFields = z.object({
  connectionId: z.uuid(),
  installation: z.uuid(),
  imageId: awsEc2ImageIdSchema,
});

export type AwsEc2FilesystemBase = z.infer<typeof awsEc2FilesystemBaseFields>;

/** A captured image carries the host image's launcher, so a new host image invalidates it. */
export function awsEc2FilesystemBase(connectionId: string, config: AwsEc2ByocConfiguration) {
  return `${AWS_EC2_FILESYSTEM_BASE_PREFIX}${connectionId}/${config.installation}/${config.imageId}`;
}

export function parseAwsEc2FilesystemBase(baseImage: string): AwsEc2FilesystemBase | undefined {
  if (!baseImage.startsWith(AWS_EC2_FILESYSTEM_BASE_PREFIX)) return undefined;
  const parts = baseImage.slice(AWS_EC2_FILESYSTEM_BASE_PREFIX.length).split('/');
  if (parts.length !== 3) return undefined;
  const [connectionId, installation, imageId] = parts;
  return awsEc2FilesystemBaseFields.safeParse({ connectionId, installation, imageId }).data;
}

function parseRef(ref: string) {
  const [provider, sandboxId, generation, allocationId, extra] = ref.split('/');
  if (provider !== 'aws-ec2' || extra !== undefined) return undefined;
  return z
    .object({ sandboxId: z.string(), generation: z.uuid(), allocationId: z.uuid() })
    .safeParse({ sandboxId, generation, allocationId }).data;
}

export function createByocAwsEc2ProviderAdapter(input: {
  env: Env;
  ctx?: SecretsExecutionContext;
  source: ByocSource;
  sandboxId: string;
  /** The pinned sandbox size. A legacy configuration without one keeps the template default. */
  instanceType?: AwsEc2InstanceType;
  storage: AwsEc2WorkspaceStorage;
  egress: Omit<AwsStackProxyEgressPolicy, 'build'>;
  /**
   * Serializes storage operations across every adapter of one workspace. The
   * adapters are created per allocation and their own locks are not shared.
   */
  serialize?: <T>(run: () => Promise<T>) => Promise<T>;
  /** Bounds one lifecycle operation; the adapter's default is the stop-attempt bound. */
  providerStopAttemptMs?: number;
}): ProviderAdapter {
  const configuration = () => resolveAwsEc2ByocConfiguration(input.env, input.source, input.ctx);
  const runtime = createAwsEc2RuntimeAccess(input.env, input.ctx);
  const instanceType = input.instanceType ?? AWS_EC2_INSTANCE_TYPE;
  const controller = createAwsEc2Lifecycle({
    sandboxId: input.sandboxId,
    storage: input.storage,
    configuration,
    runtime,
    instanceType,
    egress: awsStackProxyEgress(input.env, input.egress),
    ...(input.serialize === undefined ? {} : { serialize: input.serialize }),
    ...(input.providerStopAttemptMs === undefined
      ? {}
      : { operationTimeoutMs: input.providerStopAttemptMs }),
  });
  async function restoreId(
    snapshot: SnapshotRestoreRequest,
    config: AwsEc2ByocConfiguration,
    image: Promise<AwsEc2Image | null> | undefined
  ) {
    if (snapshot.provider !== 'aws-ec2') throw new ProviderSnapshotCreationError('provenance');
    if (snapshot.baseImage !== awsEc2FilesystemBase(input.source.credentialId, config))
      throw new ProviderSnapshotCreationError('image_mismatch');
    const id = awsEc2ImageIdSchema.safeParse(snapshot.snapshotId).data;
    if (!id) throw new ProviderSnapshotCreationError('provenance');
    if (!image) throw new ProviderSnapshotCreationError('provenance');
    const source = await image;
    if (!source || source.state === 'deregistered')
      throw new ProviderSnapshotCreationError('missing');
    if (source.state === 'pending') throw new ProviderSnapshotCreationError('transient');
    if (
      source.state !== 'available' ||
      source.snapshots.length !== 1 ||
      !source.snapshots[0].encrypted ||
      !z.uuid().safeParse(source.tags.get(AWS_EC2_TAGS.generation)).success ||
      !z.uuid().safeParse(source.tags.get(AWS_EC2_TAGS.capture)).success ||
      (snapshot.kind === 'workspace' &&
        snapshot.captureId !== source.tags.get(AWS_EC2_TAGS.capture))
    )
      throw new ProviderSnapshotCreationError('provenance');
    return id;
  }

  return {
    async create(intent) {
      if (!intent.containment?.kilocode || !intent.containment.github)
        throw new ProviderCreationError('invalid_configuration');
      const stored = await configuration();
      const rt = await runtime(stored);
      const snapshot = intent.snapshot;
      const snapshotId =
        snapshot?.provider === 'aws-ec2'
          ? awsEc2ImageIdSchema.safeParse(snapshot.snapshotId).data
          : undefined;
      const verifying = rt.verifyLaunch();
      const retainedRead = controller.read();
      const imageRead =
        snapshotId === undefined ? undefined : rt.ec2.findImage(stored, { id: snapshotId });
      // An earlier failure must not leave a later overlapped rejection unhandled.
      void retainedRead.catch(() => undefined);
      void imageRead?.catch(() => undefined);
      const { config, approvedImages } = await verifying;
      const retained = await retainedRead;
      if (
        retained?.phase === 'retained' &&
        !isApprovedAwsEc2Image(approvedImages, retained.config.imageId)
      )
        throw new ByocAwsProviderError('byoc_aws_not_ready');
      const imageId = snapshot && (await restoreId(snapshot, config, imageRead));
      return { providerRef: await controller.reserve(intent.intentId, imageId, config) };
    },
    async launch(ref, startup, options) {
      return controller.launch(ref, startup, options?.deadlineAt ?? Date.now() + STARTUP_WINDOW_MS);
    },
    reconcileLaunch: ref => controller.reconcileLaunch(ref),
    validateWrapperAdmission: ref => controller.validateAdmission(ref),
    confirmAdmission: ref => controller.confirmAdmission(ref),
    describeRuntime(ref) {
      const parsed = parseRef(ref);
      if (!parsed || parsed.sandboxId !== input.sandboxId) return undefined;
      return {
        provider: 'aws',
        sandboxId: input.sandboxId,
        allocationId: parsed.allocationId,
        instanceType,
        region: 'us-east-1',
      };
    },
    observe: (ref, intent) => controller.observe(ref, intent?.intentId),
    async stop(ref, intent) {
      const workspace = await controller.read();
      if (!workspace || (ref && awsEc2Ref(workspace) !== ref)) return 'terminal';
      const id = ref ? workspace.allocation.id : intent?.intentId;
      if (!id) return 'terminal';
      return (await controller.retireAllocation(id)) === 'ready' ? 'terminal' : 'retryable';
    },
    async ensureLeaseAtLeast(ref) {
      const workspace = await controller.read();
      // An EC2 allocation has no provider lifetime; it lasts while the VM runs with its grant.
      if (
        !workspace ||
        awsEc2Ref(workspace) !== ref ||
        workspace.phase !== 'active' ||
        !workspace.allocation.granted
      )
        throw new ProviderStoppedError();
    },
    async ensureBillingAdmission() {},
    async logs() {
      return '';
    },
    retainedWorkspace: {
      diskSizeGiB: AWS_EC2_ROOT_VOLUME_GIB,
      async available(verifiedRef) {
        if (verifiedRef === undefined) return controller.hasRetainedWorkspace();
        const parsed = parseRef(verifiedRef);
        if (parsed?.sandboxId !== input.sandboxId) throw new ProviderCreationError('stopping');
        return controller.hasRetainedWorkspace(parsed.generation);
      },
      verifyCurrentDisk: ref => controller.verifyCurrentDisk(ref),
      stopVerified: async ref =>
        (await controller.stopVerified(ref)) === 'ready' ? 'terminal' : 'retryable',
      target: () => controller.retainedDisk(),
      destroy: async disk => {
        const result = await controller.destroy(disk);
        return result === 'pending' ? 'retryable' : result;
      },
    },
    environmentSnapshots: { provider: 'aws-ec2', phase: 'create' },
    workspaceSnapshots: {
      provider: 'aws-ec2',
      phase: 'create',
      async compatibleBase(capturedBase) {
        const stored = await configuration();
        const live = await (await runtime(stored)).resolveStack();
        const currentBaseImage = awsEc2FilesystemBase(input.source.credentialId, live);
        return currentBaseImage === capturedBase
          ? { currentBaseImage }
          : { reason: 'image_mismatch' };
      },
    },
  };
}
