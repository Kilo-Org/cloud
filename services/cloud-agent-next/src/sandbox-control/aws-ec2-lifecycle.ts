import { cloudAgentSandboxIdSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import { awsEc2RequestRejected } from '../byoc/aws-errors.js';
import { awsRoleArnAccountId } from '@kilocode/worker-utils/aws-byoc';
import {
  AWS_EC2_INSTANCE_TYPE,
  AWS_EC2_ROOT_VOLUME_GIB,
  AWS_EC2_TAGS,
  awsEc2ByocConfigurationSchema,
  awsEc2HostObjectKey,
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
  type RetainedWorkspaceTeardown,
  type RetainedWorkspaceDestroyResult,
} from './provider.js';

// Bound retries to the interval in which we can rely on the EC2 client token.
const AWS_LAUNCH_RECOVERY_MS = 5 * 60_000;
const AWS_ABSENCE_SETTLE_MS = 60_000;
const AWS_LAUNCH_POLL_INITIAL_MS = 100;
const AWS_LAUNCH_POLL_MAX_MS = 1000;

const allocationSchema = z.object({
  id: z.uuid(),
  startedAt: z.number().int().nonnegative(),
  deadlineAt: z.number().int().positive().optional(),
  document: z.enum(['pending', 'ready', 'revoked']).optional(),
  resumeSubmittedAt: z.number().int().nonnegative().optional(),
  cleanStop: z.boolean().optional(),
  /** The stopped marker for this allocation was already deleted from object storage. */
  cleanStopDeleted: z.boolean().optional(),
  /** The stack proxy holds an egress grant for this allocation; it must be revoked to release. */
  granted: z.literal(true).optional(),
  /** An egress grant may have been committed at the stack proxy and must be revoked to release. */
  grantPending: z.literal(true).optional(),
});

export const awsEc2WorkspaceSchema = z.object({
  sandboxId: cloudAgentSandboxIdSchema,
  config: awsEc2ByocConfigurationSchema,
  generation: z.uuid(),
  createdForAllocation: z.uuid(),
  phase: z.enum(['reserved', 'starting', 'active', 'stopping', 'retained', 'destroying']),
  allocation: allocationSchema,
  /** An environment image of this installation. Without one the VM starts from the stack image. */
  imageId: awsEc2ImageIdSchema.optional(),
  instanceId: awsEc2InstanceIdSchema.optional(),
  /** The sandbox's identity at the stack proxy. It stays the same across stop and start. */
  privateIp: z.ipv4().optional(),
  rootVolume: awsEc2VolumeIdSchema.optional(),
  instanceMissingSince: z.number().int().nonnegative().optional(),
  admitted: z.literal(true).optional(),
  submittedAt: z.number().int().nonnegative().optional(),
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
};
type RuntimeCache = { promise?: Promise<Runtime> };
type Readiness = 'ready' | 'pending';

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
  const accountId = awsRoleArnAccountId(config.roleArn);
  if (!instanceId || !accountId) throw new ProviderCreationError('invalid_configuration');
  return awsEc2HostObjectKey({
    kind,
    region: config.region,
    accountId,
    instanceId,
    allocationId: workspace.allocation.id,
  });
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
   * Best-effort compensation write whose failure must not replace the error that caused it.
   */
  async function writeCompensating(
    workspace: AwsEc2Workspace,
    logTag: string,
    message: string
  ): Promise<void> {
    try {
      await write(workspace);
    } catch (writeError) {
      logger
        .withFields({
          logTag,
          provider: 'aws-ec2',
          sandboxId: deps.sandboxId,
          allocationId: workspace.allocation.id,
          errorName: writeError instanceof Error ? writeError.name : 'unknown',
        })
        .warn(message);
    }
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
    if (!workspace.allocation.granted && !workspace.allocation.grantPending) return workspace;
    if (!workspace.privateIp) throw new ProviderCreationError('invalid_configuration');
    if ((await deps.egress.revoke({ ...workspace, privateIp: workspace.privateIp })) === 'pending')
      return undefined;
    return write({
      ...workspace,
      allocation: { ...workspace.allocation, granted: undefined, grantPending: undefined },
    });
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
  function runtimeFor(workspace: AwsEc2Workspace, cache?: RuntimeCache): Promise<Runtime> {
    if (!cache) return deps.runtime(workspace.config);
    cache.promise ??= deps.runtime(workspace.config);
    return cache.promise;
  }
  async function advanceLaunch(
    workspace: AwsEc2Workspace,
    startup?: { value: ProviderStartup; deadlineAt: number },
    runtimeCache?: RuntimeCache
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
    const runtime = await runtimeFor(workspace, runtimeCache);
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
          await writeCompensating(
            { ...workspace, submittedAt: undefined },
            'aws_ec2_submission_marker_clear_failed',
            'AWS EC2 submission marker clear failed'
          );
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
    const missingIdentity = !workspace.rootVolume || !workspace.privateIp;
    const pendingDocument = workspace.allocation.document === undefined;
    if (pendingDocument && !startup) {
      if (missingIdentity)
        workspace = await write({ ...workspace, rootVolume, privateIp: vm.privateIp });
      return undefined;
    }
    if (missingIdentity || pendingDocument) {
      workspace = await write({
        ...workspace,
        ...(missingIdentity ? { rootVolume, privateIp: vm.privateIp } : {}),
        ...(pendingDocument
          ? { allocation: { ...workspace.allocation, document: 'pending' as const } }
          : {}),
      });
    }
    const key = awsEc2LaunchKey(workspace);
    let readyNeeded = false;
    if (workspace.allocation.document === 'pending') {
      if (startup) {
        if (deadlineAt <= now()) return undefined;
        // The launch deadline bounds the AWS calls. The host boots after them and can start the
        // workload until the startup command itself expires.
        const startDeadlineAt = startup.value.command.deadlineAt ?? deadlineAt;
        try {
          await objects.putLaunch(
            key,
            renderAwsLaunchDocument({
              startup: startup.value,
              providerRef: awsEc2Ref(workspace),
              deadlineAt: startDeadlineAt,
            })
          );
        } catch (error) {
          // A conditional PUT rejected with 412 means an earlier attempt committed the document.
          if (!(error instanceof AwsRequestError && error.status === 412)) throw error;
        }
      } else if (!(await objects.launchExists(key))) {
        return undefined;
      }
      readyNeeded = true;
    }
    if (deadlineAt <= now()) {
      if (readyNeeded)
        workspace = await write({
          ...workspace,
          allocation: { ...workspace.allocation, document: 'ready' },
        });
      return undefined;
    }
    let grantedThisPass = false;
    // The VM reads its launch document through the stack proxy, which serves only a granted address.
    if (!workspace.allocation.granted) {
      try {
        deps.assertLaunchActive?.();
      } catch (error) {
        if (readyNeeded)
          await writeCompensating(
            {
              ...workspace,
              allocation: { ...workspace.allocation, document: 'ready' },
            },
            'aws_ec2_launch_document_ready_write_failed',
            'AWS EC2 launch document ready write failed'
          );
        throw error;
      }
      const grantPending = !workspace.allocation.grantPending;
      if (readyNeeded) {
        workspace = await write({
          ...workspace,
          allocation: {
            ...workspace.allocation,
            document: 'ready',
            ...(grantPending ? { grantPending: true as const } : {}),
          },
        });
        readyNeeded = false;
      } else if (grantPending) {
        workspace = await write({
          ...workspace,
          allocation: { ...workspace.allocation, grantPending: true },
        });
      }
      await deps.egress.grant({ ...workspace, instanceId: vm.id, privateIp: vm.privateIp });
      grantedThisPass = true;
    } else if (readyNeeded) {
      workspace = await write({
        ...workspace,
        allocation: { ...workspace.allocation, document: 'ready' },
      });
    }
    if (deadlineAt <= now()) {
      if (grantedThisPass)
        workspace = await write({
          ...workspace,
          allocation: { ...workspace.allocation, granted: true, grantPending: undefined },
        });
      return undefined;
    }
    if (vm.state === 'stopped') {
      try {
        deps.assertLaunchActive?.();
      } catch (error) {
        if (grantedThisPass)
          await writeCompensating(
            {
              ...workspace,
              allocation: {
                ...workspace.allocation,
                granted: true as const,
                grantPending: undefined,
              },
            },
            'aws_ec2_launch_grant_commit_failed',
            'AWS EC2 launch egress grant commit failed'
          );
        throw error;
      }
      workspace = await write({
        ...workspace,
        allocation: {
          ...workspace.allocation,
          ...(grantedThisPass ? { granted: true as const, grantPending: undefined } : {}),
          resumeSubmittedAt: now(),
        },
      });
      await ec2.start(vm.id);
      await write({ ...workspace, phase: 'active' });
      return launchResult(workspace);
    }
    await write({
      ...workspace,
      phase: 'active',
      ...(grantedThisPass
        ? {
            allocation: {
              ...workspace.allocation,
              granted: true as const,
              grantPending: undefined,
            },
          }
        : {}),
    });
    return launchResult(workspace);
  }

  async function stop(workspace: AwsEc2Workspace, retainedRoot?: string): Promise<Readiness> {
    if (workspace.phase === 'retained') return 'ready';
    if (workspace.phase === 'destroying') return destroy(workspace);
    if ((workspace.allocation.granted || workspace.allocation.grantPending) && !workspace.privateIp)
      throw new ProviderCreationError('invalid_configuration');
    if (retainedRoot === undefined && workspace.phase !== 'stopping')
      workspace = await write({ ...workspace, phase: 'stopping' });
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
    const stoppedKey = hostObjectKey(workspace, 'stopped');
    const launchDocument = workspace.allocation.document;
    const [cleanStopResult, revokeResult, deleteLaunchResult] = await Promise.allSettled([
      awsStep(workspace, 'read_clean_stop', () => objects.cleanStopExists(stoppedKey), observed),
      (workspace.allocation.granted || workspace.allocation.grantPending) && workspace.privateIp
        ? deps.egress.revoke({ ...workspace, privateIp: workspace.privateIp })
        : Promise.resolve<'revoked'>('revoked'),
      launchDocument !== undefined && launchDocument !== 'revoked'
        ? awsStep(
            workspace,
            'delete_launch',
            () => objects.deleteLaunch(awsEc2LaunchKey(workspace)),
            observed
          )
        : Promise.resolve(),
    ]);
    if (cleanStopResult.status === 'rejected') throw cleanStopResult.reason;
    if (revokeResult.status === 'rejected') throw revokeResult.reason;
    if (deleteLaunchResult.status === 'rejected') throw deleteLaunchResult.reason;
    if (revokeResult.value === 'pending') return 'pending';
    workspace = await write({
      ...workspace,
      phase: 'retained',
      allocation: {
        ...workspace.allocation,
        cleanStop: cleanStopResult.value,
        granted: undefined,
        grantPending: undefined,
        ...(launchDocument !== undefined && launchDocument !== 'revoked'
          ? { document: 'revoked' }
          : {}),
      },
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

  async function destroy(workspace: AwsEc2Workspace): Promise<Readiness> {
    if (workspace.phase !== 'destroying')
      workspace = await write({ ...workspace, phase: 'destroying' });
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
    // A terminated VM's address can go to the next sandbox, so its grant must end first.
    const [releasedResult, vmResult] = await Promise.allSettled([
      releaseEgress(workspace),
      findVm(workspace, ec2, { step: 'find_instance' }),
    ]);
    if (releasedResult.status === 'rejected') throw releasedResult.reason;
    const released = releasedResult.value;
    if (!released) return pendingStep(workspace, 'egress_revoke');
    workspace = released;
    if (vmResult.status === 'rejected') throw vmResult.reason;
    const vm = vmResult.value;
    if (vm) {
      const vmObserved = { vmState: vm.state, volumeCount: vm.volumes.length };
      if (!workspace.instanceId) workspace = await write({ ...workspace, instanceId: vm.id });
      if (vm.state !== 'terminated') {
        if (vm.state !== 'shutting-down') {
          await awsStep(workspace, 'terminate', () => ec2.terminate(vm.id), vmObserved);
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
    const launchDocument = workspace.allocation.document;
    const deleteLaunch = launchDocument !== undefined && launchDocument !== 'revoked';
    const deleteCleanStop = !!workspace.instanceId && !workspace.allocation.cleanStopDeleted;
    const cleanup = await Promise.allSettled([
      deleteLaunch
        ? awsStep(
            workspace,
            'delete_launch',
            () => objects.deleteLaunch(awsEc2LaunchKey(workspace)),
            observed
          )
        : Promise.resolve(),
      deleteCleanStop
        ? awsStep(
            workspace,
            'delete_clean_stop',
            () => objects.deleteCleanStop(hostObjectKey(workspace, 'stopped')),
            observed
          )
        : Promise.resolve(),
    ]);
    for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
    if (deleteLaunch || deleteCleanStop) {
      workspace = await write({
        ...workspace,
        allocation: {
          ...workspace.allocation,
          ...(deleteLaunch ? { document: 'revoked' as const } : {}),
          ...(deleteCleanStop ? { cleanStopDeleted: true } : {}),
        },
      });
    }
    const volumes = await awsStep(
      workspace,
      'list_volumes',
      () => ec2.generationVolumes(workspace.config, workspace.generation),
      observed
    );
    if (volumes.length) {
      const disk = { ...observed, volumeCount: volumes.length };
      for (const volume of volumes) {
        if (
          volume.tags.get(AWS_EC2_TAGS.installation) !== workspace.config.installation ||
          volume.tags.get(AWS_EC2_TAGS.generation) !== workspace.generation
        )
          throw new ProviderCreationError('invalid_configuration');
      }
      const outcomes = await Promise.allSettled(
        volumes.map(async volume => {
          if (volume.state === 'available' && volume.attachments.length === 0)
            await awsStep(workspace, 'volume_delete', () => ec2.deleteVolume(volume.id), disk);
          return volume;
        })
      );
      let failure: unknown;
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          if (failure === undefined) failure = outcome.reason;
          continue;
        }
        const { value: volume } = outcome;
        if (volume.state === 'available' && volume.attachments.length === 0) {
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
      if (failure !== undefined) throw failure;
      return pendingStep(workspace, 'volume_delete', disk);
    }
    const rootVolume = workspace.rootVolume;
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
            now() - instanceMissingSince < AWS_ABSENCE_SETTLE_MS
          )
            throw new ProviderCreationError('stopping');
          const [root, volumes, stillVm] = await Promise.all([
            rootVolume ? ec2.describeVolume(rootVolume) : Promise.resolve(null),
            ec2.generationVolumes(workspace.config, workspace.generation),
            findVm(workspace, ec2),
          ]);
          if (root || volumes.length > 0 || stillVm) throw new ProviderCreationError('stopping');
          const reaping = workspace;
          const absent = { vmState: 'absent', volumeCount: 0 };
          const cleanup = await Promise.allSettled([
            reaping.allocation.document !== undefined && reaping.allocation.document !== 'revoked'
              ? awsStep(reaping, 'delete_launch', () => withdrawLaunch(reaping, objects), absent)
              : Promise.resolve(),
            reaping.instanceId
              ? awsStep(
                  reaping,
                  'delete_clean_stop',
                  () => objects.deleteCleanStop(hostObjectKey(reaping, 'stopped')),
                  absent
                )
              : Promise.resolve(),
          ]);
          for (const result of cleanup) if (result.status === 'rejected') throw result.reason;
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
      const runtime: RuntimeCache = {};
      let delay = AWS_LAUNCH_POLL_INITIAL_MS;
      while (now() < deadlineAt) {
        const result = await serialized(async () =>
          advanceLaunch(await forRef(ref), { value, deadlineAt }, runtime)
        );
        if (result) return result;
        const remaining = Math.max(0, deadlineAt - now());
        if (remaining <= 0) break;
        const jittered = Math.round(delay * (0.5 + Math.random() * 0.5));
        await new Promise(resolve =>
          setTimeout(resolve, Math.min(Math.max(0, jittered), remaining))
        );
        delay = Math.min(AWS_LAUNCH_POLL_MAX_MS, delay * 2);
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
    async retainedDisk() {
      // A single atomic key read, like read(), observe() and validateAdmission():
      // it must not queue behind an in-flight AWS mutation.
      const workspace = await read();
      if (!workspace) return undefined;
      return {
        generation: workspace.generation,
        allocationId: workspace.allocation.id,
        retained: workspace.phase === 'retained',
      };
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
        return (await destroy(workspace)) === 'ready' ? 'destroyed' : 'pending';
      });
    },
  };
}
