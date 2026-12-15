import { describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  AWS_EC2_TAGS,
  awsEc2ByocConfigurationSchema,
  type AwsEc2InstanceType,
} from '@kilocode/worker-utils/aws-ec2';
import type {
  AwsEc2Client,
  AwsEc2Image,
  AwsEc2Instance,
} from '@kilocode/worker-utils/aws-ec2-client';
import {
  awsEc2LaunchKey,
  awsEc2Ref,
  createAwsEc2Lifecycle,
  type AwsEc2Workspace,
} from './aws-ec2-lifecycle.js';
import { createAwsEc2SnapshotCapture, type AwsEc2SnapshotOperation } from './aws-ec2-snapshot.js';
import { ProviderStoppedError } from './provider.js';
import { ProviderLifecycleError } from './provider-failure.js';
import { logger } from '../logger.js';

const config = awsEc2ByocConfigurationSchema.parse({
  region: 'us-east-1',
  roleArn: 'arn:aws:iam::123456789012:role/customer',
  externalId: '00000000000000000000000000000001',
  stackId: 'arn:aws:cloudformation:us-east-1:123456789012:stack/customer/12345678-abcd',
  bucket: 'sandbox-bucket',
  templateVersion: 1,
  subnetId: 'subnet-0123456789abcdef0',
  securityGroupId: 'sg-0123456789abcdef0',
  imageId: 'ami-0123456789abcdef0',
  launchTemplateId: 'lt-0123456789abcdef0',
  launchTemplateVersion: 4,
  installation: '52ba9247-26af-434a-8dd7-ae70cc4cac47',
});
const firstAllocation = '1f9c29e6-4414-45b7-ae8f-2955a3557567';
const nextAllocation = 'a1739729-dee2-44da-84cd-0f942626147c';
const instanceId = 'i-0123456789abcdef0';
const root = { id: 'vol-0123456789abcdef1', device: '/dev/xvda', deleteOnTermination: true };
const environmentImage = 'ami-0fedcba9876543210';
const privateIp = '10.84.1.20';
const startup = { command: { argv: ['start'] }, env: { GRANT: 'synthetic' } };

function fixture(
  assertLaunchActive?: () => void,
  options: {
    instanceType?: AwsEc2InstanceType;
    tierSupported?: boolean;
    serialize?: <T>(run: () => Promise<T>) => Promise<T>;
    beforeGet?: () => Promise<void> | undefined;
    beforePut?: (value: AwsEc2Workspace) => void;
  } = {}
) {
  const events: string[] = [];
  const documents = new Map<string, string>();
  let workspace: AwsEc2Workspace | undefined;
  let vm: AwsEc2Instance | null = null;
  let volumesRemain = false;
  let encrypted = true;
  let now = 1000;
  /** Revokes stay pending while the proxy still holds the grant. */
  let proxyHolds = false;
  const describeVolume = vi.fn<AwsEc2Client['describeVolume']>(async id => {
    if (!vm || !volumesRemain) return null;
    return {
      id,
      encrypted,
      state: 'in-use',
      tags: vm.tags,
      attachments: [{ ...root, instanceId, state: 'attached' }],
    };
  });
  const ec2 = {
    describeInstance: vi.fn(async () => vm),
    findGeneration: vi.fn(async () => vm),
    generationVolumes: vi.fn<AwsEc2Client['generationVolumes']>(async () => {
      const volume = await describeVolume(root.id);
      return volume ? [volume] : [];
    }),
    deleteVolume: vi.fn(async () => {}),
    runInstance: vi.fn(
      async (
        _config: typeof config,
        generation: string,
        imageId?: string,
        instanceType: AwsEc2InstanceType = 'm7i.large'
      ) => {
        events.push('run');
        vm = {
          accountId: '123456789012',
          id: instanceId,
          state: 'running',
          type: instanceType,
          imageId: imageId ?? config.imageId,
          subnetId: config.subnetId,
          rootDevice: root.device,
          privateIp,
          volumes: [root],
          networkInterfaces: [{ id: 'eni-0123456789abcdef0', publicIp: false, hasIpv6: false }],
          publicIp: false,
          securityGroups: [config.securityGroupId],
          profileArn: undefined,
          metadata: {
            endpoint: 'disabled',
            tokens: 'optional',
            hopLimit: '1',
            instanceTags: 'disabled',
          },
          tags: new Map([
            [AWS_EC2_TAGS.installation, config.installation],
            [AWS_EC2_TAGS.generation, generation],
          ]),
        };
        volumesRemain = true;
        return vm;
      }
    ),
    describeVolume,
    start: vi.fn(async () => {
      events.push('start');
      return 'pending' as const;
    }),
    stop: vi.fn(async () => 'stopping' as const),
    terminate: vi.fn(async () => {
      events.push('terminate');
      return 'shutting-down' as const;
    }),
  };
  const egress = {
    grant: vi.fn(async (granted: AwsEc2Workspace & { privateIp: string }) => {
      events.push(`grant:${granted.privateIp}`);
    }),
    revoke: vi.fn(async () => {
      events.push('revoke');
      return proxyHolds ? ('pending' as const) : ('revoked' as const);
    }),
  };
  const objects = {
    putLaunch: vi.fn(async (key: string, body: string) => {
      events.push('upload');
      documents.set(key, body);
    }),
    deleteLaunch: vi.fn(async (key: string) => {
      documents.delete(key);
    }),
    launchExists: vi.fn(async (key: string) => documents.has(key)),
    cleanStopExists: vi.fn(async () => false),
    deleteCleanStop: vi.fn(async () => {}),
  };
  const assertTierSupport = vi.fn(async () => {
    if (options.tierSupported === false)
      throw new ProviderLifecycleError('byoc_aws_stack_outdated');
  });
  let currentConfig = config;
  const deps = {
    sandboxId: 'sbx_test',
    assertLaunchActive,
    storage: {
      get: async () => {
        if (options.beforeGet) await options.beforeGet();
        return workspace;
      },
      put: async (value: AwsEc2Workspace) => {
        options.beforePut?.(value);
        workspace = structuredClone(value);
      },
      delete: async (ref: string) => {
        if (workspace && awsEc2Ref(workspace) === ref) workspace = undefined;
      },
    },
    configuration: async () => currentConfig,
    runtime: async () => ({ ec2, objects, assertTierSupport }),
    ...(options.instanceType === undefined ? {} : { instanceType: options.instanceType }),
    ...(options.serialize === undefined ? {} : { serialize: options.serialize }),
    egress,
    now: () => now,
  };
  return {
    controller: createAwsEc2Lifecycle(deps),
    restartController: () => createAwsEc2Lifecycle(deps),
    workspace: () => awsEc2Workspace(),
    events,
    ec2,
    egress,
    objects,
    documents,
    assertTierSupport,
    advanceTime: (ms: number) => {
      now += ms;
    },
    state(state: AwsEc2Instance['state']) {
      if (!vm) throw new Error('Test VM missing');
      vm.state = state;
    },
    deleteTestVolumes() {
      volumesRemain = false;
    },
    makeUnencrypted() {
      encrypted = false;
    },
    holdGrant(held: boolean) {
      proxyHolds = held;
    },
    setConfig(next: typeof config) {
      currentConfig = next;
    },
  };

  function awsEc2Workspace() {
    if (!workspace) throw new Error('Test workspace missing');
    return workspace;
  }
}

/** A queue shared by every adapter that touches one workspace storage. */
function sharedSerializer() {
  let pending: Promise<unknown> = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const result = pending.then(run);
    pending = result.then(
      () => {},
      () => {}
    );
    return result;
  };
}

describe('EC2 retained workspace lifecycle', () => {
  it('does not submit a builder VM after cancellation during an AWS read', async () => {
    let active = true;
    const f = fixture(() => {
      if (!active) throw new Error('Build cancelled');
    });
    const ref = await f.controller.reserve(firstAllocation);
    f.ec2.findGeneration.mockImplementationOnce(async () => {
      active = false;
      return null;
    });
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toThrow('Build cancelled');
    expect(f.ec2.runInstance).not.toHaveBeenCalled();
    expect(await f.controller.destroy({ generation: f.workspace().generation })).toBe('destroyed');
  });

  it('launches a pinned size and checks tier support before RunInstances', async () => {
    const f = fixture(undefined, { instanceType: 'c7i.xlarge' });
    const ref = await f.controller.reserve(firstAllocation);
    expect(await f.controller.launch(ref, startup, 5000)).toEqual({ startSource: 'image' });
    expect(f.assertTierSupport).toHaveBeenCalledWith('c7i.xlarge', expect.any(Number));
    expect(f.ec2.runInstance).toHaveBeenCalledWith(
      config,
      expect.any(String),
      undefined,
      'c7i.xlarge'
    );
  });

  it('fails before RunInstances when the stack does not declare size tier support', async () => {
    const f = fixture(undefined, { instanceType: 'c7i.xlarge', tierSupported: false });
    const ref = await f.controller.reserve(firstAllocation);
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({
      reason: 'byoc_aws_stack_outdated',
    });
    expect(f.assertTierSupport).toHaveBeenCalledWith('c7i.xlarge', expect.any(Number));
    expect(f.ec2.runInstance).not.toHaveBeenCalled();
  });

  it('keeps a legacy configuration on the template default without reading tier support', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    expect(f.assertTierSupport).not.toHaveBeenCalled();
    expect(f.ec2.runInstance).toHaveBeenCalledWith(
      config,
      expect.any(String),
      undefined,
      'm7i.large'
    );
  });

  it('clears the submission marker when AWS rejects RunInstances, so the retry creates again', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    f.ec2.runInstance.mockRejectedValueOnce(
      new AwsRequestError(503, 'InsufficientInstanceCapacity')
    );
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({
      status: 503,
      code: 'InsufficientInstanceCapacity',
    });
    // A rejection created nothing, so the workspace must not wait out the recovery window for an
    // instance that cannot exist.
    expect(f.workspace().submittedAt).toBeUndefined();
    expect(await f.controller.retireAllocation(firstAllocation)).toBe('ready');
    // The bounded create retry starts a fresh generation instead of reporting 'stopping'.
    const retryRef = await f.controller.reserve(nextAllocation);
    expect(retryRef).not.toBe(ref);
    await expect(f.controller.launch(retryRef, startup, 5000)).resolves.toEqual({
      startSource: 'image',
    });
    expect(f.ec2.runInstance).toHaveBeenCalledTimes(2);
  });

  it('keeps the submission marker when the RunInstances answer was lost', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    f.ec2.runInstance.mockRejectedValueOnce(new AwsRequestError(0, 'TransportError'));
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({
      code: 'TransportError',
    });
    // The request may have created an instance, so the cleanup waits out the recovery window.
    expect(f.workspace().submittedAt).toBeDefined();
    expect(await f.controller.retireAllocation(firstAllocation)).toBe('pending');
  });

  it('logs when clearing the submission marker fails and rethrows the AWS rejection', async () => {
    let failClear = false;
    const fields = vi.spyOn(logger, 'withFields');
    try {
      const f = fixture(undefined, {
        beforePut: () => {
          if (!failClear) return;
          failClear = false;
          throw new Error('storage unavailable');
        },
      });
      const ref = await f.controller.reserve(firstAllocation);
      f.ec2.runInstance.mockImplementationOnce(async () => {
        failClear = true;
        throw new AwsRequestError(503, 'InsufficientInstanceCapacity');
      });
      await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({
        status: 503,
        code: 'InsufficientInstanceCapacity',
      });
      expect(f.workspace().submittedAt).toBeDefined();
      expect(fields).toHaveBeenCalledWith(
        expect.objectContaining({
          logTag: 'aws_ec2_submission_marker_clear_failed',
          provider: 'aws-ec2',
          sandboxId: 'sbx_test',
          allocationId: firstAllocation,
          errorName: 'Error',
        })
      );
    } finally {
      fields.mockRestore();
    }
  });

  it('keeps the submission marker for a proxy 408 or a generic 5xx', async () => {
    for (const error of [
      new AwsRequestError(408, 'RequestTimeout'),
      new AwsRequestError(503, 'InternalError'),
    ]) {
      const f = fixture();
      const ref = await f.controller.reserve(firstAllocation);
      f.ec2.runInstance.mockRejectedValueOnce(error);
      await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({
        status: error.status,
        code: error.code,
      });
      // The request may have reached AWS, so the cleanup waits out the recovery window.
      expect(f.workspace().submittedAt).toBeDefined();
      expect(await f.controller.retireAllocation(firstAllocation)).toBe('pending');
    }
  });

  it('keeps the pinned size for a retained workspace across a controller restart', async () => {
    const f = fixture(undefined, { instanceType: 'c7i.xlarge' });
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stop(firstAllocation)).toBe('ready');
    const controller = f.restartController();
    expect(await controller.hasRetainedWorkspace()).toBe(true);
    const wakeRef = await controller.reserve(nextAllocation);
    await controller.launch(wakeRef, startup, 5000);
    expect(f.ec2.runInstance).toHaveBeenCalledTimes(1);
    expect(f.ec2.start).toHaveBeenCalled();
    expect(await controller.stop(firstAllocation)).toBe('ready');
  });

  it('resumes the retained disk after a confirmed idle stop and issues a fresh launch document', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation, environmentImage);
    expect(await f.controller.launch(ref, startup, 5000)).toEqual({ startSource: 'repository' });
    expect(f.events).toEqual(['run', 'upload', `grant:${privateIp}`]);
    expect(f.ec2.runInstance).toHaveBeenCalledWith(
      config,
      f.workspace().generation,
      environmentImage,
      'm7i.large'
    );
    expect(f.workspace()).toMatchObject({ privateIp, rootVolume: root.id });
    const firstKey = awsEc2LaunchKey(f.workspace());
    const firstLaunch = JSON.parse(f.documents.get(firstKey) ?? 'null');
    expect(firstLaunch.env.PROVIDER_INSTANCE_ID).toBe(ref);
    expect(firstLaunch).not.toHaveProperty('host');
    expect(f.workspace().allocation).not.toHaveProperty('env');
    await f.controller.validateAdmission(ref);
    await f.controller.confirmAdmission(ref);
    expect(await f.controller.verifyCurrentDisk('retired-ref')).toBe(false);
    expect(await f.controller.verifyCurrentDisk(ref)).toBe(true);
    expect(f.documents.has(firstKey)).toBe(false);
    expect(await f.controller.stopVerified(ref)).toBe('pending');
    await expect(f.controller.reserve(nextAllocation)).rejects.toMatchObject({ code: 'stopping' });
    // The VM writes its clean stop through its grant, so the grant outlives the running VM.
    expect(f.egress.revoke).not.toHaveBeenCalled();
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    expect(f.workspace().allocation.granted).toBeUndefined();
    const controller = f.restartController();
    expect(await controller.hasRetainedWorkspace(f.workspace().generation)).toBe(true);
    const wakeRef = await controller.reserve(nextAllocation);
    await controller.launch(wakeRef, startup, 5000);
    expect(f.events).toEqual([
      'run',
      'upload',
      `grant:${privateIp}`,
      'revoke',
      'upload',
      `grant:${privateIp}`,
      'start',
    ]);
    expect(f.workspace().instanceId).toBe(instanceId);
    expect(awsEc2LaunchKey(f.workspace())).not.toBe(firstKey);
    expect(await controller.stop(firstAllocation)).toBe('ready');
    expect(f.workspace().rootVolume).toBe(root.id);
    expect(f.ec2.runInstance).toHaveBeenCalledTimes(1);
    expect(f.ec2.stop).toHaveBeenCalledExactlyOnceWith(instanceId);
    expect(f.ec2.terminate).not.toHaveBeenCalled();
  });

  it('does not retire a verified root when its instance is gone on Wake', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const generation = f.workspace().generation;
    f.state('terminated');
    await expect(f.controller.hasRetainedWorkspace(generation)).rejects.toMatchObject({
      code: 'stopping',
    });
    expect(f.workspace()).toMatchObject({ phase: 'retained', rootVolume: root.id });
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.ec2.deleteVolume).not.toHaveBeenCalled();
    expect(f.ec2.runInstance).toHaveBeenCalledTimes(1);
  });

  it('cannot stop or terminate an unadmitted instance on the verified path', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    expect(await f.controller.verifyCurrentDisk(ref)).toBe(false);
    expect(await f.controller.stopVerified(ref)).toBe('pending');
    expect(f.ec2.stop).not.toHaveBeenCalled();
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.workspace()).toMatchObject({ phase: 'active', rootVolume: root.id });
  });

  it('retains a stopped VM only after the stack proxy drops its grant', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    f.holdGrant(true);
    expect(await f.controller.stop(firstAllocation)).toBe('pending');
    expect(f.workspace()).toMatchObject({ phase: 'stopping', allocation: { granted: true } });
    await expect(f.controller.reserve(nextAllocation)).rejects.toMatchObject({ code: 'stopping' });
    f.holdGrant(false);
    expect(await f.controller.stop(firstAllocation)).toBe('ready');
    expect(f.workspace().phase).toBe('retained');
  });

  it('deletes a failed first boot instead of resuming a disk the wrapper never admitted', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.holdGrant(true);
    expect(await f.controller.retireAllocation(firstAllocation)).toBe('pending');
    // A terminated VM's address can go to another sandbox, so the grant ends first.
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    f.holdGrant(false);
    expect(await f.controller.retireAllocation(firstAllocation)).toBe('pending');
    expect(f.events.slice(-2)).toEqual(['revoke', 'terminate']);
    expect(f.ec2.terminate).toHaveBeenCalledExactlyOnceWith(instanceId);
    expect(f.ec2.stop).not.toHaveBeenCalled();
    f.state('terminated');
    f.deleteTestVolumes();
    expect(await f.controller.retireAllocation(firstAllocation)).toBe('ready');
    expect(await f.controller.hasRetainedWorkspace()).toBe(false);
  });

  it('keeps a stopped workspace through missing instance reads while its disk exists', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    await f.controller.retireAllocation(firstAllocation);
    f.ec2.describeInstance.mockResolvedValueOnce(null);
    await expect(f.controller.hasRetainedWorkspace()).rejects.toMatchObject({ code: 'stopping' });
    f.advanceTime(6 * 60_000);
    f.ec2.describeInstance.mockResolvedValueOnce(null);
    await expect(f.controller.hasRetainedWorkspace()).rejects.toMatchObject({ code: 'stopping' });
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(await f.controller.hasRetainedWorkspace()).toBe(true);
    expect(f.workspace().instanceMissingSince).toBeUndefined();
  });

  it('retires a verified generation after repeated absence of both instance and disk', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const generation = f.workspace().generation;
    f.ec2.describeInstance.mockResolvedValue(null);
    await expect(f.controller.hasRetainedWorkspace(generation)).rejects.toMatchObject({
      code: 'stopping',
    });
    expect(f.workspace().instanceMissingSince).toBeDefined();
    f.advanceTime(6 * 60_000);
    await expect(f.controller.hasRetainedWorkspace(generation)).rejects.toMatchObject({
      code: 'stopping',
    });
    f.deleteTestVolumes();
    expect(await f.controller.hasRetainedWorkspace(generation)).toBe(false);
    expect(await f.controller.hasRetainedWorkspace()).toBe(false);
  });

  it('does not destroy a retained disk on one missing observation', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    await f.controller.retireAllocation(firstAllocation);
    f.ec2.describeVolume.mockResolvedValueOnce(null);
    await expect(f.controller.hasRetainedWorkspace()).rejects.toMatchObject({ code: 'stopping' });
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(await f.controller.hasRetainedWorkspace()).toBe(true);
  });

  it('recovers a committed S3 write after the controller loses the response', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    f.objects.putLaunch.mockImplementationOnce(async (key, body) => {
      f.documents.set(key, body);
      throw new Error('Synthetic transport error');
    });
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toThrow('Synthetic transport');
    expect(f.workspace().allocation.document).toBe('pending');
    expect(f.egress.grant).not.toHaveBeenCalled();
    expect(await f.restartController().reconcileLaunch(ref)).toEqual({ startSource: 'image' });
    expect(f.objects.putLaunch).toHaveBeenCalledTimes(1);
    expect(f.ec2.runInstance).toHaveBeenCalledTimes(1);
  });

  it('lets the host start the workload until the startup command expires', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    const command = { ...startup.command, deadlineAt: 30_000 };
    await f.controller.launch(ref, { ...startup, command }, 5000);
    const launch = JSON.parse(f.documents.get(awsEc2LaunchKey(f.workspace())) ?? 'null');
    expect(launch.deadlineAt).toBe(30_000);
    expect(f.workspace().allocation.deadlineAt).toBe(5000);
  });

  it('replays a completed launch after the coordinator loses its result', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);

    const restarted = f.restartController();
    await expect(restarted.reserve(firstAllocation)).resolves.toBe(ref);
    await expect(restarted.launch(ref, startup, 5000)).resolves.toEqual({ startSource: 'image' });
    await expect(restarted.reserve(nextAllocation)).rejects.toMatchObject({ code: 'stopping' });
    expect(f.events).toEqual(['run', 'upload', `grant:${privateIp}`]);
  });

  it('keeps the destruction fence until the instance and its disks are gone', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    const generation = f.workspace().generation;
    expect(await f.controller.destroy({ generation })).toBe('pending');
    f.state('terminated');
    expect(await f.controller.destroy({ generation })).toBe('pending');
    await expect(f.controller.reserve(nextAllocation)).rejects.toMatchObject({ code: 'stopping' });
    f.deleteTestVolumes();
    expect(await f.controller.destroy({ generation })).toBe('destroyed');
    await f.controller.reserve(nextAllocation);
    expect(f.workspace().generation).not.toBe(generation);
    expect(await f.controller.destroy({ generation })).toBe('refused');
    expect(f.ec2.terminate).toHaveBeenCalledTimes(1);
  });

  it('does not destroy a disk a newer allocation holds in the same generation', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    await expect(f.controller.retainedDisk()).resolves.toEqual({
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      retained: true,
    });

    // A newer allocation reserved the same generation: the old fence must not
    // terminate it. The provider verifies both ids under its own lock.
    expect(
      await f.controller.destroy({
        generation: workspace.generation,
        allocationId: nextAllocation,
      })
    ).toBe('refused');
    expect(f.ec2.terminate).not.toHaveBeenCalled();

    expect(
      await f.controller.destroy({
        generation: workspace.generation,
        allocationId: workspace.allocation.id,
      })
    ).toBe('pending');
    expect(f.ec2.terminate).toHaveBeenCalledTimes(1);
  });

  it('does not tear down a live allocation that holds the retained disk', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const generation = f.workspace().generation;

    // A create retry reserved the retained disk under the same allocation id.
    await f.controller.reserve(firstAllocation);
    expect(f.workspace()).toMatchObject({
      phase: 'reserved',
      allocation: { id: firstAllocation },
    });
    expect(await f.controller.retainedDisk()).toMatchObject({ retained: false });

    // A first release may only target a retained disk.
    expect(await f.controller.destroy({ generation, allocationId: firstAllocation })).toBe(
      'refused'
    );
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.workspace().phase).toBe('reserved');
  });

  it('serializes a teardown with a reserve from another adapter', async () => {
    let releaseRead: (() => void) | undefined;
    let signalRead: () => void = () => {};
    const readStarted = new Promise<void>(resolve => {
      signalRead = resolve;
    });
    let holdReads = false;
    let reads = 0;
    const f = fixture(undefined, {
      serialize: sharedSerializer(),
      beforeGet: () => {
        if (!holdReads) return undefined;
        if (++reads !== 1) return undefined;
        signalRead();
        return new Promise<void>(resolve => {
          releaseRead = resolve;
        });
      },
    });
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const generation = f.workspace().generation;
    holdReads = true;

    // The teardown reads first. A late create on its own adapter reserves the
    // same storage while that read is in flight; the shared queue holds it
    // until the teardown write commits.
    const teardown = f.controller.destroy({ generation, allocationId: firstAllocation });
    await readStarted;
    const reserve = f.restartController().reserve(nextAllocation);
    releaseRead!();

    await expect(teardown).resolves.toBe('pending');
    await expect(reserve).rejects.toMatchObject({ code: 'stopping' });
    expect(f.ec2.terminate).toHaveBeenCalledTimes(1);
    expect(f.workspace()).toMatchObject({
      phase: 'destroying',
      allocation: { id: firstAllocation },
    });
  });

  it('deletes only detached volumes tagged for the generation being destroyed', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const generation = f.workspace().generation;
    const volume = await f.ec2.describeVolume(root.id);
    if (!volume) throw new Error('Test volume missing');
    f.ec2.generationVolumes.mockResolvedValueOnce([
      { ...volume, state: 'available', attachments: [] },
    ]);
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(f.ec2.deleteVolume).toHaveBeenCalledExactlyOnceWith(root.id);
    f.deleteTestVolumes();
    expect(await f.controller.destroy({ generation })).toBe('destroyed');
  });

  it('keeps the grant private when a volume fails validation', async () => {
    const f = fixture();
    f.makeUnencrypted();
    const ref = await f.controller.reserve(firstAllocation);
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({
      code: 'invalid_configuration',
    });
    expect(f.objects.putLaunch).not.toHaveBeenCalled();
    expect(f.egress.grant).not.toHaveBeenCalled();
  });

  it('refuses to verify a live root disk that fails the retained volume checks', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.makeUnencrypted();
    await expect(f.controller.verifyCurrentDisk(ref)).rejects.toMatchObject({
      code: 'invalid_configuration',
    });
    await expect(f.controller.stopVerified(ref)).rejects.toMatchObject({
      code: 'invalid_configuration',
    });
    expect(f.ec2.stop).not.toHaveBeenCalled();
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.workspace().rootVolume).toBe(root.id);
  });

  it('refuses admission once the grant is gone', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await expect(f.controller.validateAdmission(ref)).resolves.toBeUndefined();
    f.workspace().allocation.granted = undefined;
    await expect(f.controller.validateAdmission(ref)).rejects.toBeInstanceOf(ProviderStoppedError);
  });

  it('resumes a retained workspace across an in-place stack HostAmiId/LaunchTemplateVersion update while keeping its creation-time AMI', async () => {
    const f = fixture();
    const firstRef = await f.controller.reserve(firstAllocation);
    await f.controller.launch(firstRef, startup, 5000);
    await f.controller.confirmAdmission(firstRef);
    f.state('stopped');
    expect(await f.controller.stop(firstAllocation)).toBe('ready');
    const updatedConfig = {
      ...config,
      templateVersion: 2,
      imageId: 'ami-fedcba98765432100',
      launchTemplateVersion: 7,
    };
    f.setConfig(updatedConfig);
    const secondRef = await f.controller.reserve(nextAllocation);
    await f.controller.launch(secondRef, startup, 5000);
    // The retained workspace keeps its original creation-time config for assertAwsEc2Instance.
    expect(f.workspace().config.imageId).toBe(config.imageId);
    f.state('running');
    await f.controller.confirmAdmission(secondRef);
    expect(await f.controller.stop(nextAllocation)).toBe('pending');
    f.state('stopped');
    expect(await f.controller.stop(nextAllocation)).toBe('ready');
    f.setConfig({ ...updatedConfig, subnetId: 'subnet-fedcba98765432100' });
    await expect(f.controller.reserve(crypto.randomUUID())).rejects.toMatchObject({
      code: 'invalid_configuration',
    });
  });
});
describe('EC2 environment images', () => {
  const generation = '76bf1701-e687-499f-9794-f8ee092ce438';
  const captureId = '66cbfa79-4c6e-48b9-bd61-58b132a345c8';
  const source = { config, generation, instanceId, baseImage: 'synthetic-base' };

  function captureFixture() {
    const operations = new Map<string, AwsEc2SnapshotOperation>();
    const observed: AwsEc2Image = {
      id: environmentImage,
      accountId: '123456789012',
      state: 'pending',
      rootDevice: '/dev/xvda',
      snapshots: [{ id: 'snap-0123456789abcdef0', encrypted: true }],
      tags: new Map([
        [AWS_EC2_TAGS.installation, config.installation],
        [AWS_EC2_TAGS.generation, generation],
        [AWS_EC2_TAGS.capture, captureId],
      ]),
    };
    const ec2 = {
      createImage: vi.fn(async () => environmentImage),
      findImage: vi.fn(async () => observed),
      deregisterImage: vi.fn(async () => {}),
    };
    const controller = () =>
      createAwsEc2SnapshotCapture({
        storage: {
          get: async id => operations.get(id),
          update: async (id, update) => {
            operations.set(id, update(operations.get(id)));
          },
          delete: async id => {
            operations.delete(id);
          },
        },
        client: async () => ec2,
        now: () => 1000,
      });
    return { controller, ec2, observed, operations };
  }

  it('recovers by capture tag after a lost response and publishes only an available, encrypted image', async () => {
    const f = captureFixture();
    f.ec2.createImage.mockRejectedValueOnce(new AwsRequestError(0, 'TransportError'));
    expect(await f.controller().start(captureId, source)).toBe('uncertain');
    expect(f.operations.get(captureId)?.imageId).toBeUndefined();
    expect(await f.controller().start(captureId, source)).toBe('accepted');
    expect(f.ec2.createImage).toHaveBeenCalledTimes(1);
    expect(f.ec2.findImage).toHaveBeenCalledWith(config, { captureId });
    expect(await f.controller().poll(captureId)).toEqual({ status: 'in_progress' });
    f.observed.state = 'available';
    expect(await f.controller().poll(captureId)).toMatchObject({
      status: 'stored',
      snapshotId: environmentImage,
    });
    f.observed.snapshots = [{ id: 'snap-0123456789abcdef0', encrypted: false }];
    expect(await f.controller().poll(captureId)).toEqual({
      status: 'failed',
      reason: 'snapshot_failed',
    });
  });

  it('verifies the captured generation before deregistering a superseded image', async () => {
    const f = captureFixture();
    expect(await f.controller().start(captureId, source)).toBe('accepted');
    expect(await f.controller().discard(captureId)).toBe('pending');
    expect(f.ec2.deregisterImage).not.toHaveBeenCalled();
    f.observed.state = 'available';
    f.observed.tags.delete(AWS_EC2_TAGS.generation);
    await expect(f.controller().discard(captureId)).rejects.toMatchObject({
      code: 'Ec2ImageIdentityMismatch',
    });
    expect(f.ec2.deregisterImage).not.toHaveBeenCalled();
  });
});
