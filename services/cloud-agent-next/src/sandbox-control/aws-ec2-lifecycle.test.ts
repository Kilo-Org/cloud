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
    rpcTimeoutMs?: number;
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
  const runtime = vi.fn(async () => ({ ec2, objects, assertTierSupport }));
  const configuration = vi.fn(async () => currentConfig);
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
    configuration,
    runtime,
    ...(options.instanceType === undefined ? {} : { instanceType: options.instanceType }),
    ...(options.serialize === undefined ? {} : { serialize: options.serialize }),
    ...(options.rpcTimeoutMs === undefined ? {} : { rpcTimeoutMs: options.rpcTimeoutMs }),
    egress,
    now: () => now,
  };
  return {
    controller: createAwsEc2Lifecycle(deps),
    restartController: () => createAwsEc2Lifecycle(deps),
    workspace: () => awsEc2Workspace(),
    events,
    configuration,
    runtime,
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
  };

  function awsEc2Workspace() {
    if (!workspace) throw new Error('Test workspace missing');
    return workspace;
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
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

  it('does not issue EC2 volume reads while a missing retained VM is still settling', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    await f.controller.confirmAdmission(ref);
    f.state('stopped');
    await f.controller.retireAllocation(firstAllocation);
    f.ec2.describeInstance.mockResolvedValue(null);
    await expect(f.controller.hasRetainedWorkspace()).rejects.toMatchObject({ code: 'stopping' });
    f.ec2.describeVolume.mockClear();
    f.ec2.generationVolumes.mockClear();
    f.ec2.generationVolumes.mockRejectedValueOnce(new AwsRequestError(503, 'Throttled'));
    await expect(f.controller.hasRetainedWorkspace()).rejects.toMatchObject({ code: 'stopping' });
    expect(f.ec2.describeVolume).not.toHaveBeenCalled();
    expect(f.ec2.generationVolumes).not.toHaveBeenCalled();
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

  it('skips the launch HEAD with startup and treats a conditional PUT 412 as committed', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    f.objects.putLaunch.mockImplementationOnce(async (key, body) => {
      f.documents.set(key, body);
      throw new AwsRequestError(412, 'PreconditionFailed');
    });
    await expect(f.controller.launch(ref, startup, 5000)).resolves.toEqual({
      startSource: 'image',
    });
    expect(f.objects.launchExists).not.toHaveBeenCalled();
    expect(f.objects.putLaunch).toHaveBeenCalledTimes(1);
    expect(f.workspace().allocation.document).toBe('ready');
    expect(f.egress.grant).toHaveBeenCalledTimes(1);
  });

  it('backs off launch polling with bounded jitter, reuses runtime, and times out at the deadline', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    f.ec2.describeVolume.mockResolvedValue(null);
    const delays: number[] = [];
    const timeout = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: () => void,
      ms?: number
    ) => {
      const delay = ms ?? 0;
      // Per-RPC timeout timers are cleared once their RPC settles.
      if (delay > 1000) return 0 as unknown as ReturnType<typeof setTimeout>;
      delays.push(delay);
      f.advanceTime(delay);
      handler();
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout);
    try {
      await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({
        code: 'Ec2StartupTimedOut',
      });
    } finally {
      timeout.mockRestore();
    }
    expect(delays.length).toBeGreaterThan(1);
    expect(delays[0]).toBeLessThan(1000);
    expect(delays[0]).toBeLessThanOrEqual(100);
    expect(Math.max(...delays)).toBeGreaterThan(delays[0]!);
    expect(delays.reduce((sum, delay) => sum + delay, 0)).toBe(4000);
    expect(delays.every(delay => delay >= 0 && delay <= 1000)).toBe(true);
    expect(f.runtime).toHaveBeenCalledTimes(1);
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

  it('overlaps stop cleanup calls and coalesces the retained write', async () => {
    const puts: AwsEc2Workspace[] = [];
    const f = fixture(undefined, {
      beforePut: value => {
        puts.push(structuredClone(value));
      },
    });
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('stopped');
    puts.length = 0;
    const clean = deferred();
    const launch = deferred();
    const revoke = deferred();
    let started = 0;
    f.objects.cleanStopExists.mockImplementationOnce(async () => {
      started++;
      await clean.promise;
      return true;
    });
    f.objects.deleteLaunch.mockImplementationOnce(async () => {
      started++;
      await launch.promise;
    });
    f.egress.revoke.mockImplementationOnce(async () => {
      started++;
      await revoke.promise;
      return 'revoked';
    });
    const stopping = f.controller.stop(firstAllocation);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(started).toBe(3);
      expect(puts).toHaveLength(1);
    } finally {
      clean.resolve();
      launch.resolve();
      revoke.resolve();
    }
    expect(await stopping).toBe('ready');
    expect(puts).toHaveLength(2);
    expect(puts[1]).toMatchObject({
      phase: 'retained',
      allocation: { cleanStop: true, document: 'revoked', granted: undefined },
    });
    expect(f.workspace().allocation).toMatchObject({
      cleanStop: true,
      document: 'revoked',
    });
    expect(f.workspace().allocation.granted).toBeUndefined();
  });

  it('overlaps destroy object cleanup, marks it complete, and skips it on retries', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const launch = deferred();
    const clean = deferred();
    let started = 0;
    f.objects.deleteLaunch.mockImplementationOnce(async () => {
      started++;
      await launch.promise;
    });
    f.objects.deleteCleanStop.mockImplementationOnce(async () => {
      started++;
      await clean.promise;
    });
    const generation = f.workspace().generation;
    const destroying = f.controller.destroy({ generation });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(started).toBe(2);
    } finally {
      launch.resolve();
      clean.resolve();
    }
    expect(await destroying).toBe('pending');
    expect(f.workspace().allocation).toMatchObject({
      document: 'revoked',
      cleanStopDeleted: true,
    });
    expect(f.objects.deleteLaunch).toHaveBeenCalledTimes(1);
    expect(f.objects.deleteCleanStop).toHaveBeenCalledTimes(1);
    expect(await f.controller.destroy({ generation })).toBe('pending');
    expect(f.objects.deleteLaunch).toHaveBeenCalledTimes(1);
    expect(f.objects.deleteCleanStop).toHaveBeenCalledTimes(1);
  });

  it('overlaps egress revocation with the instance read and gates termination on it', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    const generation = f.workspace().generation;
    const revoke = deferred<'revoked'>();
    f.egress.revoke.mockImplementationOnce(async () => {
      return revoke.promise;
    });
    const destroying = f.controller.destroy({ generation });
    await new Promise(resolve => setImmediate(resolve));
    expect(f.ec2.describeInstance).toHaveBeenCalled();
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    revoke.resolve('revoked');
    expect(await destroying).toBe('pending');
    expect(f.ec2.terminate).toHaveBeenCalledExactlyOnceWith(instanceId);
  });

  it('validates every listed volume before deleting any', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const volume = await f.ec2.describeVolume(root.id);
    if (!volume) throw new Error('Test volume missing');
    f.ec2.generationVolumes.mockResolvedValueOnce([
      { ...volume, state: 'available', attachments: [] },
      { ...volume, id: 'vol-0123456789abcdef2', tags: new Map() },
    ]);
    const generation = f.workspace().generation;
    await expect(f.controller.destroy({ generation })).rejects.toMatchObject({
      code: 'invalid_configuration',
    });
    expect(f.ec2.deleteVolume).not.toHaveBeenCalled();
  });

  it('deletes validated detached volumes concurrently', async () => {
    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.state('terminated');
    const volume = await f.ec2.describeVolume(root.id);
    if (!volume) throw new Error('Test volume missing');
    f.ec2.generationVolumes.mockResolvedValue([
      { ...volume, state: 'available', attachments: [] },
      { ...volume, id: 'vol-0123456789abcdef2', state: 'available', attachments: [] },
    ]);
    const deletion = deferred();
    let started = 0;
    f.ec2.deleteVolume.mockImplementation(async () => {
      started++;
      await deletion.promise;
    });
    const generation = f.workspace().generation;
    const destroying = f.controller.destroy({ generation });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(started).toBe(2);
    } finally {
      deletion.resolve();
    }
    expect(await destroying).toBe('pending');
    expect(f.ec2.deleteVolume).toHaveBeenCalledTimes(2);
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

  it('reads the retained disk without waiting behind a serialized AWS operation', async () => {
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
    const generation = f.workspace().generation;
    holdReads = true;

    const blocked = f.controller.stop(firstAllocation);
    await readStarted;
    let diskResolved = false;
    const disk = f.controller.retainedDisk().then(result => {
      diskResolved = true;
      return result;
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    const resolvedWhileBlocked = diskResolved;
    releaseRead!();
    await blocked;
    await expect(disk).resolves.toEqual({
      generation,
      allocationId: firstAllocation,
      retained: false,
    });
    expect(resolvedWhileBlocked).toBe(true);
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

type GrantFault = 'commit-then-timeout' | 'precommit-429' | 'precommit-502' | 'precommit-timeout';

/** A local stateful stand-in for the stack proxy's per-IP egress grants. */
function faultingStackProxy() {
  const grants = new Set<string>();
  const grantFaults: GrantFault[] = [];
  const revokePending = { count: 0 };
  const grant = vi.fn(async (target: AwsEc2Workspace & { privateIp: string }) => {
    const fault = grantFaults.shift();
    if (fault === 'precommit-429') throw new AwsRequestError(429, 'TooManyRequests');
    if (fault === 'precommit-502') throw new AwsRequestError(502, 'BadGateway');
    if (fault === 'precommit-timeout') throw new AwsRequestError(0, 'EgressGrantTimedOut');
    grants.add(target.privateIp);
    if (fault === 'commit-then-timeout') throw new AwsRequestError(0, 'EgressGrantTimedOut');
  });
  const revoke = vi.fn(async (target?: AwsEc2Workspace & { privateIp: string }) => {
    if (!target) throw new Error('revoke requires a workspace target');
    if (revokePending.count > 0) {
      revokePending.count--;
      return 'pending' as const;
    }
    grants.delete(target.privateIp);
    return 'revoked' as const;
  });
  return { grants, grantFaults, revokePending, grant, revoke };
}

function attachProxy(f: ReturnType<typeof fixture>, proxy: ReturnType<typeof faultingStackProxy>) {
  f.egress.grant.mockImplementation(proxy.grant);
  f.egress.revoke.mockImplementation(proxy.revoke);
  return proxy;
}

describe('EC2 stack-proxy egress grant fault injection', () => {
  it('revokes a committed grant when initial launch loses the grant reply and is destroyed', async () => {
    const f = fixture();
    const proxy = attachProxy(f, faultingStackProxy());
    const ref = await f.controller.reserve(firstAllocation);
    proxy.grantFaults.push('commit-then-timeout');
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({
      code: 'EgressGrantTimedOut',
    });
    expect(proxy.grants.has(privateIp)).toBe(true);
    expect(f.workspace().allocation).toMatchObject({ grantPending: true });
    expect(f.workspace().allocation.granted).toBeUndefined();
    expect(await f.restartController().retireAllocation(firstAllocation)).toBe('pending');
    expect(proxy.grants.size).toBe(0);
    expect(f.ec2.terminate).toHaveBeenCalledExactlyOnceWith(instanceId);
    expect(f.workspace().allocation).toMatchObject({ granted: undefined, grantPending: undefined });
  });

  it('revokes a committed resume grant when an admitted workspace stops after a timed-out grant', async () => {
    const f = fixture();
    const proxy = attachProxy(f, faultingStackProxy());
    const firstRef = await f.controller.reserve(firstAllocation);
    await f.controller.launch(firstRef, startup, 5000);
    await f.controller.confirmAdmission(firstRef);
    f.state('stopped');
    expect(await f.controller.stop(firstAllocation)).toBe('ready');
    expect(proxy.grants.size).toBe(0);
    const resumeRef = await f.controller.reserve(nextAllocation);
    proxy.grantFaults.push('commit-then-timeout');
    await expect(f.controller.launch(resumeRef, startup, 5000)).rejects.toMatchObject({
      code: 'EgressGrantTimedOut',
    });
    expect(f.workspace()).toMatchObject({
      phase: 'starting',
      admitted: true,
      allocation: { grantPending: true },
    });
    expect(f.workspace().allocation.granted).toBeUndefined();
    expect(proxy.grants.has(privateIp)).toBe(true);
    const restarted = f.restartController();
    proxy.revokePending.count = 1;
    expect(await restarted.stop(nextAllocation)).toBe('pending');
    expect(proxy.grants.has(privateIp)).toBe(true);
    expect(f.workspace().phase).toBe('stopping');
    expect(f.workspace().allocation.grantPending).toBe(true);
    expect(await restarted.stop(nextAllocation)).toBe('ready');
    expect(proxy.grants.size).toBe(0);
    expect(f.workspace().phase).toBe('retained');
    expect(f.workspace().allocation).toMatchObject({ granted: undefined, grantPending: undefined });
  });

  it('revokes a committed grant after storage fails before recording granted: true', async () => {
    let failGrantedWrite = true;
    const f = fixture(undefined, {
      beforePut: value => {
        if (failGrantedWrite && value.allocation.granted === true) {
          failGrantedWrite = false;
          throw new Error('simulated Durable Object storage failure');
        }
      },
    });
    const proxy = attachProxy(f, faultingStackProxy());
    const ref = await f.controller.reserve(firstAllocation);
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toThrow(
      'simulated Durable Object storage failure'
    );
    expect(proxy.grants.has(privateIp)).toBe(true);
    expect(f.workspace().allocation.grantPending).toBe(true);
    expect(f.workspace().allocation.granted).toBeUndefined();
    const controller = f.restartController();
    proxy.revokePending.count = 1;
    expect(await controller.retireAllocation(firstAllocation)).toBe('pending');
    expect(proxy.grants.has(privateIp)).toBe(true);
    expect(f.ec2.terminate).not.toHaveBeenCalled();
    expect(await controller.retireAllocation(firstAllocation)).toBe('pending');
    expect(proxy.grants.size).toBe(0);
    expect(f.ec2.terminate).toHaveBeenCalledExactlyOnceWith(instanceId);
    expect(f.workspace().allocation).toMatchObject({ granted: undefined, grantPending: undefined });
  });

  it('promotes a committed grant on reconcile without rewriting grantPending', async () => {
    const puts: AwsEc2Workspace[] = [];
    const f = fixture(undefined, { beforePut: value => puts.push(structuredClone(value)) });
    const proxy = attachProxy(f, faultingStackProxy());
    const ref = await f.controller.reserve(firstAllocation);
    proxy.grantFaults.push('commit-then-timeout');
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({
      code: 'EgressGrantTimedOut',
    });
    expect(puts.filter(value => value.allocation.grantPending === true)).toHaveLength(1);
    const controller = f.restartController();
    expect(await controller.reconcileLaunch(ref)).toEqual({ startSource: 'image' });
    expect(proxy.grants.size).toBe(1);
    expect(proxy.grants.has(privateIp)).toBe(true);
    expect(f.egress.grant).toHaveBeenCalledTimes(2);
    expect(puts.filter(value => value.allocation.grantPending === true)).toHaveLength(1);
    expect(f.workspace().allocation).toMatchObject({ granted: true, grantPending: undefined });
  });

  it('recovers from pre-commit 429/502 on retry and clears pending intent on idempotent teardown', async () => {
    const f = fixture();
    const proxy = attachProxy(f, faultingStackProxy());
    const ref = await f.controller.reserve(firstAllocation);
    proxy.grantFaults.push('precommit-429', 'precommit-502');
    await expect(f.controller.launch(ref, startup, 5000)).rejects.toMatchObject({ status: 429 });
    expect(proxy.grants.size).toBe(0);
    expect(f.workspace().allocation).toMatchObject({ grantPending: true });
    expect(f.workspace().allocation.granted).toBeUndefined();
    await expect(f.restartController().reconcileLaunch(ref)).rejects.toMatchObject({ status: 502 });
    expect(proxy.grants.size).toBe(0);
    expect(f.workspace().allocation).toMatchObject({ grantPending: true });
    expect(await f.restartController().reconcileLaunch(ref)).toEqual({ startSource: 'image' });
    expect(proxy.grants.has(privateIp)).toBe(true);
    expect(f.workspace().allocation).toMatchObject({ granted: true, grantPending: undefined });

    const timeoutFixture = fixture();
    const timeoutProxy = attachProxy(timeoutFixture, faultingStackProxy());
    const timeoutRef = await timeoutFixture.controller.reserve(firstAllocation);
    timeoutProxy.grantFaults.push('precommit-timeout');
    await expect(timeoutFixture.controller.launch(timeoutRef, startup, 5000)).rejects.toMatchObject(
      { code: 'EgressGrantTimedOut' }
    );
    expect(timeoutProxy.grants.size).toBe(0);
    expect(timeoutFixture.workspace().allocation.grantPending).toBe(true);
    expect(await timeoutFixture.restartController().retireAllocation(firstAllocation)).toBe(
      'pending'
    );
    expect(timeoutProxy.grants.size).toBe(0);
    expect(timeoutFixture.egress.revoke).toHaveBeenCalledTimes(1);
    expect(timeoutFixture.ec2.terminate).toHaveBeenCalledExactlyOnceWith(instanceId);
    expect(timeoutFixture.workspace().allocation).toMatchObject({
      granted: undefined,
      grantPending: undefined,
    });
  });

  it('guards grantPending against launch cancellation, unconfirmed admission, and missing privateIp', async () => {
    let active = true;
    const cancelled = fixture(() => {
      if (!active) throw new Error('Launch cancelled');
    });
    const cancelRef = await cancelled.controller.reserve(firstAllocation);
    cancelled.objects.putLaunch.mockImplementationOnce(async (key: string, body: string) => {
      cancelled.documents.set(key, body);
      active = false;
    });
    await expect(cancelled.controller.launch(cancelRef, startup, 5000)).rejects.toThrow(
      'Launch cancelled'
    );
    expect(cancelled.workspace().allocation.grantPending).toBeUndefined();
    expect(cancelled.egress.grant).not.toHaveBeenCalled();

    const f = fixture();
    const ref = await f.controller.reserve(firstAllocation);
    await f.controller.launch(ref, startup, 5000);
    f.workspace().allocation.granted = undefined;
    f.workspace().allocation.grantPending = true;
    await expect(f.controller.validateAdmission(ref)).rejects.toBeInstanceOf(ProviderStoppedError);

    const generation = f.workspace().generation;
    f.workspace().privateIp = undefined;
    await expect(f.controller.stop(firstAllocation)).rejects.toMatchObject({
      code: 'invalid_configuration',
    });
    await expect(f.controller.destroy({ generation })).rejects.toMatchObject({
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
    const get = vi.fn(async (id: string) => operations.get(id));
    const client = vi.fn(async () => ec2);
    const controller = () =>
      createAwsEc2SnapshotCapture({
        storage: {
          get,
          update: async (id, update) => {
            operations.set(id, update(operations.get(id)));
          },
          delete: async id => {
            operations.delete(id);
          },
        },
        client,
        now: () => 1000,
      });
    return { controller, ec2, observed, operations, get, client };
  }

  it('recovers by capture tag after a lost response and publishes only an available, encrypted image', async () => {
    const f = captureFixture();
    f.ec2.createImage.mockRejectedValueOnce(new AwsRequestError(0, 'TransportError'));
    expect(await f.controller().start(captureId, source)).toBe('uncertain');
    expect(f.operations.get(captureId)?.imageId).toBeUndefined();
    expect(await f.controller().start(captureId, source)).toBe('accepted');
    expect(f.ec2.createImage).toHaveBeenCalledTimes(1);
    expect(f.ec2.findImage).toHaveBeenCalledWith(config, { captureId });
    expect(f.get).not.toHaveBeenCalled();
    expect(f.client).toHaveBeenCalledTimes(2);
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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    new AwsRequestError(429, 'RequestLimitExceeded'),
    new AwsRequestError(429, 'Throttling'),
    new AwsRequestError(400, 'RequestLimitExceeded'),
    new AwsRequestError(400, 'InsufficientInstanceCapacity'),
    new AwsRequestError(400, 'InsufficientAddressCapacity'),
    new AwsRequestError(503, 'InsufficientInstanceCapacity'),
  ])('clears the reservation after a retryable rejection (%s)', async rejection => {
    const f = captureFixture();
    f.ec2.createImage.mockRejectedValueOnce(rejection);
    await expect(f.controller().start(captureId, source)).rejects.toBe(rejection);
    expect(f.operations.has(captureId)).toBe(false);
    expect(await f.controller().start(captureId, source)).toBe('accepted');
    expect(f.ec2.createImage).toHaveBeenCalledTimes(2);
  });

  it.each([
    new AwsRequestError(403, 'UnauthorizedOperation'),
    new AwsRequestError(400, 'InvalidParameterValue'),
  ])('keeps the reservation after a permanent rejection (%s)', async rejection => {
    const f = captureFixture();
    f.ec2.findImage.mockResolvedValue(null as unknown as AwsEc2Image);
    f.ec2.createImage.mockRejectedValueOnce(rejection);
    await expect(f.controller().start(captureId, source)).rejects.toBe(rejection);
    expect(f.operations.has(captureId)).toBe(true);
    expect(await f.controller().start(captureId, source)).toBe('uncertain');
    expect(f.ec2.createImage).toHaveBeenCalledTimes(1);
    expect(f.ec2.findImage).toHaveBeenCalledWith(config, { captureId });
  });

  it('discards at once after a definitive rejection without waiting for a missing image', async () => {
    const f = captureFixture();
    f.ec2.findImage.mockResolvedValue(null as unknown as AwsEc2Image);
    f.ec2.createImage.mockRejectedValueOnce(new AwsRequestError(429, 'RequestLimitExceeded'));
    await expect(f.controller().start(captureId, source)).rejects.toMatchObject({ status: 429 });
    expect(await f.controller().discard(captureId)).toBe('done');
    expect(f.ec2.findImage).not.toHaveBeenCalled();
    expect(f.operations.has(captureId)).toBe(false);
  });

  it.each([
    new AwsRequestError(0, 'TransportError'),
    new AwsRequestError(408, 'ProxyTimeout'),
    new AwsRequestError(503, 'ServiceUnavailable'),
    new Error('network reset'),
  ])('keeps the reservation after an uncertain failure (%s)', async failure => {
    const f = captureFixture();
    f.ec2.findImage.mockResolvedValue(null as unknown as AwsEc2Image);
    f.ec2.createImage.mockRejectedValueOnce(failure);
    expect(await f.controller().start(captureId, source)).toBe('uncertain');
    expect(f.operations.has(captureId)).toBe(true);
    expect(await f.controller().start(captureId, source)).toBe('uncertain');
    expect(f.ec2.createImage).toHaveBeenCalledTimes(1);
    expect(f.ec2.findImage).toHaveBeenCalledWith(config, { captureId });
  });

  it('keeps the reservation when recording the accepted image fails', async () => {
    const operations = new Map<string, AwsEc2SnapshotOperation>();
    const ec2 = {
      createImage: vi.fn(async () => environmentImage),
      findImage: vi.fn(async () => null),
      deregisterImage: vi.fn(async () => {}),
    };
    const deleteSpy = vi.fn(async (id: string) => {
      operations.delete(id);
    });
    const controller = createAwsEc2SnapshotCapture({
      storage: {
        get: async id => operations.get(id),
        update: async (id, update) => {
          const next = update(operations.get(id));
          if (next.imageId) throw new Error('storage write failed');
          operations.set(id, next);
        },
        delete: deleteSpy,
      },
      client: async () => ec2,
      now: () => 1000,
    });
    expect(await controller.start(captureId, source)).toBe('uncertain');
    expect(operations.has(captureId)).toBe(true);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('keeps the reservation on a post-response identity mismatch', async () => {
    const operations = new Map<string, AwsEc2SnapshotOperation>();
    const ec2 = {
      createImage: vi.fn(async () => environmentImage),
      findImage: vi.fn(async () => null),
      deregisterImage: vi.fn(async () => {}),
    };
    const deleteSpy = vi.fn(async (id: string) => {
      operations.delete(id);
    });
    let updates = 0;
    const controller = createAwsEc2SnapshotCapture({
      storage: {
        get: async id => operations.get(id),
        update: async (id, update) => {
          updates += 1;
          const current = operations.get(id);
          // Simulate a concurrent writer that already recorded a different image id.
          const next = update(
            updates === 1 ? current : { ...current, imageId: 'ami-0aaaaaaaaaaaaaaa0' }
          );
          operations.set(id, next);
        },
        delete: deleteSpy,
      },
      client: async () => ec2,
      now: () => 1000,
    });
    await expect(controller.start(captureId, source)).rejects.toMatchObject({
      status: 422,
      code: 'Ec2ImageIdentityMismatch',
    });
    expect(operations.has(captureId)).toBe(true);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('keeps the reservation and rethrows when clearing a rejected reservation fails', async () => {
    const operations = new Map<string, AwsEc2SnapshotOperation>();
    const original = new AwsRequestError(429, 'RequestLimitExceeded');
    const deleteSpy = vi.fn(async () => {
      throw new Error('storage unavailable');
    });
    const ec2 = {
      createImage: vi.fn(async () => {
        throw original;
      }),
      findImage: vi.fn(async () => null),
      deregisterImage: vi.fn(async () => {}),
    };
    const warn = vi.fn();
    const withFields = vi.spyOn(logger, 'withFields').mockReturnValue({ warn } as never);
    const controller = createAwsEc2SnapshotCapture({
      storage: {
        get: async id => operations.get(id),
        update: async (id, update) => {
          operations.set(id, update(operations.get(id)));
        },
        delete: deleteSpy,
      },
      client: async () => ec2,
      now: () => 1000,
    });
    await expect(controller.start(captureId, source)).rejects.toBe(original);
    expect(deleteSpy).toHaveBeenCalledWith(captureId);
    expect(operations.has(captureId)).toBe(true);
    expect(withFields).toHaveBeenCalledWith(
      expect.objectContaining({
        logTag: 'aws_ec2_snapshot_reservation_clear_failed',
        provider: 'aws-ec2',
        errorName: 'Error',
      })
    );
    expect(warn).toHaveBeenCalled();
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

describe('EC2 RPC timeout fault injection', () => {
  it('times out a hung configuration RPC before storage mutation and releases the shared serializer', async () => {
    vi.useFakeTimers();
    try {
      const serialize = sharedSerializer();
      const f = fixture(undefined, { rpcTimeoutMs: 25, serialize });
      const hung = deferred<typeof config>();
      const called = deferred<void>();
      f.configuration.mockImplementationOnce(() => {
        called.resolve();
        return hung.promise;
      });
      let settled = false;
      let caught: unknown;
      const reserve = f.controller.reserve(firstAllocation).then(
        value => {
          settled = true;
          caught = value;
        },
        error => {
          settled = true;
          caught = error;
        }
      );
      await called.promise;
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(caught).toMatchObject({ name: 'AwsRequestError', status: 0, code: 'RpcTimedOut' });
      expect(() => f.workspace()).toThrow('Test workspace missing');
      await reserve;
      await expect(f.restartController().reserve(firstAllocation)).resolves.toBeTypeOf('string');
      expect(f.workspace().allocation.id).toBe(firstAllocation);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a hung runtime RPC and releases the shared serializer before trailing launch writes', async () => {
    vi.useFakeTimers();
    try {
      const serialize = sharedSerializer();
      const f = fixture(undefined, { rpcTimeoutMs: 25, serialize });
      const ref = await f.controller.reserve(firstAllocation);
      const hung = deferred<never>();
      const called = deferred<void>();
      f.runtime.mockImplementationOnce(() => {
        called.resolve();
        return hung.promise;
      });
      let settled = false;
      let caught: unknown;
      const launch = f.controller.launch(ref, startup, 5000).then(
        value => {
          settled = true;
          caught = value;
        },
        error => {
          settled = true;
          caught = error;
        }
      );
      await called.promise;
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(caught).toMatchObject({ status: 0, code: 'RpcTimedOut' });
      expect(f.workspace()).toMatchObject({
        phase: 'starting',
        allocation: { deadlineAt: 5000 },
      });
      expect(f.workspace().allocation.document).toBeUndefined();
      expect(f.workspace().instanceId).toBeUndefined();
      await launch;
      await expect(f.restartController().reconcileLaunch(ref)).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a hung tier-support runtime RPC before RunInstances and releases the serializer', async () => {
    vi.useFakeTimers();
    try {
      const serialize = sharedSerializer();
      const f = fixture(undefined, { instanceType: 'c7i.xlarge', rpcTimeoutMs: 25, serialize });
      const ref = await f.controller.reserve(firstAllocation);
      const hung = deferred<void>();
      const called = deferred<void>();
      f.assertTierSupport.mockImplementationOnce(() => {
        called.resolve();
        return hung.promise;
      });
      let settled = false;
      let caught: unknown;
      const launch = f.controller.launch(ref, startup, 5000).then(
        () => {
          settled = true;
        },
        error => {
          settled = true;
          caught = error;
        }
      );
      await called.promise;
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(caught).toMatchObject({ status: 0, code: 'RpcTimedOut' });
      expect(f.ec2.runInstance).not.toHaveBeenCalled();
      expect(f.workspace().submittedAt).toBeUndefined();
      await launch;
      await expect(f.restartController().launch(ref, startup, 5000)).resolves.toEqual({
        startSource: 'image',
      });
      expect(f.ec2.runInstance).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a hung EC2 read without trailing storage writes and releases the shared serializer', async () => {
    vi.useFakeTimers();
    try {
      const serialize = sharedSerializer();
      const f = fixture(undefined, { rpcTimeoutMs: 25, serialize });
      const ref = await f.controller.reserve(firstAllocation);
      await f.controller.launch(ref, startup, 5000);
      await f.controller.confirmAdmission(ref);
      const hung = deferred<AwsEc2Instance | null>();
      const called = deferred<void>();
      f.ec2.describeInstance.mockImplementationOnce(() => {
        called.resolve();
        return hung.promise;
      });
      let settled = false;
      let caught: unknown;
      const stop = f.controller.stop(firstAllocation).then(
        () => {
          settled = true;
        },
        error => {
          settled = true;
          caught = error;
        }
      );
      await called.promise;
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(caught).toMatchObject({ status: 0, code: 'RpcTimedOut' });
      expect(f.workspace()).toMatchObject({
        phase: 'stopping',
        allocation: { granted: true },
      });
      expect(f.ec2.stop).not.toHaveBeenCalled();
      await stop;
      f.state('stopped');
      await expect(f.restartController().stop(firstAllocation)).resolves.toBe('ready');
      expect(f.workspace().phase).toBe('retained');
      expect(f.workspace().allocation).toMatchObject({
        granted: undefined,
        grantPending: undefined,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a hung stack-proxy egress revoke before clearing the grant and releases the serializer', async () => {
    vi.useFakeTimers();
    try {
      const serialize = sharedSerializer();
      const f = fixture(undefined, { rpcTimeoutMs: 25, serialize });
      const ref = await f.controller.reserve(firstAllocation);
      await f.controller.launch(ref, startup, 5000);
      await f.controller.confirmAdmission(ref);
      f.state('stopped');
      const hung = deferred<'pending' | 'revoked'>();
      const called = deferred<void>();
      f.egress.revoke.mockImplementationOnce(() => {
        called.resolve();
        return hung.promise;
      });
      let settled = false;
      let caught: unknown;
      const stop = f.controller.stop(firstAllocation).then(
        () => {
          settled = true;
        },
        error => {
          settled = true;
          caught = error;
        }
      );
      await called.promise;
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(caught).toMatchObject({ status: 0, code: 'RpcTimedOut' });
      expect(f.workspace()).toMatchObject({
        phase: 'stopping',
        allocation: { granted: true },
      });
      expect(f.workspace().allocation.grantPending).toBeUndefined();
      await stop;
      await expect(f.restartController().stop(firstAllocation)).resolves.toBe('ready');
      expect(f.workspace().phase).toBe('retained');
      expect(f.workspace().allocation).toMatchObject({
        granted: undefined,
        grantPending: undefined,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('times out a hung object-store launch write before marking the document ready', async () => {
    vi.useFakeTimers();
    try {
      const serialize = sharedSerializer();
      const f = fixture(undefined, { rpcTimeoutMs: 25, serialize });
      const ref = await f.controller.reserve(firstAllocation);
      const hung = deferred<void>();
      const called = deferred<void>();
      f.objects.putLaunch.mockImplementationOnce(() => {
        called.resolve();
        return hung.promise;
      });
      let settled = false;
      let caught: unknown;
      const launch = f.controller.launch(ref, startup, 5000).then(
        () => {
          settled = true;
        },
        error => {
          settled = true;
          caught = error;
        }
      );
      await called.promise;
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();
      expect(settled).toBe(true);
      expect(caught).toMatchObject({ status: 0, code: 'RpcTimedOut' });
      expect(f.workspace().allocation.document).toBe('pending');
      expect(f.events).toEqual(['run']);
      await launch;
      await expect(f.restartController().launch(ref, startup, 5000)).resolves.toEqual({
        startSource: 'image',
      });
      expect(f.workspace().allocation.document).toBe('ready');
      expect(f.workspace().phase).toBe('active');
    } finally {
      vi.useRealTimers();
    }
  });
});
