import { z } from 'zod';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { awsEc2RequestRejected } from '../byoc/aws-errors.js';
import {
  AWS_EC2_INSTANCE_TYPE,
  AWS_EC2_ROOT_VOLUME_GIB,
  AWS_EC2_TAGS,
  awsEc2ByocConfigurationSchema,
  awsEc2ImageIdSchema,
  awsEc2InstanceIdSchema,
  awsEc2VolumeIdSchema,
  sameAwsEc2StackIdentity,
  type AwsEc2ByocConfiguration,
  type AwsEc2InstanceType,
} from '@kilocode/worker-utils/aws-ec2';
import {
  assertAwsEc2Instance,
  assertAwsEc2Ownership,
  type AwsEc2Client,
  type AwsEc2Instance,
} from '@kilocode/worker-utils/aws-ec2-client';
import type { AwsEc2ObjectStore } from '../agent-sandbox/aws/object-store.js';
import { logger } from '../logger.js';
import { renderAwsLaunchDocument } from './aws-launch-document.js';
import { logControlDiagnostic, type ControlDiagnosticFields } from './diagnostics.js';
import {
  ProviderCreationError,
  ProviderStoppedError,
  type ProviderLaunchResult,
  type ProviderObservation,
  type ProviderStartup,
  type RetainedWorkspaceInstallationCheck,
  type RetainedWorkspaceTeardown,
  type RetainedWorkspaceDestroyResult,
} from './provider.js';

// Bound retries to the interval in which we can rely on the EC2 client token.
const AWS_LAUNCH_RECOVERY_MS = 5 * 60_000;
const AWS_ABSENCE_SETTLE_MS = 60_000;

const allocationSchema = z.object({
  id: z.uuid(),
  startedAt: z.number().int().nonnegative(),
  deadlineAt: z.number().int().positive().optional(),
  document: z.enum(['pending', 'ready', 'revoked']).optional(),
  resumeSubmittedAt: z.number().int().nonnegative().optional(),
  cleanStop: z.boolean().optional(),
  /** The stack proxy holds an egress grant for this allocation; it must be revoked to release. */
  granted: z.literal(true).optional(),
});

const retainedReleaseSchema = z.object({
  installation: z.uuid(),
  rootVolume: awsEc2VolumeIdSchema,
});
export type AwsEc2RetainedRelease = z.infer<typeof retainedReleaseSchema>;

export const awsEc2WorkspaceSchema = z.object({
  sandboxId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
  config: awsEc2ByocConfigurationSchema,
  generation: z.uuid(),
  createdForAllocation: z.uuid(),
  phase: z.enum(['reserved', 'starting', 'active', 'stopping', 'retained', 'destroying']),
  allocation: allocationSchema,
  /** The environment image of this installation. Without one the VM starts from the stack image. */
  imageId: awsEc2ImageIdSchema.optional(),
  instanceId: awsEc2InstanceIdSchema.optional(),
  /** The sandbox's identity at the stack proxy. It stays the same across stop and start. */
  privateIp: z.ipv4().optional(),
  rootVolume: awsEc2VolumeIdSchema.optional(),
  instanceMissingSince: z.number().int().nonnegative().optional(),
  admitted: z.literal(true).optional(),
  submittedAt: z.number().int().nonnegative().optional(),
  /** Backfill-owned teardown restrictions; old records without it keep normal teardown. */
  retainedRelease: retainedReleaseSchema.optional(),
});
export type AwsEc2Workspace = z.infer<typeof awsEc2WorkspaceSchema>;

export type AwsEc2WorkspaceStorage = {
  get(): Promise<unknown>;
  put(record: AwsEc2Workspace): Promise<void>;
  delete(ref: string): Promise<void>;
};

type LifecycleEc2Client = Pick<
  AwsEc2Client,
  | 'describeInstance'
  | 'describeVolume'
  | 'deleteVolume'
  | 'findGeneration'
  | 'generationVolumes'
  | 'runInstance'
  | 'start'
  | 'stop'
  | 'terminate'
>;
type Runtime = {
  ec2: LifecycleEc2Client;
  objects: AwsEc2ObjectStore;
  /** Fail before RunInstances when the stack's permissions do not cover this size. */
  assertTierSupport(instanceType: AwsEc2InstanceType, deadlineAt: number): Promise<void>;
  /** Resolve the current CloudFormation stack configuration from AWS. */
  resolveStack(): Promise<AwsEc2ByocConfiguration>;
  /** Resolve the live CloudFormation stack identity without the short stack cache. */
  resolveLiveStack(): Promise<AwsEc2ByocConfiguration>;
};
type Readiness = 'ready' | 'pending';
type RetainedTargetState =
  | 'stopped_root'
  | 'termination_in_progress'
  | 'instance_absent'
  | 'mismatch'
  | 'unavailable';
type DestroyProgress = {
  terminationRequested?: boolean;
  fence?: 'mismatch' | 'unavailable';
};
type DestroyOptions = {
  progress?: DestroyProgress;
  /** The backfill marker to persist with the first `destroying` write. */
  retainedRelease?: AwsEc2RetainedRelease;
};

const SAFE_ERROR_CLASS = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

function safeErrorClassName(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError';
  const name = error.name === 'Error' ? error.constructor.name : error.name;
  return SAFE_ERROR_CLASS.test(name) ? name : 'UnknownError';
}

function logCheckFailure(
  event: 'aws_ec2_installation_check_failed' | 'aws_ec2_retained_target_check_failed',
  step: string,
  errorCode: 'mismatch' | 'unavailable',
  error: unknown
): void {
  logControlDiagnostic(
    event,
    { step, errorCode, errorClass: safeErrorClassName(error) },
    errorCode === 'unavailable' ? 'warn' : 'info'
  );
}

/**
 * The teardown step a diagnostic names. One value per decision, so a stuck
 * teardown reports the step that waits, not a shared bucket.
 */
type TeardownStep =
  | 'find_instance'
  | 'verify_root'
  | 'stop'
  | 'egress_revoke'
  | 'read_clean_stop'
  | 'delete_launch'
  | 'delete_clean_stop'
  | 'terminate'
  | 'instance_absent'
  | 'list_volumes'
  | 'volume_delete'
  | 'root_volume'
  | 'retain'
  | 'destroy';

/** What one teardown pass observed, beside the workspace identity. */
type TeardownObservation = { vmState?: string; volumeCount?: number };

/** The stack proxy's egress grant for one allocation, keyed by the VM's private address. */
export type AwsEc2Egress = {
  grant(workspace: AwsEc2Workspace & { instanceId: string; privateIp: string }): Promise<void>;
  revoke(workspace: AwsEc2Workspace & { privateIp: string }): Promise<'revoked' | 'pending'>;
};

export function awsEc2Ref(workspace: AwsEc2Workspace): string {
  return `aws-ec2/${workspace.sandboxId}/${workspace.generation}/${workspace.allocation.id}`;
}

export function awsEc2LaunchKey(workspace: AwsEc2Workspace): string {
  return hostObjectKey(workspace, 'launch');
}

function hostObjectKey(workspace: AwsEc2Workspace, kind: 'launch' | 'stopped'): string {
  const { config, instanceId } = workspace;
  if (!instanceId) throw new ProviderCreationError('invalid_configuration');
  const arn = `arn:aws:ec2:${config.region}:${config.roleArn.split(':')[4]}:instance/${instanceId}`;
  return `kilo/${kind}/${arn}/${workspace.allocation.id}.json`;
}

/** A single sandbox DO owns this controller. Serialize all AWS mutations for its workspace. */
export function createAwsEc2Lifecycle(deps: {
  sandboxId: string;
  storage: AwsEc2WorkspaceStorage;
  configuration(): Promise<AwsEc2ByocConfiguration>;
  runtime(config: AwsEc2ByocConfiguration): Promise<Runtime>;
  /** The pinned sandbox size. Omitted keeps the launch template default. */
  instanceType?: AwsEc2InstanceType;
  egress: AwsEc2Egress;
  assertLaunchActive?(): void;
  serialize?<T>(run: () => Promise<T>): Promise<T>;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  const instanceType = deps.instanceType ?? AWS_EC2_INSTANCE_TYPE;
  let pending = Promise.resolve();
  function serialized<T>(run: () => Promise<T>): Promise<T> {
    if (deps.serialize) return deps.serialize(run);
    const result = pending.then(run);
    pending = result.then(
      () => {},
      () => {}
    );
    return result;
  }
  async function read() {
    return awsEc2WorkspaceSchema.optional().parse(await deps.storage.get());
  }
  async function write(workspace: AwsEc2Workspace) {
    await deps.storage.put(workspace);
    return workspace;
  }
  /**
   * One stable line per teardown step transition, addressed by the logical
   * sandbox id because the provider call can run outside the Durable Object log
   * context. It carries no account, instance or volume id. A `coalesce` report
   * writes a changed observation once and counts an unchanged re-drive instead;
   * the discriminator keeps unrelated steps in separate episodes.
   */
  function reportTeardown(input: {
    event: string;
    step: TeardownStep;
    outcome: string;
    workspace: AwsEc2Workspace;
    observation?: TeardownObservation;
    level?: 'info' | 'warn' | 'error';
    coalesce?: string;
    coalesceIgnoredFields?: readonly string[];
    extra?: ControlDiagnosticFields;
  }): void {
    logControlDiagnostic(
      input.event,
      {
        sandboxId: deps.sandboxId,
        generation: input.workspace.generation,
        step: input.step,
        outcome: input.outcome,
        vmState: input.observation?.vmState,
        volumeCount: input.observation?.volumeCount,
        ...input.extra,
      },
      input.level,
      input.coalesce
        ? {
            coalesceIdentity: `${input.event}:${input.coalesce}:${deps.sandboxId}:${input.workspace.generation}`,
            coalesceIgnoredFields: input.coalesceIgnoredFields,
          }
        : undefined
    );
  }
  /** A destroy pass that waits; the step names what it waits for. */
  function pendingStep(
    workspace: AwsEc2Workspace,
    step: TeardownStep,
    observation?: TeardownObservation
  ): 'pending' {
    reportTeardown({
      event: 'aws_ec2_destroy_pending',
      step,
      outcome: 'pending',
      workspace,
      observation,
      coalesce: 'wait',
    });
    return 'pending';
  }
  /** Reports an AWS rejection at the step that made it, then lets it propagate. */
  async function awsStep<T>(
    workspace: AwsEc2Workspace,
    step: TeardownStep,
    run: () => Promise<T>,
    observation?: TeardownObservation
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      // Only an AWS rejection is a teardown error; our own guard failures are not.
      if (error instanceof AwsRequestError)
        reportTeardown({
          event: 'aws_ec2_teardown_error',
          step,
          outcome: 'error',
          workspace,
          observation,
          level: 'error',
          coalesce: `step:${step}`,
          extra: {
            statusCode: error.status === 0 ? undefined : error.status,
            errorCode: error.code,
          },
        });
      throw error;
    }
  }
  async function forRef(ref: string) {
    const current = await read();
    if (!current || awsEc2Ref(current) !== ref) throw new ProviderStoppedError();
    return current;
  }
  /**
   * The workspace's VM, or null. `report` wraps the AWS read only: the
   * ownership guard below it is our own rejection, so a teardown pass reports
   * an AWS failure without mislabeling a foreign VM as one.
   */
  async function findVm(
    workspace: AwsEc2Workspace,
    ec2: LifecycleEc2Client,
    report?: { step: TeardownStep; observation?: TeardownObservation }
  ) {
    const read = () =>
      workspace.instanceId
        ? ec2.describeInstance(workspace.instanceId)
        : ec2.findGeneration(workspace.config, workspace.generation);
    const vm = report
      ? await awsStep(workspace, report.step, read, report.observation)
      : await read();
    if (vm) assertAwsEc2Ownership(vm, workspace.config, workspace.generation);
    return vm;
  }
  /** The VM has exactly one disk: an encrypted root of this generation that it deletes on exit. */
  async function checkedRoot(
    workspace: AwsEc2Workspace,
    vm: AwsEc2Instance,
    ec2: LifecycleEc2Client
  ) {
    const [root, extra] = vm.volumes;
    if (!root) return undefined;
    if (
      extra ||
      root.device !== vm.rootDevice ||
      (workspace.rootVolume && root.id !== workspace.rootVolume)
    )
      throw new ProviderCreationError('invalid_configuration');
    const volume = await ec2.describeVolume(root.id);
    if (!volume) return undefined;
    const attached = volume.attachments[0];
    if (
      !root.deleteOnTermination ||
      !volume.encrypted ||
      volume.tags.get(AWS_EC2_TAGS.generation) !== workspace.generation ||
      volume.tags.get(AWS_EC2_TAGS.installation) !== workspace.config.installation ||
      volume.attachments.length !== 1 ||
      attached.instanceId !== vm.id ||
      attached.device !== root.device ||
      !attached.deleteOnTermination
    )
      throw new ProviderCreationError('invalid_configuration');
    if (volume.state !== 'in-use' || attached.state !== 'attached') return undefined;
    return root.id;
  }
  /** Revoke the grant before a stopped VM is retained or any VM is terminated. */
  async function releaseEgress(workspace: AwsEc2Workspace): Promise<AwsEc2Workspace | undefined> {
    if (!workspace.allocation.granted) return workspace;
    if (!workspace.privateIp) throw new ProviderCreationError('invalid_configuration');
    if ((await deps.egress.revoke({ ...workspace, privateIp: workspace.privateIp })) === 'pending')
      return undefined;
    return write({ ...workspace, allocation: { ...workspace.allocation, granted: undefined } });
  }
  async function withdrawLaunch(workspace: AwsEc2Workspace, objects: AwsEc2ObjectStore) {
    if (workspace.allocation.document === undefined || workspace.allocation.document === 'revoked')
      return workspace;
    await objects.deleteLaunch(awsEc2LaunchKey(workspace));
    return write({ ...workspace, allocation: { ...workspace.allocation, document: 'revoked' } });
  }
  function launchResult(workspace: AwsEc2Workspace): ProviderLaunchResult {
    return { startSource: workspace.imageId ? 'repository' : 'image' };
  }
  async function advanceLaunch(
    workspace: AwsEc2Workspace,
    startup?: { value: ProviderStartup; deadlineAt: number }
  ): Promise<ProviderLaunchResult | undefined> {
    if (workspace.phase === 'active') return launchResult(workspace);
    if (workspace.phase !== 'reserved' && workspace.phase !== 'starting')
      throw new ProviderStoppedError();
    const deadlineAt = workspace.allocation.deadlineAt ?? startup?.deadlineAt;
    if (deadlineAt === undefined || deadlineAt <= now()) return undefined;
    if (workspace.phase === 'reserved') {
      workspace = await write({
        ...workspace,
        phase: 'starting',
        allocation: { ...workspace.allocation, deadlineAt },
      });
    }
    const runtime = await deps.runtime(workspace.config);
    const { ec2, objects } = runtime;
    let vm = await findVm(workspace, ec2);
    if (!vm) {
      if (workspace.instanceId || !startup) return undefined;
      if (
        workspace.submittedAt !== undefined &&
        now() - workspace.submittedAt >= AWS_LAUNCH_RECOVERY_MS
      )
        throw new ProviderCreationError('cleanup_required');
      deps.assertLaunchActive?.();
      if (workspace.submittedAt === undefined) {
        // An older stack allows only the template's size. Check its declared tiers
        // before RunInstances so the failure names the stack update, not an AWS denial.
        if (instanceType !== AWS_EC2_INSTANCE_TYPE)
          await runtime.assertTierSupport(instanceType, deadlineAt);
        workspace = await write({ ...workspace, submittedAt: now() });
      }
      try {
        vm = await ec2.runInstance(
          workspace.config,
          workspace.generation,
          workspace.imageId,
          instanceType
        );
      } catch (error) {
        // AWS rejected the request, so no instance exists. Clear the submission marker so the
        // cleanup of this failed attempt can finish at once, and the bounded create retry starts
        // a fresh sandbox instead of reporting this teardown. A failed write keeps the
        // conservative marker and the original error still reaches the caller.
        if (awsEc2RequestRejected(error))
          await write({ ...workspace, submittedAt: undefined }).catch(writeError => {
            logger
              .withFields({
                logTag: 'aws_ec2_submission_marker_clear_failed',
                provider: 'aws-ec2',
                sandboxId: deps.sandboxId,
                allocationId: workspace.allocation.id,
                errorName: writeError instanceof Error ? writeError.name : 'unknown',
              })
              .warn('AWS EC2 submission marker clear failed');
          });
        throw error;
      }
    }
    if (workspace.instanceId === undefined)
      workspace = await write({ ...workspace, instanceId: vm.id });
    if (vm.state === 'terminated' || vm.state === 'shutting-down') throw new ProviderStoppedError();
    if (vm.state !== 'running' && vm.state !== 'stopped') return undefined;
    assertAwsEc2Instance(
      vm,
      workspace.config,
      workspace.generation,
      workspace.imageId,
      instanceType
    );
    const rootVolume = await checkedRoot(workspace, vm, ec2);
    if (!rootVolume || !vm.privateIp || deadlineAt <= now()) return undefined;
    if (workspace.privateIp && workspace.privateIp !== vm.privateIp)
      throw new ProviderCreationError('invalid_configuration');
    if (!workspace.rootVolume || !workspace.privateIp)
      workspace = await write({ ...workspace, rootVolume, privateIp: vm.privateIp });
    const key = awsEc2LaunchKey(workspace);
    if (workspace.allocation.document === undefined) {
      if (!startup) return undefined;
      workspace = await write({
        ...workspace,
        allocation: { ...workspace.allocation, document: 'pending' },
      });
    }
    if (workspace.allocation.document === 'pending') {
      if (!(await objects.launchExists(key))) {
        if (!startup || deadlineAt <= now()) return undefined;
        // The launch deadline bounds the AWS calls. The host boots after them and can start the
        // workload until the startup command itself expires.
        const startDeadlineAt = startup.value.command.deadlineAt ?? deadlineAt;
        await objects.putLaunch(
          key,
          renderAwsLaunchDocument({
            startup: startup.value,
            providerRef: awsEc2Ref(workspace),
            deadlineAt: startDeadlineAt,
          })
        );
      }
      workspace = await write({
        ...workspace,
        allocation: { ...workspace.allocation, document: 'ready' },
      });
    }
    if (deadlineAt <= now()) return undefined;
    // The VM reads its launch document through the stack proxy, which serves only a granted address.
    if (!workspace.allocation.granted) {
      deps.assertLaunchActive?.();
      await deps.egress.grant({ ...workspace, instanceId: vm.id, privateIp: vm.privateIp });
      workspace = await write({
        ...workspace,
        allocation: { ...workspace.allocation, granted: true },
      });
    }
    if (deadlineAt <= now()) return undefined;
    if (vm.state === 'stopped') {
      deps.assertLaunchActive?.();
      workspace = await write({
        ...workspace,
        allocation: { ...workspace.allocation, resumeSubmittedAt: now() },
      });
      await ec2.start(vm.id);
    }
    await write({ ...workspace, phase: 'active' });
    return launchResult(workspace);
  }

  async function stop(workspace: AwsEc2Workspace, retainedRoot?: string): Promise<Readiness> {
    if (workspace.phase === 'retained') return 'ready';
    if (workspace.phase === 'destroying') return destroy(workspace);
    if (retainedRoot === undefined) workspace = await write({ ...workspace, phase: 'stopping' });
    if (!workspace.instanceId && workspace.submittedAt === undefined) {
      await deps.storage.delete(awsEc2Ref(workspace));
      return 'ready';
    }
    const { ec2, objects } = await deps.runtime(workspace.config);
    const vm = await findVm(workspace, ec2, { step: 'find_instance' });
    if (!vm) {
      if (
        !workspace.instanceId &&
        workspace.submittedAt !== undefined &&
        now() - workspace.submittedAt >= AWS_LAUNCH_RECOVERY_MS + AWS_ABSENCE_SETTLE_MS
      )
        return retainedRoot === undefined ? destroy(workspace) : 'pending';
      return 'pending';
    }
    if (retainedRoot !== undefined) {
      if (
        (vm.state !== 'running' && vm.state !== 'stopped') ||
        (await awsStep(workspace, 'verify_root', () => checkedRoot(workspace, vm, ec2), {
          vmState: vm.state,
          volumeCount: vm.volumes.length,
        })) !== retainedRoot
      )
        return 'pending';
      assertAwsEc2Instance(
        vm,
        workspace.config,
        workspace.generation,
        workspace.imageId,
        instanceType
      );
      if (workspace.phase !== 'stopping')
        workspace = await write({ ...workspace, phase: 'stopping' });
    }
    if (!workspace.instanceId) workspace = await write({ ...workspace, instanceId: vm.id });
    const observed = { vmState: vm.state, volumeCount: vm.volumes.length };
    if (vm.state === 'running') {
      if (workspace.allocation.resumeSubmittedAt !== undefined) {
        workspace = await write({
          ...workspace,
          allocation: { ...workspace.allocation, resumeSubmittedAt: undefined },
        });
      }
      await awsStep(workspace, 'stop', () => ec2.stop(vm.id), observed);
    }
    if (vm.state === 'terminated')
      return retainedRoot === undefined ? destroy(workspace) : 'pending';
    if (vm.state !== 'stopped') return 'pending';
    if (
      workspace.allocation.resumeSubmittedAt !== undefined &&
      now() - workspace.allocation.resumeSubmittedAt < AWS_LAUNCH_RECOVERY_MS
    )
      return 'pending';
    // The VM recorded its clean stop through its grant before it powered off.
    const cleanStop = await awsStep(
      workspace,
      'read_clean_stop',
      () => objects.cleanStopExists(hostObjectKey(workspace, 'stopped')),
      observed
    );
    const released = await releaseEgress(workspace);
    if (!released) return 'pending';
    workspace = await awsStep(
      workspace,
      'delete_launch',
      () => withdrawLaunch(released, objects),
      observed
    );
    await write({
      ...workspace,
      phase: 'retained',
      allocation: { ...workspace.allocation, cleanStop },
    });
    reportTeardown({
      event: 'aws_ec2_workspace_retained',
      step: 'retain',
      outcome: 'retained',
      workspace,
      observation: observed,
      extra: { diskSizeGiB: AWS_EC2_ROOT_VOLUME_GIB },
    });
    return 'ready';
  }

  async function destroy(workspace: AwsEc2Workspace, options?: DestroyOptions): Promise<Readiness> {
    const progress = options?.progress;
    const retainedRelease = workspace.retainedRelease ?? options?.retainedRelease;
    workspace = await write(
      retainedRelease === undefined
        ? { ...workspace, phase: 'destroying' }
        : { ...workspace, phase: 'destroying', retainedRelease }
    );
    if (!workspace.instanceId && workspace.submittedAt === undefined) {
      await deps.storage.delete(awsEc2Ref(workspace));
      reportTeardown({
        event: 'aws_ec2_destroy_finished',
        step: 'destroy',
        outcome: 'finished',
        workspace,
        observation: { vmState: 'absent', volumeCount: 0 },
      });
      return 'ready';
    }
    const { ec2, objects } = await deps.runtime(workspace.config);
    if (retainedRelease !== undefined) {
      const live = await classifyRetainedTarget(workspace, ec2, retainedRelease.rootVolume);
      if (live === 'unavailable') {
        if (progress) progress.fence = 'unavailable';
        return 'pending';
      }
      if (live === 'mismatch') {
        await restoreRetainedAfterRefusedBackfill(workspace);
        if (progress) progress.fence = 'mismatch';
        return 'pending';
      }
      const verification = await installationCheck(workspace, retainedRelease.installation);
      if (verification === 'unavailable') {
        if (progress) progress.fence = 'unavailable';
        return 'pending';
      }
      if (verification === 'mismatch' && live === 'stopped_root') {
        await restoreRetainedAfterRefusedBackfill(workspace);
        if (progress) progress.fence = 'mismatch';
        return 'pending';
      }
    }
    // A terminated VM's address can go to the next sandbox, so its grant must end first.
    const released = await releaseEgress(workspace);
    if (!released) return pendingStep(workspace, 'egress_revoke');
    workspace = released;
    const vm = await findVm(workspace, ec2, { step: 'find_instance' });
    if (vm) {
      const vmObserved = { vmState: vm.state, volumeCount: vm.volumes.length };
      if (!workspace.instanceId) workspace = await write({ ...workspace, instanceId: vm.id });
      if (vm.state !== 'terminated') {
        if (vm.state !== 'shutting-down') {
          if (retainedRelease !== undefined) {
            const live = await checkStoppedRoot(workspace, vm, ec2, retainedRelease.rootVolume);
            if (live !== 'stopped_root') {
              if (live === 'mismatch') {
                await restoreRetainedAfterRefusedBackfill(workspace);
              }
              if (progress) progress.fence = live;
              return 'pending';
            }
          }
          await awsStep(workspace, 'terminate', () => ec2.terminate(vm.id), vmObserved);
          if (progress) progress.terminationRequested = true;
          reportTeardown({
            event: 'aws_ec2_terminate_requested',
            step: 'terminate',
            outcome: 'requested',
            workspace,
            observation: vmObserved,
            coalesce: 'requested',
          });
        }
        return pendingStep(workspace, 'terminate', vmObserved);
      }
      reportTeardown({
        event: 'aws_ec2_terminate_observed',
        step: 'terminate',
        outcome: 'observed',
        workspace,
        observation: vmObserved,
        coalesce: 'observed',
      });
    } else if (
      workspace.submittedAt === undefined ||
      now() - workspace.submittedAt < AWS_LAUNCH_RECOVERY_MS + AWS_ABSENCE_SETTLE_MS
    ) {
      return pendingStep(workspace, 'instance_absent', { vmState: 'absent' });
    }
    const observed = { vmState: vm?.state ?? 'absent' };
    await awsStep(workspace, 'delete_launch', () => withdrawLaunch(workspace, objects), observed);
    if (workspace.instanceId)
      await awsStep(
        workspace,
        'delete_clean_stop',
        () => objects.deleteCleanStop(hostObjectKey(workspace, 'stopped')),
        observed
      );
    const volumes = await awsStep(
      workspace,
      'list_volumes',
      () => ec2.generationVolumes(workspace.config, workspace.generation),
      observed
    );
    if (retainedRelease !== undefined) {
      const rootVolumeId = retainedRelease.rootVolume;
      const rootCandidate = volumes.find(volume => volume.id === rootVolumeId);
      if (rootCandidate) {
        if (
          rootCandidate.tags.get(AWS_EC2_TAGS.installation) !== workspace.config.installation ||
          rootCandidate.tags.get(AWS_EC2_TAGS.generation) !== workspace.generation
        )
          throw new ProviderCreationError('invalid_configuration');
        const disk = { ...observed, volumeCount: volumes.length };
        if (rootCandidate.state === 'available' && rootCandidate.attachments.length === 0) {
          await awsStep(workspace, 'volume_delete', () => ec2.deleteVolume(rootCandidate.id), disk);
          reportTeardown({
            event: 'aws_ec2_volume_delete',
            step: 'volume_delete',
            outcome: 'requested',
            workspace,
            observation: disk,
            coalesce: `volume:${rootCandidate.id}`,
            coalesceIgnoredFields: ['vmState', 'volumeCount'],
            extra: { volumeState: rootCandidate.state },
          });
        } else {
          const reason = rootCandidate.attachments.length > 0 ? 'attached' : 'not_available';
          reportTeardown({
            event: 'aws_ec2_volume_delete',
            step: 'volume_delete',
            outcome: 'skipped',
            workspace,
            observation: disk,
            coalesce: `volume:${rootCandidate.id}`,
            coalesceIgnoredFields: ['vmState', 'volumeCount'],
            extra: { reason, volumeState: rootCandidate.state },
          });
        }
        return pendingStep(workspace, 'volume_delete', disk);
      }
    } else if (volumes.length) {
      const disk = { ...observed, volumeCount: volumes.length };
      for (const volume of volumes) {
        if (
          volume.tags.get(AWS_EC2_TAGS.installation) !== workspace.config.installation ||
          volume.tags.get(AWS_EC2_TAGS.generation) !== workspace.generation
        )
          throw new ProviderCreationError('invalid_configuration');
        if (volume.state === 'available' && volume.attachments.length === 0) {
          await awsStep(workspace, 'volume_delete', () => ec2.deleteVolume(volume.id), disk);
          reportTeardown({
            event: 'aws_ec2_volume_delete',
            step: 'volume_delete',
            outcome: 'requested',
            workspace,
            observation: disk,
            coalesce: `volume:${volume.id}`,
            coalesceIgnoredFields: ['vmState', 'volumeCount'],
            extra: { volumeState: volume.state },
          });
        } else {
          // An attached volume outlives the generation; one that is not
          // available is still being deleted or created.
          const reason = volume.attachments.length > 0 ? 'attached' : 'not_available';
          reportTeardown({
            event: 'aws_ec2_volume_delete',
            step: 'volume_delete',
            outcome: 'skipped',
            workspace,
            observation: disk,
            coalesce: `volume:${volume.id}`,
            coalesceIgnoredFields: ['vmState', 'volumeCount'],
            extra: { reason, volumeState: volume.state },
          });
        }
      }
      return pendingStep(workspace, 'volume_delete', disk);
    }
    const rootVolume = retainedRelease?.rootVolume ?? workspace.rootVolume;
    if (
      rootVolume &&
      (await awsStep(workspace, 'root_volume', () => ec2.describeVolume(rootVolume), {
        ...observed,
        volumeCount: 0,
      }))
    )
      return pendingStep(workspace, 'root_volume', { ...observed, volumeCount: 0 });
    await deps.storage.delete(awsEc2Ref(workspace));
    reportTeardown({
      event: 'aws_ec2_destroy_finished',
      step: 'destroy',
      outcome: 'finished',
      workspace,
      observation: { ...observed, volumeCount: 0 },
    });
    return 'ready';
  }

  async function restoreRetainedAfterRefusedBackfill(workspace: AwsEc2Workspace): Promise<void> {
    const restored: AwsEc2Workspace = { ...workspace, phase: 'retained' };
    delete restored.retainedRelease;
    await write(restored);
  }

  async function checkStoppedRoot(
    workspace: AwsEc2Workspace,
    vm: AwsEc2Instance,
    ec2: LifecycleEc2Client,
    expectedRoot: string | undefined = workspace.rootVolume
  ): Promise<'stopped_root' | 'mismatch' | 'unavailable'> {
    if (
      !expectedRoot ||
      workspace.rootVolume !== expectedRoot ||
      !workspace.instanceId ||
      vm.state !== 'stopped'
    )
      return 'mismatch';
    try {
      assertAwsEc2Instance(
        vm,
        workspace.config,
        workspace.generation,
        workspace.imageId,
        instanceType
      );
    } catch (error) {
      const errorCode =
        error instanceof AwsRequestError && error.status === 422 ? 'mismatch' : 'unavailable';
      logCheckFailure(
        'aws_ec2_retained_target_check_failed',
        'instance_verification',
        errorCode,
        error
      );
      return errorCode;
    }
    try {
      const root = await checkedRoot(workspace, vm, ec2);
      return root === expectedRoot ? 'stopped_root' : 'mismatch';
    } catch (error) {
      const errorCode =
        error instanceof ProviderCreationError ||
        (error instanceof AwsRequestError && error.status === 422)
          ? 'mismatch'
          : 'unavailable';
      logCheckFailure('aws_ec2_retained_target_check_failed', 'root_read', errorCode, error);
      return errorCode;
    }
  }

  async function classifyRetainedTarget(
    workspace: AwsEc2Workspace,
    ec2: LifecycleEc2Client,
    expectedRoot: string | undefined
  ): Promise<RetainedTargetState> {
    if (!expectedRoot || workspace.rootVolume !== expectedRoot || !workspace.instanceId) {
      return 'mismatch';
    }
    let vm: AwsEc2Instance | null;
    try {
      vm = await findVm(workspace, ec2);
    } catch (error) {
      const errorCode =
        error instanceof AwsRequestError && error.status === 422 ? 'mismatch' : 'unavailable';
      logCheckFailure('aws_ec2_retained_target_check_failed', 'instance_read', errorCode, error);
      return errorCode;
    }
    if (!vm) return 'instance_absent';
    if (vm.state === 'shutting-down' || vm.state === 'terminated') return 'termination_in_progress';
    return checkStoppedRoot(workspace, vm, ec2, expectedRoot);
  }

  /**
   * The stored workspace stack must carry the requested installation, the saved
   * BYOC connection must describe the same stack, and the live CloudFormation
   * stack must still resolve to that same identity. The live read bypasses the
   * short stack cache. A live lookup failure stays retryable and never falls
   * back to stored records alone.
   */
  async function installationCheck(
    workspace: AwsEc2Workspace,
    installation: string
  ): Promise<RetainedWorkspaceInstallationCheck> {
    if (workspace.config.installation !== installation) return 'mismatch';
    let saved: AwsEc2ByocConfiguration;
    try {
      saved = await deps.configuration();
    } catch (error) {
      logCheckFailure(
        'aws_ec2_installation_check_failed',
        'saved_configuration',
        'unavailable',
        error
      );
      return 'unavailable';
    }
    if (!sameAwsEc2StackIdentity(workspace.config, saved)) return 'mismatch';
    let runtime: Runtime;
    try {
      runtime = await deps.runtime(workspace.config);
    } catch (error) {
      logCheckFailure('aws_ec2_installation_check_failed', 'live_stack', 'unavailable', error);
      return 'unavailable';
    }
    let live: AwsEc2ByocConfiguration;
    try {
      live = await runtime.resolveLiveStack();
    } catch (error) {
      logCheckFailure('aws_ec2_installation_check_failed', 'live_stack', 'unavailable', error);
      return 'unavailable';
    }
    return sameAwsEc2StackIdentity(workspace.config, live) ? 'verified' : 'mismatch';
  }

  /**
   * The live instance must still be the expected stopped workspace with exactly
   * its expected attached root volume. A deterministic drift is a mismatch; an
   * unavailable live read stays unavailable. A previous accepted termination is
   * already in progress and needs cleanup only.
   */
  async function liveRetainedTargetCheck(workspace: AwsEc2Workspace): Promise<RetainedTargetState> {
    if (!workspace.rootVolume || !workspace.instanceId) return 'mismatch';
    let runtime: Runtime;
    try {
      runtime = await deps.runtime(workspace.config);
    } catch (error) {
      logCheckFailure('aws_ec2_retained_target_check_failed', 'runtime', 'unavailable', error);
      return 'unavailable';
    }
    return classifyRetainedTarget(workspace, runtime.ec2, workspace.rootVolume);
  }

  return {
    read,
    captureStopped<T>(ref: string, capture: (workspace: AwsEc2Workspace) => Promise<T>) {
      return serialized(async () => {
        const workspace = await read();
        if (
          !workspace ||
          awsEc2Ref(workspace) !== ref ||
          workspace.phase !== 'retained' ||
          !workspace.allocation.cleanStop
        )
          return undefined;
        const { ec2 } = await deps.runtime(workspace.config);
        const vm = await findVm(workspace, ec2);
        if (vm?.state !== 'stopped' || !(await checkedRoot(workspace, vm, ec2))) return undefined;
        assertAwsEc2Instance(
          vm,
          workspace.config,
          workspace.generation,
          workspace.imageId,
          instanceType
        );
        return capture(workspace);
      });
    },
    verifyCurrentDisk(ref: string) {
      return serialized(async () => {
        const workspace = await read();
        if (
          !workspace?.admitted ||
          !workspace.rootVolume ||
          awsEc2Ref(workspace) !== ref ||
          workspace.phase !== 'active'
        )
          return false;
        const { ec2 } = await deps.runtime(workspace.config);
        const vm = await findVm(workspace, ec2);
        if (vm?.state !== 'running') return false;
        assertAwsEc2Instance(
          vm,
          workspace.config,
          workspace.generation,
          workspace.imageId,
          instanceType
        );
        return (await checkedRoot(workspace, vm, ec2)) !== undefined;
      });
    },
    stopVerified(ref: string) {
      return serialized(async () => {
        const workspace = await read();
        if (
          !workspace?.admitted ||
          !workspace.instanceId ||
          !workspace.rootVolume ||
          awsEc2Ref(workspace) !== ref ||
          (workspace.phase !== 'active' &&
            workspace.phase !== 'stopping' &&
            workspace.phase !== 'retained')
        )
          return 'pending';
        return stop(workspace, workspace.rootVolume);
      });
    },
    hasRetainedWorkspace(verifiedGeneration?: string) {
      return serialized(async () => {
        let workspace = await read();
        if (
          verifiedGeneration !== undefined &&
          (!workspace?.admitted ||
            !workspace.rootVolume ||
            workspace.generation !== verifiedGeneration ||
            workspace.phase !== 'retained')
        )
          throw new ProviderCreationError('stopping');
        if (!workspace) return false;
        if (workspace.phase === 'destroying') {
          if ((await destroy(workspace)) === 'ready') return false;
          throw new ProviderCreationError('stopping');
        }
        if (workspace.phase !== 'retained') throw new ProviderCreationError('stopping');
        const { ec2, objects } = await deps.runtime(workspace.config);
        const vm = await findVm(workspace, ec2);
        if (!vm) {
          const { instanceMissingSince, submittedAt, rootVolume } = workspace;
          if (instanceMissingSince === undefined) {
            await write({ ...workspace, instanceMissingSince: now() });
            throw new ProviderCreationError('stopping');
          }
          if (
            submittedAt === undefined ||
            now() - submittedAt < AWS_LAUNCH_RECOVERY_MS + AWS_ABSENCE_SETTLE_MS ||
            now() - instanceMissingSince < AWS_ABSENCE_SETTLE_MS ||
            (rootVolume && (await ec2.describeVolume(rootVolume))) ||
            (await ec2.generationVolumes(workspace.config, workspace.generation)).length > 0 ||
            (await findVm(workspace, ec2))
          )
            throw new ProviderCreationError('stopping');
          const reaping = workspace;
          const absent = { vmState: 'absent', volumeCount: 0 };
          await awsStep(reaping, 'delete_launch', () => withdrawLaunch(reaping, objects), absent);
          if (reaping.instanceId)
            await awsStep(
              reaping,
              'delete_clean_stop',
              () => objects.deleteCleanStop(hostObjectKey(reaping, 'stopped')),
              absent
            );
          await deps.storage.delete(awsEc2Ref(reaping));
          reportTeardown({
            event: 'aws_ec2_destroy_finished',
            step: 'destroy',
            outcome: 'finished',
            workspace: reaping,
            observation: absent,
          });
          return false;
        }
        if (verifiedGeneration !== undefined && vm.state !== 'stopped')
          throw new ProviderCreationError('stopping');
        if (workspace.instanceMissingSince !== undefined)
          workspace = await write({ ...workspace, instanceMissingSince: undefined });
        if (vm.state === 'terminated') {
          if ((await destroy(workspace)) === 'ready') return false;
          throw new ProviderCreationError('stopping');
        }
        if (vm.state !== 'stopped') throw new ProviderCreationError('stopping');
        assertAwsEc2Instance(
          vm,
          workspace.config,
          workspace.generation,
          workspace.imageId,
          instanceType
        );
        if (!(await checkedRoot(workspace, vm, ec2))) throw new ProviderCreationError('stopping');
        return true;
      });
    },
    async reserve(allocationId: string, imageId?: string, configuration?: AwsEc2ByocConfiguration) {
      return serialized(async () => {
        const current = await read();
        if (
          current?.allocation.id === allocationId &&
          (current.phase === 'starting' ||
            current.phase === 'reserved' ||
            current.phase === 'active')
        )
          return awsEc2Ref(current);
        if (current && current.phase !== 'retained') throw new ProviderCreationError('stopping');
        const config = configuration ?? (await deps.configuration());
        if (current && !sameAwsEc2StackIdentity(config, current.config))
          throw new ProviderCreationError('invalid_configuration');
        const allocation = { id: z.uuid().parse(allocationId), startedAt: now() };
        const workspace = current
          ? { ...current, phase: 'reserved' as const, allocation }
          : {
              config,
              sandboxId: deps.sandboxId,
              createdForAllocation: allocation.id,
              generation: crypto.randomUUID(),
              phase: 'reserved' as const,
              allocation,
              imageId: awsEc2ImageIdSchema.optional().parse(imageId),
            };
        return awsEc2Ref(await write(workspace));
      });
    },
    async launch(ref: string, value: ProviderStartup, deadlineAt: number) {
      while (now() < deadlineAt) {
        const result = await serialized(async () =>
          advanceLaunch(await forRef(ref), { value, deadlineAt })
        );
        if (result) return result;
        await new Promise(resolve =>
          setTimeout(resolve, Math.min(1000, Math.max(0, deadlineAt - now())))
        );
      }
      throw new AwsRequestError(0, 'Ec2StartupTimedOut');
    },
    reconcileLaunch(ref: string) {
      return serialized(async () => advanceLaunch(await forRef(ref)));
    },
    async observe(ref: string | null, allocationId?: string): Promise<ProviderObservation> {
      const workspace = await read();
      if (
        !workspace ||
        (ref ? awsEc2Ref(workspace) !== ref : workspace.allocation.id !== allocationId)
      )
        return { status: 'terminal' };
      const providerRef = awsEc2Ref(workspace);
      if (workspace.phase === 'retained') return { status: 'terminal', providerRef };
      if (workspace.phase !== 'active') return { status: 'unknown', providerRef };
      const vm = await findVm(workspace, (await deps.runtime(workspace.config)).ec2);
      if (vm?.state === 'running') return { status: 'active', providerRef };
      if (vm?.state === 'terminated' || vm?.state === 'shutting-down')
        return { status: 'terminal', providerRef };
      return { status: 'unknown', providerRef };
    },
    async validateAdmission(ref: string) {
      const workspace = await forRef(ref);
      if (workspace.phase !== 'active' || !workspace.instanceId) throw new ProviderStoppedError();
      const vm = await findVm(workspace, (await deps.runtime(workspace.config)).ec2);
      if (!vm || vm.state !== 'running' || !workspace.allocation.granted)
        throw new ProviderStoppedError();
      assertAwsEc2Instance(
        vm,
        workspace.config,
        workspace.generation,
        workspace.imageId,
        instanceType
      );
      const latest = await forRef(ref);
      if (latest.phase !== 'active') throw new ProviderStoppedError();
    },
    confirmAdmission(ref: string) {
      return serialized(async () => {
        let workspace = await forRef(ref);
        if (workspace.phase !== 'active') throw new ProviderStoppedError();
        if (!workspace.admitted) workspace = await write({ ...workspace, admitted: true });
        await withdrawLaunch(workspace, (await deps.runtime(workspace.config)).objects);
      });
    },
    stop(allocationId: string) {
      return serialized(async () => {
        const workspace = await read();
        return workspace?.allocation.id === allocationId ? stop(workspace) : 'ready';
      });
    },
    retireAllocation(allocationId: string) {
      return serialized(async () => {
        const workspace = await read();
        if (!workspace || workspace.allocation.id !== allocationId) return 'ready';
        return workspace.admitted ? stop(workspace) : destroy(workspace);
      });
    },
    retainedDisk() {
      return serialized(async () => {
        const workspace = await read();
        if (!workspace) return undefined;
        return {
          generation: workspace.generation,
          allocationId: workspace.allocation.id,
          createdForAllocation: workspace.createdForAllocation,
          retained: workspace.phase === 'retained',
          installation: workspace.config.installation,
        };
      });
    },
    verifyInstallation(disk: RetainedWorkspaceTeardown & { installation: string }) {
      return serialized(async () => {
        const workspace = await read();
        if (
          !workspace ||
          workspace.generation !== disk.generation ||
          (disk.allocationId !== undefined &&
            (workspace.allocation.id !== disk.allocationId ||
              workspace.createdForAllocation !== disk.allocationId)) ||
          (workspace.phase !== 'retained' && workspace.phase !== 'destroying')
        )
          return 'mismatch' as const;
        const verification = await installationCheck(workspace, disk.installation);
        if (verification !== 'verified') return verification;
        if (workspace.phase === 'retained') {
          const live = await liveRetainedTargetCheck(workspace);
          if (live === 'unavailable') return 'unavailable';
          if (live !== 'stopped_root') return 'mismatch';
        }
        return 'verified';
      });
    },
    destroy(disk: RetainedWorkspaceTeardown): Promise<RetainedWorkspaceDestroyResult | 'pending'> {
      return serialized(async () => {
        const workspace = await read();
        // No record means the workspace and its disk are gone.
        if (!workspace) return 'destroyed';
        if (workspace.generation !== disk.generation) return 'refused';
        if (disk.allocationId !== undefined) {
          // A first release may only target a retained disk; a committed
          // teardown continues from `destroying`. A live allocation keeps its disk.
          if (workspace.phase !== 'retained' && workspace.phase !== 'destroying') return 'refused';
          if (workspace.allocation.id !== disk.allocationId) return 'refused';
        }
        let retainedRelease = workspace.retainedRelease;
        if (disk.installation !== undefined) {
          if (
            disk.allocationId === undefined ||
            workspace.createdForAllocation !== disk.allocationId
          )
            return 'refused';
          if (retainedRelease !== undefined) {
            if (retainedRelease.installation !== disk.installation) return 'refused';
          } else {
            if (workspace.rootVolume === undefined) return 'refused';
            retainedRelease = {
              installation: disk.installation,
              rootVolume: workspace.rootVolume,
            };
          }
        }
        if (retainedRelease !== undefined) {
          const progress: DestroyProgress = {};
          const readiness = await destroy(workspace, { progress, retainedRelease });
          if (readiness === 'ready') return 'destroyed';
          if (progress.fence === 'mismatch') return 'refused';
          if (progress.fence === 'unavailable') return 'pending';
          return progress.terminationRequested ? 'accepted' : 'pending';
        }
        return (await destroy(workspace)) === 'ready' ? 'destroyed' : 'pending';
      });
    },
  };
}
