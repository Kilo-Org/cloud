import { afterEach, describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  AWS_EC2_ROOT_VOLUME_GIB,
  AWS_EC2_TAGS,
  awsEc2ByocConfigurationSchema,
  type AwsEc2InstanceType,
} from '@kilocode/worker-utils/aws-ec2';
import type {
  AwsEc2Client,
  AwsEc2Image,
  AwsEc2Instance,
} from '@kilocode/worker-utils/aws-ec2-client';
import { logger } from '../logger.js';
import {
  awsEc2LaunchKey,
  awsEc2Ref,
  createAwsEc2Lifecycle,
  type AwsEc2Workspace,
} from './aws-ec2-lifecycle.js';
import { createAwsEc2SnapshotCapture, type AwsEc2SnapshotOperation } from './aws-ec2-snapshot.js';
import { ProviderStoppedError } from './provider.js';
import { ProviderLifecycleError } from './provider-failure.js';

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
  let liveConfig = config;
  let liveConfigError: Error | undefined;
  let attachmentInstanceId = instanceId;
  const describeVolume = vi.fn<AwsEc2Client['describeVolume']>(async id => {
    if (!vm || !volumesRemain) return null;
    return {
      id,
      encrypted,
      state: 'in-use',
      tags: vm.tags,
      attachments: [{ ...root, instanceId: attachmentInstanceId, state: 'attached' }],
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
  let configurationError: Error | undefined;
  let cachedStackConfig: typeof config | undefined;
  let cachedStackAt = 0;
  const resolveStack = vi.fn(async () => {
    if (cachedStackConfig !== undefined && now - cachedStackAt <= 15_000) return cachedStackConfig;
    if (liveConfigError) throw liveConfigError;
    cachedStackConfig = liveConfig;
    cachedStackAt = now;
    return liveConfig;
  });
  const resolveLiveStack = vi.fn(async () => {
    if (liveConfigError) throw liveConfigError;
    cachedStackConfig = liveConfig;
    cachedStackAt = now;
    return liveConfig;
  });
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
    configuration: async () => {
      if (configurationError) throw configurationError;
      return currentConfig;
    },
    runtime: async () => ({
      ec2,
      objects,
      assertTierSupport,
      resolveStack,
      resolveLiveStack,
    }),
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
    cachedStackReads: () => resolveStack.mock.calls.length,
    liveStackReads: () => resolveLiveStack.mock.calls.length,
    advanceTime: (ms: number) => {
      now += ms;
    },
    state(state: AwsEc2Instance['state']) {
      if (!vm) throw new Error('Test VM missing');
      vm.state = state;
    },
    /** Report a VM whose installation tag no longer matches the workspace. */
    retagInstallation() {
      if (!vm) throw new Error('Test VM missing');
      vm.tags.set(AWS_EC2_TAGS.installation, '00000000-0000-4000-8000-000000000000');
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
    setLiveConfig(next: typeof config) {
      liveConfig = next;
    },
    failLiveStack(error: Error | undefined) {
      liveConfigError = error;
    },
    changeAttachment(nextInstanceId: string) {
      attachmentInstanceId = nextInstanceId;
    },
    failConfiguration(error: Error | undefined) {
      configurationError = error;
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

afterEach(() => {
  vi.restoreAllMocks();
});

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
      createdForAllocation: firstAllocation,
      retained: true,
      installation: config.installation,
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

  it('verifies the installation and live stack identity before an explicit teardown', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    const disk = {
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      installation: config.installation,
    };

    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('verified');
    await expect(
      f.controller.verifyInstallation({
        ...disk,
        installation: '00000000-0000-4000-8000-000000000000',
      })
    ).resolves.toBe('mismatch');
    await expect(
      f.controller.verifyInstallation({ ...disk, allocationId: nextAllocation })
    ).resolves.toBe('mismatch');

    f.setConfig(
      awsEc2ByocConfigurationSchema.parse({
        ...config,
        externalId: '00000000000000000000000000000002',
      })
    );
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('mismatch');
    expect(await f.controller.destroy(disk)).toBe('refused');
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.workspace().phase).toBe('retained');

    f.failConfiguration(new Error('credential lookup unavailable'));
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('unavailable');
    expect(await f.controller.destroy(disk)).toBe('pending');
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.workspace()).toMatchObject({
      phase: 'destroying',
      retainedRelease: { installation: config.installation, rootVolume: root.id },
    });

    f.failConfiguration(undefined);
    f.setConfig(config);
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('verified');
    expect(await f.controller.destroy(disk)).toBe('accepted');
    expect(f.ec2.terminate).toHaveBeenCalledTimes(1);
  });

  it('refuses an explicit teardown when the live stack identity drifted with an unchanged saved connection', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    const disk = {
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      installation: config.installation,
    };
    f.setLiveConfig(
      awsEc2ByocConfigurationSchema.parse({
        ...config,
        externalId: '00000000000000000000000000000002',
      })
    );
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('mismatch');
    expect(await f.controller.destroy(disk)).toBe('refused');
    expect(f.ec2.terminate).not.toHaveBeenCalled();

    f.failLiveStack(new Error('stack read unavailable'));
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('unavailable');
    expect(await f.controller.destroy(disk)).toBe('pending');
    expect(f.ec2.terminate).not.toHaveBeenCalled();
  });

  it('bypasses a warm stack cache for explicit apply and refuses live drift', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    const disk = {
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      installation: config.installation,
    };

    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('verified');
    f.setLiveConfig(
      awsEc2ByocConfigurationSchema.parse({
        ...config,
        externalId: '00000000000000000000000000000002',
      })
    );
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('mismatch');
    expect(await f.controller.destroy(disk)).toBe('refused');
    expect(f.cachedStackReads()).toBe(0);
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.workspace().phase).toBe('retained');
    expect(f.workspace().retainedRelease).toBeUndefined();
  });

  it.each([
    ['a running instance', (f: ReturnType<typeof fixture>) => f.state('running')],
    [
      'a changed root attachment',
      (f: ReturnType<typeof fixture>) => f.changeAttachment('i-0fedcba9876543210'),
    ],
  ])(
    'refuses a retried explicit termination after a failed first attempt with %s',
    async (_name, drift) => {
      const f = fixture();
      const ref = await f.controller.reserve(firstAllocation);
      await f.controller.launch(ref, startup, 5000);
      await f.controller.confirmAdmission(ref);
      f.state('stopped');
      expect(await f.controller.stopVerified(ref)).toBe('ready');
      const workspace = f.workspace();
      const disk = {
        generation: workspace.generation,
        allocationId: workspace.allocation.id,
        installation: config.installation,
      };

      f.ec2.terminate.mockRejectedValueOnce(new Error('terminate failed'));
      await expect(f.controller.destroy(disk)).rejects.toThrow('terminate failed');
      expect(f.ec2.terminate).toHaveBeenCalledTimes(1);
      expect(f.workspace()).toMatchObject({
        phase: 'destroying',
        retainedRelease: { installation: config.installation, rootVolume: root.id },
      });

      drift(f);
      expect(await f.controller.destroy(disk)).toBe('refused');
      expect(f.ec2.terminate).toHaveBeenCalledTimes(1);
      expect(f.ec2.deleteVolume).not.toHaveBeenCalled();
      expect(f.workspace().phase).toBe('retained');
      expect(f.workspace().retainedRelease).toBeUndefined();

      await expect(f.controller.hasRetainedWorkspace()).rejects.toThrow();
      await expect(f.restartController().hasRetainedWorkspace()).rejects.toThrow();
      expect(f.ec2.terminate).toHaveBeenCalledTimes(1);
      expect(f.ec2.deleteVolume).not.toHaveBeenCalled();
    }
  );

  it('restricts generic resume cleanup after accepted termination to the verified root volume', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    const disk = {
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      installation: config.installation,
    };
    expect(await f.controller.destroy(disk)).toBe('accepted');
    expect(f.workspace()).toMatchObject({
      phase: 'destroying',
      retainedRelease: { installation: config.installation, rootVolume: root.id },
    });
    f.state('terminated');

    const rootVolume = await f.ec2.describeVolume(root.id);
    if (!rootVolume) throw new Error('Test volume missing');
    const extraVolume = {
      id: 'vol-0123456789abcdef2',
      encrypted: true,
      state: 'available' as const,
      attachments: [],
      tags: new Map([
        [AWS_EC2_TAGS.installation, config.installation],
        [AWS_EC2_TAGS.generation, workspace.generation],
      ]),
    };
    f.ec2.generationVolumes.mockResolvedValueOnce([
      { ...rootVolume, state: 'available', attachments: [] },
      extraVolume,
    ]);
    await expect(f.controller.hasRetainedWorkspace()).rejects.toMatchObject({ code: 'stopping' });
    expect(f.ec2.deleteVolume).toHaveBeenCalledExactlyOnceWith(root.id);
    expect(f.ec2.deleteVolume).not.toHaveBeenCalledWith(extraVolume.id);

    f.ec2.generationVolumes.mockResolvedValueOnce([extraVolume]);
    f.ec2.describeVolume.mockResolvedValueOnce(null);
    await expect(f.controller.hasRetainedWorkspace()).resolves.toBe(false);
    expect(f.ec2.deleteVolume).toHaveBeenCalledTimes(1);
    expect(f.ec2.deleteVolume).not.toHaveBeenCalledWith(extraVolume.id);
  });

  it('continues root-only cleanup when an accepted termination response is lost', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    const disk = {
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      installation: config.installation,
    };
    f.ec2.terminate.mockImplementationOnce(async () => {
      f.state('shutting-down');
      throw new Error('terminate response lost');
    });
    await expect(f.controller.destroy(disk)).rejects.toThrow('terminate response lost');
    expect(f.workspace().phase).toBe('destroying');
    expect(f.workspace().retainedRelease).toEqual({
      installation: config.installation,
      rootVolume: root.id,
    });
    await expect(f.controller.hasRetainedWorkspace()).rejects.toMatchObject({ code: 'stopping' });
    expect(f.ec2.terminate).toHaveBeenCalledTimes(1);

    f.state('terminated');
    const rootVolume = await f.ec2.describeVolume(root.id);
    if (!rootVolume) throw new Error('Test volume missing');
    const extraVolume = {
      id: 'vol-0123456789abcdef2',
      encrypted: true,
      state: 'available' as const,
      attachments: [],
      tags: new Map([
        [AWS_EC2_TAGS.installation, config.installation],
        [AWS_EC2_TAGS.generation, workspace.generation],
      ]),
    };
    f.ec2.generationVolumes.mockResolvedValueOnce([
      { ...rootVolume, state: 'available', attachments: [] },
      extraVolume,
    ]);
    await expect(f.controller.hasRetainedWorkspace()).rejects.toMatchObject({ code: 'stopping' });
    expect(f.ec2.deleteVolume).toHaveBeenCalledExactlyOnceWith(root.id);
    expect(f.ec2.deleteVolume).not.toHaveBeenCalledWith(extraVolume.id);

    f.ec2.generationVolumes.mockResolvedValueOnce([extraVolume]);
    f.ec2.describeVolume.mockResolvedValueOnce(null);
    await expect(f.controller.hasRetainedWorkspace()).resolves.toBe(false);
    expect(f.ec2.deleteVolume).toHaveBeenCalledTimes(1);
    expect(f.ec2.deleteVolume).not.toHaveBeenCalledWith(extraVolume.id);
  });

  it('continues root-only cleanup for a retained marker record after accepted termination', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    const disk = {
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      installation: config.installation,
    };
    f.ec2.terminate.mockImplementationOnce(async () => {
      f.state('shutting-down');
      throw new Error('terminate response lost');
    });
    await expect(f.controller.destroy(disk)).rejects.toThrow('terminate response lost');
    expect(f.workspace().retainedRelease).toEqual({
      installation: config.installation,
      rootVolume: root.id,
    });
    f.workspace().phase = 'retained';
    expect(await f.controller.destroy(disk)).toBe('pending');
    expect(f.ec2.terminate).toHaveBeenCalledTimes(1);
    expect(f.workspace().phase).toBe('destroying');
    expect(f.workspace().retainedRelease).toBeDefined();
    f.state('terminated');

    const rootVolume = await f.ec2.describeVolume(root.id);
    if (!rootVolume) throw new Error('Test volume missing');
    const extraVolume = {
      id: 'vol-0123456789abcdef2',
      encrypted: true,
      state: 'available' as const,
      attachments: [],
      tags: new Map([
        [AWS_EC2_TAGS.installation, config.installation],
        [AWS_EC2_TAGS.generation, workspace.generation],
      ]),
    };
    f.ec2.generationVolumes.mockResolvedValueOnce([
      { ...rootVolume, state: 'available', attachments: [] },
      extraVolume,
    ]);
    await expect(f.controller.hasRetainedWorkspace()).rejects.toMatchObject({ code: 'stopping' });
    expect(f.ec2.deleteVolume).toHaveBeenCalledExactlyOnceWith(root.id);
    expect(f.ec2.deleteVolume).not.toHaveBeenCalledWith(extraVolume.id);

    f.ec2.generationVolumes.mockResolvedValueOnce([extraVolume]);
    f.ec2.describeVolume.mockResolvedValueOnce(null);
    await expect(f.controller.hasRetainedWorkspace()).resolves.toBe(false);
    expect(f.ec2.deleteVolume).toHaveBeenCalledTimes(1);
    expect(f.ec2.deleteVolume).not.toHaveBeenCalledWith(extraVolume.id);
  });

  it('logs fixed safe events when installation or retained target reads fail', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    const disk = {
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      installation: config.installation,
    };
    const fields = vi.spyOn(logger, 'withFields');

    f.failConfiguration(new Error('saved secret read failed'));
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('unavailable');
    expect(fields.mock.calls.map(([entry]) => entry)).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'aws_ec2_installation_check_failed',
        step: 'saved_configuration',
        errorCode: 'unavailable',
        errorClass: 'Error',
      })
    );

    f.failConfiguration(undefined);
    f.failLiveStack(new Error('stack read failed'));
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('unavailable');
    expect(fields.mock.calls.map(([entry]) => entry)).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'aws_ec2_installation_check_failed',
        step: 'live_stack',
        errorCode: 'unavailable',
        errorClass: 'Error',
      })
    );

    f.failLiveStack(undefined);
    f.ec2.describeInstance.mockRejectedValueOnce(new Error('instance read failed'));
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('unavailable');
    expect(fields.mock.calls.map(([entry]) => entry)).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'aws_ec2_retained_target_check_failed',
        step: 'instance_read',
        errorCode: 'unavailable',
        errorClass: 'Error',
      })
    );

    f.ec2.describeVolume.mockRejectedValueOnce(new Error('root read failed'));
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('unavailable');
    expect(fields.mock.calls.map(([entry]) => entry)).toContainEqual(
      expect.objectContaining({
        diagnosticEvent: 'aws_ec2_retained_target_check_failed',
        step: 'root_read',
        errorCode: 'unavailable',
        errorClass: 'Error',
      })
    );
    const serialized = JSON.stringify(fields.mock.calls.map(([entry]) => entry));
    expect(serialized).not.toContain('saved secret read failed');
    expect(serialized).not.toContain('stack read failed');
    expect(serialized).not.toContain('instance read failed');
    expect(serialized).not.toContain('root read failed');
  });

  it('refuses an explicit teardown when the live instance is running', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    const disk = {
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      installation: config.installation,
    };
    f.state('running');
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('mismatch');
    expect(await f.controller.destroy(disk)).toBe('refused');
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.workspace().phase).toBe('retained');
  });

  it('refuses an explicit teardown when the live root attachment changed', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stopVerified(ref)).toBe('ready');
    const workspace = f.workspace();
    const disk = {
      generation: workspace.generation,
      allocationId: workspace.allocation.id,
      installation: config.installation,
    };
    f.changeAttachment('i-0fedcba9876543210');
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('mismatch');
    expect(await f.controller.destroy(disk)).toBe('refused');
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.workspace().phase).toBe('retained');
  });

  it('refuses an explicit teardown after a generation was resumed by a newer allocation', async () => {
    const f = fixture();
    const firstRef = await f.controller.reserve(firstAllocation);
    await f.controller.launch(firstRef, startup, 5000);
    await f.controller.confirmAdmission(firstRef);
    f.state('stopped');
    expect(await f.controller.stopVerified(firstRef)).toBe('ready');
    const generation = f.workspace().generation;

    const secondRef = await f.controller.reserve(nextAllocation);
    await f.controller.launch(secondRef, startup, 5000);
    f.state('running');
    await f.controller.confirmAdmission(secondRef);
    expect(await f.controller.stopVerified(secondRef)).toBe('pending');
    f.state('stopped');
    expect(await f.controller.stopVerified(secondRef)).toBe('ready');
    await expect(f.controller.retainedDisk()).resolves.toEqual({
      generation,
      allocationId: nextAllocation,
      createdForAllocation: firstAllocation,
      retained: true,
      installation: config.installation,
    });

    const disk = {
      generation,
      allocationId: nextAllocation,
      installation: config.installation,
    };
    await expect(f.controller.verifyInstallation(disk)).resolves.toBe('mismatch');
    expect(await f.controller.destroy(disk)).toBe('refused');
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(f.workspace().phase).toBe('retained');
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

describe('EC2 teardown diagnostics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Captures the teardown lines the real diagnostic path writes to the Worker
   * log, so the assertions cover the bounded fields Axiom receives.
   */
  function teardownDiagnostics() {
    const calls = vi.spyOn(logger, 'withFields');
    return (event?: string) =>
      calls.mock.calls
        .map(([fields]) => fields as Record<string, unknown>)
        .filter(
          fields =>
            typeof fields.diagnosticEvent === 'string' &&
            fields.diagnosticEvent.startsWith('aws_ec2_') &&
            (event === undefined || fields.diagnosticEvent === event)
        );
  }

  async function retainedWorkspace() {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stop(firstAllocation)).toBe('ready');
    return { f, generation: f.workspace().generation };
  }

  async function volumeOf(f: ReturnType<typeof fixture>) {
    const volume = await f.ec2.describeVolume(root.id);
    if (!volume) throw new Error('Test volume missing');
    return volume;
  }

  it('reports a stop that keeps the disk, with its pinned size, once', async () => {
    const f = fixture();
    const diagnostics = teardownDiagnostics();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    expect(await f.controller.stop(firstAllocation)).toBe('ready');
    expect(diagnostics()).toEqual([
      {
        sandboxId: 'sbx_test',
        generation: f.workspace().generation,
        step: 'retain',
        outcome: 'retained',
        vmState: 'stopped',
        volumeCount: 1,
        diskSizeGiB: AWS_EC2_ROOT_VOLUME_GIB,
        logTag: 'sandbox_control',
        diagnosticEvent: 'aws_ec2_workspace_retained',
      },
    ]);
    expect(await f.controller.stop(firstAllocation)).toBe('ready');
    expect(diagnostics('aws_ec2_workspace_retained')).toHaveLength(1);
  });

  it('reports each terminate, volume and completion transition and not a re-drive', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();

    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(diagnostics('aws_ec2_terminate_requested')).toEqual([
      expect.objectContaining({
        step: 'terminate',
        outcome: 'requested',
        vmState: 'running',
        volumeCount: 1,
      }),
    ]);

    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(diagnostics('aws_ec2_terminate_requested')).toHaveLength(1);

    f.state('shutting-down');
    expect(await f.controller.destroy({ generation })).toBe('pending');
    f.advanceTime(1000);
    const before = diagnostics().length;
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(diagnostics().length).toBe(before);

    f.state('terminated');
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(diagnostics('aws_ec2_terminate_observed')).toEqual([
      expect.objectContaining({
        step: 'terminate',
        outcome: 'observed',
        vmState: 'terminated',
        volumeCount: 1,
      }),
    ]);
    expect(diagnostics('aws_ec2_volume_delete')).toEqual([
      expect.objectContaining({
        step: 'volume_delete',
        outcome: 'skipped',
        reason: 'attached',
        volumeState: 'in-use',
        volumeCount: 1,
      }),
    ]);
    expect(
      diagnostics('aws_ec2_destroy_pending').map(fields => [fields.step, fields.vmState])
    ).toEqual(
      expect.arrayContaining([
        ['terminate', 'running'],
        ['terminate', 'shutting-down'],
        ['volume_delete', 'terminated'],
      ])
    );

    const volume = await volumeOf(f);
    f.ec2.generationVolumes.mockResolvedValueOnce([
      { ...volume, state: 'available', attachments: [] },
    ]);
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(f.ec2.deleteVolume).toHaveBeenCalledExactlyOnceWith(root.id);
    expect(diagnostics('aws_ec2_volume_delete')).toEqual([
      expect.objectContaining({ outcome: 'skipped', reason: 'attached' }),
      expect.objectContaining({ outcome: 'skipped', reason: 'attached', occurrences: 1 }),
      expect.objectContaining({ outcome: 'requested', volumeState: 'available' }),
    ]);

    f.deleteTestVolumes();
    expect(await f.controller.destroy({ generation })).toBe('destroyed');
    expect(diagnostics('aws_ec2_destroy_finished')).toEqual([
      expect.objectContaining({
        step: 'destroy',
        outcome: 'finished',
        vmState: 'terminated',
        volumeCount: 0,
      }),
    ]);
    expect(diagnostics('aws_ec2_terminate_observed')).toHaveLength(1);
  });

  it('reports one delete request per volume across repeated listings', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const volume = await volumeOf(f);
    f.ec2.generationVolumes.mockResolvedValue([{ ...volume, state: 'available', attachments: [] }]);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();

    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(f.ec2.deleteVolume).toHaveBeenCalledTimes(2);
    expect(diagnostics('aws_ec2_volume_delete')).toEqual([
      expect.objectContaining({
        step: 'volume_delete',
        outcome: 'requested',
        volumeState: 'available',
        volumeCount: 1,
      }),
    ]);
    expect(diagnostics().some(fields => JSON.stringify(fields).includes(volume.id))).toBe(false);
  });

  it('reports each volume skipped for the same reason once', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const volume = await volumeOf(f);
    f.ec2.generationVolumes.mockResolvedValue([
      { ...volume, state: 'deleting', attachments: [] },
      { ...volume, id: 'vol-0123456789abcdef2', state: 'deleting', attachments: [] },
    ]);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();

    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(diagnostics('aws_ec2_volume_delete')).toEqual([
      expect.objectContaining({
        step: 'volume_delete',
        outcome: 'skipped',
        reason: 'not_available',
        volumeState: 'deleting',
        volumeCount: 2,
      }),
      expect.objectContaining({
        step: 'volume_delete',
        outcome: 'skipped',
        reason: 'not_available',
        volumeState: 'deleting',
        volumeCount: 2,
      }),
    ]);
    expect(diagnostics().some(fields => JSON.stringify(fields).includes(volume.id))).toBe(false);
  });

  it('does not repeat an unchanged volume event when the VM state or volume list changes', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const volume = await volumeOf(f);
    f.ec2.generationVolumes
      .mockResolvedValueOnce([
        { ...volume, state: 'available', attachments: [] },
        { ...volume, id: 'vol-0123456789abcdef2', state: 'deleting', attachments: [] },
      ])
      .mockResolvedValueOnce([{ ...volume, state: 'available', attachments: [] }]);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();

    expect(await f.controller.destroy({ generation })).toBe('pending');
    f.ec2.describeInstance.mockResolvedValue(null);
    f.advanceTime(6 * 60_000);
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(f.ec2.deleteVolume).toHaveBeenCalledTimes(2);
    const lines = diagnostics('aws_ec2_volume_delete');
    expect(lines).toHaveLength(2);
    expect(lines.some(fields => 'occurrences' in fields)).toBe(false);
  });

  it('summarizes a requested volume when its state changes to deleting', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const volume = await volumeOf(f);
    f.ec2.generationVolumes
      .mockResolvedValueOnce([{ ...volume, state: 'available', attachments: [] }])
      .mockResolvedValueOnce([{ ...volume, state: 'deleting', attachments: [] }]);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();

    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(f.ec2.deleteVolume).toHaveBeenCalledTimes(1);
    const lines = diagnostics('aws_ec2_volume_delete');
    expect(lines).toEqual([
      expect.objectContaining({ outcome: 'requested', volumeState: 'available' }),
      expect.objectContaining({
        outcome: 'requested',
        volumeState: 'available',
        occurrences: 1,
      }),
      expect.objectContaining({
        outcome: 'skipped',
        reason: 'not_available',
        volumeState: 'deleting',
      }),
    ]);
    expect(lines.filter(fields => !('occurrences' in fields))).toHaveLength(2);
  });

  it('reports a cleanup failure before the volume check and keeps the retry', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();
    f.objects.deleteLaunch.mockRejectedValueOnce(new AwsRequestError(403, 'AccessDenied'));

    await expect(f.controller.destroy({ generation })).rejects.toThrow('AWS request failed');
    expect(f.ec2.generationVolumes).not.toHaveBeenCalled();
    expect(diagnostics('aws_ec2_teardown_error')).toEqual([
      expect.objectContaining({
        step: 'delete_launch',
        outcome: 'error',
        statusCode: 403,
        errorCode: 'AccessDenied',
        vmState: 'terminated',
      }),
    ]);

    f.objects.deleteCleanStop.mockRejectedValueOnce(new AwsRequestError(503, 'SlowDown'));
    await expect(f.controller.destroy({ generation })).rejects.toThrow('AWS request failed');
    expect(f.ec2.generationVolumes).not.toHaveBeenCalled();
    expect(diagnostics('aws_ec2_teardown_error')).toEqual([
      expect.objectContaining({ step: 'delete_launch', errorCode: 'AccessDenied' }),
      expect.objectContaining({ step: 'delete_clean_stop', errorCode: 'SlowDown' }),
    ]);

    f.deleteTestVolumes();
    expect(await f.controller.destroy({ generation })).toBe('destroyed');
    expect(diagnostics('aws_ec2_destroy_finished')).toHaveLength(1);
  });

  it('reports a cleanup failure while retaining a stopped workspace', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('stopped');
    const diagnostics = teardownDiagnostics();
    f.objects.cleanStopExists.mockRejectedValueOnce(new AwsRequestError(403, 'AccessDenied'));

    await expect(f.controller.stop(firstAllocation)).rejects.toThrow('AWS request failed');
    expect(diagnostics('aws_ec2_teardown_error')).toEqual([
      expect.objectContaining({
        step: 'read_clean_stop',
        outcome: 'error',
        statusCode: 403,
        errorCode: 'AccessDenied',
        vmState: 'stopped',
      }),
    ]);

    f.objects.deleteLaunch.mockRejectedValueOnce(new AwsRequestError(503, 'SlowDown'));
    await expect(f.controller.stop(firstAllocation)).rejects.toThrow('AWS request failed');
    expect(diagnostics('aws_ec2_teardown_error')).toEqual([
      expect.objectContaining({ step: 'read_clean_stop' }),
      expect.objectContaining({
        step: 'delete_launch',
        outcome: 'error',
        statusCode: 503,
        errorCode: 'SlowDown',
        vmState: 'stopped',
      }),
    ]);

    expect(await f.controller.stop(firstAllocation)).toBe('ready');
    expect(diagnostics('aws_ec2_workspace_retained')).toHaveLength(1);
  });

  it('reports a volume that waits attached or not available without deleting it', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const volume = await volumeOf(f);
    f.ec2.generationVolumes.mockResolvedValueOnce([
      { ...volume, state: 'in-use', attachments: [{ ...root, instanceId, state: 'attached' }] },
      { ...volume, id: 'vol-0123456789abcdef2', state: 'deleting', attachments: [] },
    ]);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();

    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(f.ec2.deleteVolume).not.toHaveBeenCalled();
    expect(diagnostics('aws_ec2_volume_delete')).toEqual([
      expect.objectContaining({ outcome: 'skipped', reason: 'attached', volumeState: 'in-use' }),
      expect.objectContaining({
        outcome: 'skipped',
        reason: 'not_available',
        volumeState: 'deleting',
      }),
    ]);
    expect(diagnostics('aws_ec2_destroy_pending')).toEqual([
      expect.objectContaining({ step: 'volume_delete', outcome: 'pending', volumeCount: 2 }),
    ]);
  });

  it('reports an AWS rejection with its status and code once per observation', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();
    f.ec2.terminate.mockRejectedValue(new AwsRequestError(400, 'IncorrectState'));

    await expect(f.controller.destroy({ generation })).rejects.toThrow('AWS request failed');
    await expect(f.controller.destroy({ generation })).rejects.toThrow('AWS request failed');
    expect(diagnostics('aws_ec2_terminate_requested')).toEqual([]);
    expect(diagnostics('aws_ec2_teardown_error')).toEqual([
      expect.objectContaining({
        step: 'terminate',
        outcome: 'error',
        statusCode: 400,
        errorCode: 'IncorrectState',
        vmState: 'running',
        volumeCount: 1,
      }),
    ]);
  });

  it('does not report a guard failure as an AWS teardown error', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const volume = await volumeOf(f);
    f.ec2.generationVolumes.mockResolvedValueOnce([{ ...volume, tags: new Map() }]);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();

    await expect(f.controller.destroy({ generation })).rejects.toMatchObject({
      code: 'invalid_configuration',
    });
    expect(diagnostics('aws_ec2_teardown_error')).toEqual([]);
  });

  it('does not report the ownership guard as an AWS teardown error', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('stopped');
    f.retagInstallation();
    const diagnostics = teardownDiagnostics();

    await expect(f.controller.stop(firstAllocation)).rejects.toMatchObject({
      code: 'Ec2OwnershipMismatch',
    });
    expect(diagnostics('aws_ec2_teardown_error')).toEqual([]);
  });

  it('reports an AWS failure of the instance read', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();
    f.ec2.describeInstance.mockRejectedValueOnce(new AwsRequestError(0, 'TransportError'));

    await expect(f.controller.destroy({ generation })).rejects.toThrow('AWS request failed');
    expect(diagnostics('aws_ec2_teardown_error')).toEqual([
      expect.objectContaining({ step: 'find_instance', errorCode: 'TransportError' }),
    ]);
  });

  it('reports one pending line while an absent instance is inside the settle window', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();
    f.ec2.describeInstance.mockResolvedValue(null);

    expect(await f.controller.destroy({ generation })).toBe('pending');
    f.advanceTime(30_000);
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(diagnostics('aws_ec2_destroy_pending')).toEqual([
      expect.objectContaining({ step: 'instance_absent', outcome: 'pending', vmState: 'absent' }),
    ]);
  });

  it('names the egress and root-volume steps that wait for a destroy', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();

    f.holdGrant(true);
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(diagnostics('aws_ec2_destroy_pending')).toEqual([
      expect.objectContaining({ step: 'egress_revoke', outcome: 'pending' }),
    ]);

    f.holdGrant(false);
    f.ec2.generationVolumes.mockResolvedValueOnce([]);
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(diagnostics('aws_ec2_destroy_pending')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ step: 'root_volume', outcome: 'pending', volumeCount: 0 }),
      ])
    );
  });

  it('reports finished for a workspace that never launched a VM', async () => {
    const f = fixture();
    await f.controller.reserve(firstAllocation);
    const generation = f.workspace().generation;
    const diagnostics = teardownDiagnostics();

    expect(await f.controller.destroy({ generation })).toBe('destroyed');
    expect(diagnostics()).toEqual([
      {
        sandboxId: 'sbx_test',
        generation,
        step: 'destroy',
        outcome: 'finished',
        vmState: 'absent',
        volumeCount: 0,
        logTag: 'sandbox_control',
        diagnosticEvent: 'aws_ec2_destroy_finished',
      },
    ]);
  });

  it('reports finished when verification reaps a retained workspace whose VM and disk vanished', async () => {
    const { f, generation } = await retainedWorkspace();
    const diagnostics = teardownDiagnostics();
    f.ec2.describeInstance.mockResolvedValue(null);
    await expect(f.controller.hasRetainedWorkspace(generation)).rejects.toMatchObject({
      code: 'stopping',
    });
    f.advanceTime(6 * 60_000);
    await expect(f.controller.hasRetainedWorkspace(generation)).rejects.toMatchObject({
      code: 'stopping',
    });
    f.deleteTestVolumes();
    expect(await f.controller.hasRetainedWorkspace(generation)).toBe(false);
    expect(diagnostics('aws_ec2_destroy_finished')).toEqual([
      expect.objectContaining({
        step: 'destroy',
        outcome: 'finished',
        vmState: 'absent',
        volumeCount: 0,
      }),
    ]);
  });
});
