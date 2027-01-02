import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import type { AwsStackProxyMessage } from '@kilocode/worker-utils/aws-stack-proxy';
import type { InstanceNetworkState, ProxyControlAws } from './proxy-aws.js';
import { createProxyControlAws } from './proxy-aws.js';
import {
  CommandTimeoutError,
  configureKernelAddress,
  DEFAULT_COMMAND_TIMEOUT_MS,
  DEFAULT_RECONCILE_INTERVAL_MS,
  DEFAULT_RESTART_TIMEOUT_MS,
  hasKernelAddress,
  isProxyServiceRunning,
  proxyClaimBoot,
  proxyClaimReconcile,
  proxyClaimReconcileLoop,
  proxyClaimSignal,
  removeKernelAddress,
  restartProxyService,
  type ProxyClaimDeps,
} from './proxy-claim.js';
import { createStackLink, type LinkSocket } from './stack-link.js';
const config = {
  installationId: '00000000-0000-4000-8000-000000000001',
  proxyAddress: '10.84.0.10',
  egressAllocationId: 'eipalloc-0123456789abcdef0',
  publicSubnetId: 'subnet-0123456789abcdef0',
  stackName: 'kilo-test-stack',
  proxyResourceId: 'ProxyInstance',
};

const identity = {
  accountId: '123456789012',
  region: 'us-east-1' as const,
  instanceId: 'i-0123456789abcdef0',
};

function createFixture(
  overrides: {
    initialState?: InstanceNetworkState;
    expectedIpFile?: string;
    ready?: boolean;
  } = {}
) {
  let state: InstanceNetworkState = overrides.initialState ?? {
    interfaceId: 'eni-0123456789abcdef0',
    primaryPrivateIp: '10.84.0.25',
    localIpv4s: ['10.84.0.25'],
    publicIp: '198.51.100.42',
  };
  let storedExpectedIp = overrides.expectedIpFile;
  let ready = overrides.ready ?? false;
  let signaled = false;
  let currentTime = 0;
  let running = true;
  let claimConfirmed = false;
  let claimYielded = false;

  const aws: ProxyControlAws = {
    describeAddress: vi.fn(async () => ({
      allocationId: config.egressAllocationId,
      publicIp: '203.0.113.7',
    })),
    describeNetworkInterfacesByPrivateIp: vi.fn(async () =>
      state.localIpv4s.includes(config.proxyAddress)
        ? [
            {
              networkInterfaceId: state.interfaceId,
              privateIps: [...state.localIpv4s],
            },
          ]
        : []
    ),
    assignPrivateIpAddress: vi.fn(async (_eni, ip) => {
      if (!state.localIpv4s.includes(ip))
        state = { ...state, localIpv4s: [...state.localIpv4s, ip] };
    }),
    unassignPrivateIpAddress: vi.fn(async (_eni, ip) => {
      state = { ...state, localIpv4s: state.localIpv4s.filter(x => x !== ip) };
    }),
    associateAddress: vi.fn(async () => {
      state = { ...state, publicIp: '203.0.113.7' };
    }),
    signalResource: vi.fn(async () => {}),
    readParameter: vi.fn(async () => undefined),
  };

  const configureLocalAddress = vi.fn(async () => {});
  const removeLocalAddress = vi.fn(async () => {});
  const restartProxy = vi.fn(async () => {});
  const removeReadyMarker = vi.fn(async () => {
    ready = false;
  });
  const writeSignalMarker = vi.fn(async () => {
    signaled = true;
  });
  const writeClaimConfirmed = vi.fn(async () => {
    claimConfirmed = true;
  });
  const writeClaimYielded = vi.fn(async () => {
    claimYielded = true;
  });
  const removeClaimYielded = vi.fn(async () => {
    claimYielded = false;
  });

  const deps: ProxyClaimDeps = {
    config,
    identity,
    networkState: async () => state,
    aws,
    configureLocalAddress,
    removeLocalAddress,
    writeExpectedEgressIp: async (_path, ip) => {
      storedExpectedIp = ip;
    },
    readExpectedEgressIp: async () => storedExpectedIp,
    hasReadyMarker: async () => ready,
    removeReadyMarker,
    writeSignalMarker,
    hasSignalMarker: async () => signaled,
    hasClaimConfirmed: async () => claimConfirmed,
    writeClaimConfirmed,
    hasClaimYielded: async () => claimYielded,
    writeClaimYielded,
    removeClaimYielded,
    restartProxy,
    proxyRunning: async () => running,
    sleep: async ms => {
      currentTime += ms;
    },
    now: () => currentTime,
  };

  return {
    deps,
    aws,
    configureLocalAddress,
    removeLocalAddress,
    restartProxy,
    removeReadyMarker,
    writeSignalMarker,
    writeClaimConfirmed,
    writeClaimYielded,
    removeClaimYielded,
    setState(next: InstanceNetworkState) {
      state = next;
    },
    setReady(value: boolean) {
      ready = value;
    },
    setProxyRunning(value: boolean) {
      running = value;
    },
    setClaimConfirmed(value: boolean) {
      claimConfirmed = value;
    },
    getExpectedIp: () => storedExpectedIp,
  };
}

type TwoEniHost = 'old' | 'new';

const SHARED_EIP = '203.0.113.7';
const PERSISTENT_SIGNAL_FILE = '/var/lib/kilo-proxy/signal-complete';
const PERSISTENT_YIELDED_FILE = '/var/lib/kilo-proxy/claim-yielded';
const VOLATILE_EXPECTED_IP_FILE = '/run/kilo-proxy/expected-egress-ip';
const VOLATILE_CONFIRMED_FILE = '/run/kilo-proxy/claim-confirmed';

/**
 * Isolated local two-ENI claim fixture. EC2 ownership and the Elastic IP association are shared
 * across both ENIs, while each host has its own filesystem view in which /run is wiped on reboot.
 * Faults are deterministic: a reboot clears /run and local /32 state, IMDS can be made stale, and
 * a peer ENI can win a claim between DescribeNetworkInterfaces and AssignPrivateIpAddress.
 */
function createTwoEniFixture(
  options: {
    actor?: TwoEniHost;
    oldPrivateIps?: string[];
    newPrivateIps?: string[];
    eipOwner?: TwoEniHost | null;
    ready?: boolean;
  } = {}
) {
  const actor = options.actor ?? 'old';
  const enis: Record<
    TwoEniHost,
    { interfaceId: string; hostInstanceId: string; primaryPrivateIp: string; privateIps: string[] }
  > = {
    old: {
      interfaceId: 'eni-old',
      hostInstanceId: 'i-old',
      primaryPrivateIp: '10.84.0.20',
      privateIps: options.oldPrivateIps ?? ['10.84.0.20'],
    },
    new: {
      interfaceId: 'eni-new',
      hostInstanceId: 'i-new',
      primaryPrivateIp: '10.84.0.30',
      privateIps: options.newPrivateIps ?? ['10.84.0.30'],
    },
  };
  let eipOwner: TwoEniHost | null = options.eipOwner ?? null;
  const files = new Map<string, string>();
  const localAddresses = new Set<string>();
  let ready = options.ready ?? false;
  const running = true;
  let staleImds = false;
  let staleDescribeNetworkInterfaces = false;
  let pendingRaceWinner: TwoEniHost | undefined;
  let pendingAssociateWinner: TwoEniHost | undefined;
  const autoPublicIps: Partial<Record<TwoEniHost, string>> = {};
  let currentTime = 0;

  const hostEntries = () => Object.entries(enis) as Array<[TwoEniHost, (typeof enis)[TwoEniHost]]>;
  const hostByInterface = (interfaceId: string) =>
    hostEntries().find(([, eni]) => eni.interfaceId === interfaceId)?.[0];
  const hostByPrivateIp = (ip: string) =>
    hostEntries().find(([, eni]) => eni.privateIps.includes(ip))?.[0];

  const aws: ProxyControlAws = {
    describeAddress: vi.fn(async () => ({
      allocationId: config.egressAllocationId,
      publicIp: SHARED_EIP,
      ...(eipOwner
        ? {
            associationId: 'eipassoc-0123456789abcdef0',
            instanceId: enis[eipOwner].hostInstanceId,
            networkInterfaceId: enis[eipOwner].interfaceId,
            privateIpAddress: enis[eipOwner].primaryPrivateIp,
          }
        : {}),
    })),
    describeNetworkInterfacesByPrivateIp: vi.fn(async (_subnetId, privateIp) =>
      hostEntries()
        .filter(([host]) => !staleDescribeNetworkInterfaces || host !== actor)
        .filter(([, eni]) => eni.privateIps.includes(privateIp))
        .map(([, eni]) => ({
          networkInterfaceId: eni.interfaceId,
          privateIps: [...eni.privateIps],
        }))
    ),
    assignPrivateIpAddress: vi.fn(async (interfaceId, privateIp, allowReassignment) => {
      const target = hostByInterface(interfaceId);
      if (!target) throw new Error(`Unknown interface ${interfaceId}`);
      if (pendingRaceWinner) {
        const winner = pendingRaceWinner;
        pendingRaceWinner = undefined;
        if (!enis[winner].privateIps.includes(privateIp)) {
          enis[winner].privateIps.push(privateIp);
        }
        throw new Error('InvalidIPAddress.InUse');
      }
      const currentOwner = hostByPrivateIp(privateIp);
      if (currentOwner && currentOwner !== target) {
        if (!allowReassignment) throw new Error('InvalidIPAddress.InUse');
        enis[currentOwner].privateIps = enis[currentOwner].privateIps.filter(
          ip => ip !== privateIp
        );
      }
      if (!enis[target].privateIps.includes(privateIp)) {
        enis[target].privateIps.push(privateIp);
      }
    }),
    unassignPrivateIpAddress: vi.fn(async (interfaceId, privateIp) => {
      const target = hostByInterface(interfaceId);
      if (target) {
        enis[target].privateIps = enis[target].privateIps.filter(ip => ip !== privateIp);
      }
    }),
    associateAddress: vi.fn(async (_allocationId, interfaceId, _privateIp, allowReassociation) => {
      const target = hostByInterface(interfaceId);
      if (!target) throw new Error(`Unknown interface ${interfaceId}`);
      if (pendingAssociateWinner) {
        const winner = pendingAssociateWinner;
        pendingAssociateWinner = undefined;
        eipOwner = winner;
        if (!allowReassociation) throw new Error('Resource.AlreadyAssociated');
      }
      if (eipOwner && eipOwner !== target && !allowReassociation) {
        throw new Error('Resource.AlreadyAssociated');
      }
      eipOwner = target;
    }),
    signalResource: vi.fn(async () => {}),
    readParameter: vi.fn(async () => undefined),
  };

  const configureLocalAddress = vi.fn(async (address: string) => {
    localAddresses.add(address);
  });
  const removeLocalAddress = vi.fn(async (address: string) => {
    localAddresses.delete(address);
  });
  const restartProxy = vi.fn(async () => {});
  const removeReadyMarker = vi.fn(async () => {
    ready = false;
  });
  const writeSignalMarker = vi.fn(async (path: string) => {
    files.set(path, new Date().toISOString());
  });
  const writeClaimConfirmed = vi.fn(async (path: string) => {
    files.set(path, new Date().toISOString());
  });
  const writeClaimYielded = vi.fn(async (path: string) => {
    files.set(path, new Date().toISOString());
  });
  const removeClaimYielded = vi.fn(async (path: string) => {
    files.delete(path);
  });

  const deps: ProxyClaimDeps = {
    config,
    identity: {
      ...identity,
      instanceId: enis[actor].hostInstanceId,
    },
    networkState: async () => {
      const eni = enis[actor];
      if (staleImds) {
        return {
          interfaceId: eni.interfaceId,
          primaryPrivateIp: eni.primaryPrivateIp,
          localIpv4s: [eni.primaryPrivateIp],
        };
      }
      return {
        interfaceId: eni.interfaceId,
        primaryPrivateIp: eni.primaryPrivateIp,
        localIpv4s: [...eni.privateIps],
        publicIp: eipOwner === actor ? SHARED_EIP : autoPublicIps[actor],
      };
    },
    aws,
    configureLocalAddress,
    removeLocalAddress,
    writeExpectedEgressIp: async (path, publicIp) => {
      files.set(path, publicIp);
    },
    readExpectedEgressIp: async path => files.get(path),
    hasReadyMarker: async () => ready,
    removeReadyMarker,
    writeSignalMarker,
    hasSignalMarker: async path => files.has(path),
    hasClaimConfirmed: async path => files.has(path),
    writeClaimConfirmed,
    hasClaimYielded: async path => files.has(path),
    writeClaimYielded,
    removeClaimYielded,
    restartProxy,
    proxyRunning: async () => running,
    sleep: async ms => {
      currentTime += ms;
    },
    now: () => currentTime,
    imdsConfirmTimeoutMs: 2_000,
  };

  return {
    deps,
    aws,
    files,
    localAddresses,
    configureLocalAddress,
    removeLocalAddress,
    restartProxy,
    writeSignalMarker,
    writeClaimConfirmed,
    writeClaimYielded,
    removeClaimYielded,
    enis,
    setReady(value: boolean) {
      ready = value;
    },
    setStaleImds(value: boolean) {
      staleImds = value;
    },
    setStaleDescribeNetworkInterfaces(value: boolean) {
      staleDescribeNetworkInterfaces = value;
    },
    setEipOwner(value: TwoEniHost | null) {
      eipOwner = value;
    },
    getEipOwner: () => eipOwner,
    movePrivateIp(privateIp: string, to: TwoEniHost) {
      const currentOwner = hostByPrivateIp(privateIp);
      if (currentOwner) {
        enis[currentOwner].privateIps = enis[currentOwner].privateIps.filter(
          ip => ip !== privateIp
        );
      }
      if (!enis[to].privateIps.includes(privateIp)) enis[to].privateIps.push(privateIp);
    },
    releasePrivateIp(privateIp: string) {
      const currentOwner = hostByPrivateIp(privateIp);
      if (currentOwner) {
        enis[currentOwner].privateIps = enis[currentOwner].privateIps.filter(
          ip => ip !== privateIp
        );
      }
    },
    raceNextAssignTo(winner: TwoEniHost) {
      pendingRaceWinner = winner;
    },
    raceNextAssociateTo(winner: TwoEniHost) {
      pendingAssociateWinner = winner;
    },
    setAutoPublicIp(host: TwoEniHost, ip: string | undefined) {
      if (ip === undefined) delete autoPublicIps[host];
      else autoPublicIps[host] = ip;
    },
    reboot() {
      for (const path of [...files.keys()]) {
        if (path.startsWith('/run/')) files.delete(path);
      }
      localAddresses.clear();
      ready = false;
    },
    clearAwsCalls() {
      vi.mocked(aws.describeAddress).mockClear();
      vi.mocked(aws.describeNetworkInterfacesByPrivateIp).mockClear();
      vi.mocked(aws.assignPrivateIpAddress).mockClear();
      vi.mocked(aws.unassignPrivateIpAddress).mockClear();
      vi.mocked(aws.associateAddress).mockClear();
      vi.mocked(aws.signalResource).mockClear();
      vi.mocked(aws.readParameter).mockClear();
    },
  };
}

describe('Option B proxy claim, signal, and rollback reclaim', () => {
  it('boot runs preflight on ephemeral IP, claims .10 and EIP, confirms via IMDS, and writes expected IP', async () => {
    const f = createFixture();
    const result = await proxyClaimBoot(f.deps);
    expect(result).toEqual({
      interfaceId: 'eni-0123456789abcdef0',
      expectedEgressIp: '203.0.113.7',
    });
    expect(f.aws.describeAddress).toHaveBeenCalledWith(config.egressAllocationId);
    expect(f.aws.readParameter).toHaveBeenCalledWith(`/kilo/${config.installationId}/proxy-ca`);
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledWith(
      'eni-0123456789abcdef0',
      '10.84.0.10',
      true
    );
    expect(f.aws.associateAddress).toHaveBeenCalledWith(
      config.egressAllocationId,
      'eni-0123456789abcdef0',
      '10.84.0.25',
      true
    );
    expect(f.configureLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.getExpectedIp()).toBe('203.0.113.7');
  });

  it('boot preflight failure signals FAILURE immediately without ever touching .10 or EIP', async () => {
    const f = createFixture();
    vi.mocked(f.aws.readParameter).mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(proxyClaimBoot(f.deps)).rejects.toThrow('AccessDenied');
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    // Nothing was claimed, so the live proxy keeps its ready marker and local address.
    expect(f.removeReadyMarker).not.toHaveBeenCalled();
    expect(f.removeLocalAddress).not.toHaveBeenCalled();
    expect(f.aws.signalResource).toHaveBeenCalledWith(
      config.stackName,
      config.proxyResourceId,
      identity.instanceId,
      'FAILURE'
    );
  });

  it('boot failure after assigning .10 unassigns .10 and signals FAILURE so CFN rolls back cleanly', async () => {
    const f = createFixture();
    vi.mocked(f.aws.associateAddress).mockRejectedValueOnce(new Error('AssociateAddress failed'));
    await expect(proxyClaimBoot(f.deps)).rejects.toThrow('AssociateAddress failed');
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith(
      'eni-0123456789abcdef0',
      '10.84.0.10'
    );
    expect(f.removeLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.aws.signalResource).toHaveBeenCalledWith(
      config.stackName,
      config.proxyResourceId,
      identity.instanceId,
      'FAILURE'
    );
  });

  it('signal waits for ready marker and IMDS ownership before signaling SUCCESS', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
      ready: true,
    });
    await expect(proxyClaimSignal(f.deps)).resolves.toEqual({ signaled: 'SUCCESS' });
    expect(f.aws.signalResource).toHaveBeenCalledWith(
      config.stackName,
      config.proxyResourceId,
      identity.instanceId,
      'SUCCESS'
    );
  });

  it('signal timeout releases .10 and signals FAILURE', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
      ready: false,
    });
    await expect(proxyClaimSignal({ ...f.deps, signalTimeoutMs: 2_000 })).rejects.toThrow(
      'Proxy did not become ready'
    );
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith(
      'eni-0123456789abcdef0',
      '10.84.0.10'
    );
    expect(f.aws.signalResource).toHaveBeenCalledWith(
      config.stackName,
      config.proxyResourceId,
      identity.instanceId,
      'FAILURE'
    );
  });

  it('signal retries a transient SUCCESS rejection without failing the creating stack', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
      ready: true,
    });
    vi.mocked(f.aws.signalResource).mockRejectedValueOnce(
      new AwsRequestError(503, 'ServiceUnavailable')
    );

    await expect(proxyClaimSignal(f.deps)).resolves.toEqual({ signaled: 'SUCCESS' });
    expect(f.aws.signalResource).toHaveBeenCalledTimes(2);
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual([
      'SUCCESS',
      'SUCCESS',
    ]);
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.removeLocalAddress).not.toHaveBeenCalled();
  });

  it('a completed-stack reboot treats a rejected signal as done and keeps the healthy proxy', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
      ready: true,
    });
    vi.mocked(f.aws.signalResource).mockRejectedValueOnce(
      new AwsRequestError(400, 'ValidationError')
    );

    await expect(proxyClaimSignal(f.deps)).resolves.toEqual({ signaled: 'skipped' });
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.removeLocalAddress).not.toHaveBeenCalled();
    expect(f.removeReadyMarker).not.toHaveBeenCalled();
    expect(f.writeSignalMarker).toHaveBeenCalledTimes(1);
    // The next boot reads the marker, so it never waits for readiness or calls CloudFormation.
    vi.mocked(f.aws.signalResource).mockClear();
    await expect(proxyClaimSignal(f.deps)).resolves.toEqual({ signaled: 'skipped' });
    expect(f.aws.signalResource).not.toHaveBeenCalled();
  });

  it('reads a raw CloudFormation XML rejection through the signal client', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
      ready: true,
    });
    const role = {
      identity: async () => identity,
      networkState: async () => ({
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      }),
      credentials: async () => ({
        accessKeyId: 'ASIATEST000000000000',
        secretAccessKey: 'test-secret',
        sessionToken: 'test-session',
      }),
    };
    const fetch = vi.fn(
      async () =>
        new Response(
          '<ErrorResponse xmlns="http://cloudformation.amazonaws.com/doc/2010-05-15/"><Error><Type>Sender</Type><Code>ValidationError</Code><Message>Stack is not in a state that can be signaled</Message></Error><RequestId>request-id</RequestId></ErrorResponse>',
          { status: 400 }
        )
    );
    const aws = createProxyControlAws({ role, identity, fetch });

    await expect(
      aws.signalResource(config.stackName, config.proxyResourceId, identity.instanceId, 'SUCCESS')
    ).rejects.toMatchObject({ code: 'ValidationError' });
    // The boot treats that recognized rejection as a completed stack and keeps the healthy proxy.
    await expect(proxyClaimSignal({ ...f.deps, aws })).resolves.toEqual({ signaled: 'skipped' });
    expect(f.removeLocalAddress).not.toHaveBeenCalled();
    expect(f.writeSignalMarker).toHaveBeenCalledTimes(1);
  });

  it('a rejected FAILURE signal on a finished stack leaves its address and EIP alone', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
      ready: false,
    });
    vi.mocked(f.aws.signalResource).mockRejectedValue(new AwsRequestError(400, 'ValidationError'));

    await expect(proxyClaimSignal({ ...f.deps, signalTimeoutMs: 2_000 })).resolves.toEqual({
      signaled: 'skipped',
    });
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.removeLocalAddress).not.toHaveBeenCalled();
    expect(f.writeSignalMarker).toHaveBeenCalledTimes(1);
  });

  it('signal retries a transient FAILURE rejection and releases .10 once signaling succeeds', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
      ready: false,
    });
    vi.mocked(f.aws.signalResource)
      .mockRejectedValueOnce(new AwsRequestError(503, 'ServiceUnavailable'))
      .mockResolvedValueOnce(undefined);

    await expect(proxyClaimSignal({ ...f.deps, signalTimeoutMs: 2_000 })).rejects.toThrow(
      'Proxy did not become ready'
    );
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual([
      'FAILURE',
      'FAILURE',
    ]);
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith(
      'eni-0123456789abcdef0',
      '10.84.0.10'
    );
    expect(f.removeLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.removeReadyMarker).toHaveBeenCalledTimes(1);
  });

  it('signal exhausts bounded FAILURE retries on persistent 503 and releases .10 for peer reclaim', async () => {
    const f = createTwoEniFixture({
      actor: 'old',
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
      ready: false,
    });
    vi.mocked(f.aws.signalResource).mockRejectedValue(
      new AwsRequestError(503, 'ServiceUnavailable')
    );

    await expect(proxyClaimSignal({ ...f.deps, signalTimeoutMs: 2_000 })).rejects.toThrow(
      'Proxy did not become ready'
    );
    const failureCalls = vi
      .mocked(f.aws.signalResource)
      .mock.calls.filter(call => call[3] === 'FAILURE');
    expect(failureCalls).toHaveLength(5);
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.files.has(PERSISTENT_SIGNAL_FILE)).toBe(false);

    // The released address is unassigned, so a healthy peer can reclaim it without reassignment.
    await f.aws.assignPrivateIpAddress('eni-new', '10.84.0.10', false);
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
  });

  it('signal treats a transient 503 followed by 400 ValidationError as a completed stack', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
      ready: false,
    });
    vi.mocked(f.aws.signalResource)
      .mockRejectedValueOnce(new AwsRequestError(503, 'ServiceUnavailable'))
      .mockRejectedValueOnce(new AwsRequestError(400, 'ValidationError'));

    await expect(proxyClaimSignal({ ...f.deps, signalTimeoutMs: 2_000 })).resolves.toEqual({
      signaled: 'skipped',
    });
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual([
      'FAILURE',
      'FAILURE',
    ]);
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.removeLocalAddress).not.toHaveBeenCalled();
    expect(f.removeReadyMarker).not.toHaveBeenCalled();
    expect(f.writeSignalMarker).toHaveBeenCalledTimes(1);
  });

  it('signal fails fast on a non-retryable FAILURE rejection and still releases .10', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
      ready: false,
    });
    vi.mocked(f.aws.signalResource).mockRejectedValue(new AwsRequestError(403, 'AccessDenied'));

    await expect(proxyClaimSignal({ ...f.deps, signalTimeoutMs: 2_000 })).rejects.toThrow(
      'Proxy did not become ready'
    );
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual(['FAILURE']);
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith(
      'eni-0123456789abcdef0',
      '10.84.0.10'
    );
    expect(f.removeLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.removeReadyMarker).toHaveBeenCalledTimes(1);
  });

  it('boot rollback retries a transient FAILURE signal rejection', async () => {
    const f = createFixture();
    vi.mocked(f.aws.associateAddress).mockRejectedValueOnce(new Error('AssociateAddress failed'));
    vi.mocked(f.aws.signalResource).mockRejectedValueOnce(new AwsRequestError(502, 'BadGateway'));

    await expect(proxyClaimBoot(f.deps)).rejects.toThrow('AssociateAddress failed');
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual([
      'FAILURE',
      'FAILURE',
    ]);
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith(
      'eni-0123456789abcdef0',
      '10.84.0.10'
    );
  });

  it('reconcile makes zero AWS calls when healthy', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
    });
    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'healthy' });
    expect(f.aws.describeAddress).not.toHaveBeenCalled();
    expect(f.aws.describeNetworkInterfacesByPrivateIp).not.toHaveBeenCalled();
    expect(f.configureLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.restartProxy).not.toHaveBeenCalled();
  });

  it('reconcile starts the proxy after a boot claim failed and marks ownership so the retry cannot take over', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.25',
        localIpv4s: ['10.84.0.25', '10.84.0.10'],
        publicIp: '203.0.113.7',
      },
      expectedIpFile: '203.0.113.7',
    });
    // The ENI kept both addresses, but kilo-proxy.service never started because the claim unit
    // failed. Reconciliation must recover the proxy, not only the local address.
    f.setProxyRunning(false);
    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'started' });
    expect(f.writeClaimConfirmed).toHaveBeenCalledTimes(1);
    expect(f.writeClaimConfirmed.mock.invocationCallOrder[0]).toBeLessThan(
      f.restartProxy.mock.invocationCallOrder[0]
    );

    // Starting the proxy pulls the failed claim unit in again. Its boot mode must do no AWS work,
    // so it cannot reassign .10 with AllowReassignment=true and take it from a replacement.
    vi.mocked(f.aws.describeAddress).mockClear();
    vi.mocked(f.aws.readParameter).mockClear();
    vi.mocked(f.aws.assignPrivateIpAddress).mockClear();
    vi.mocked(f.aws.associateAddress).mockClear();
    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'reconcile-confirmed' });
    expect(f.aws.describeAddress).not.toHaveBeenCalled();
    expect(f.aws.readParameter).not.toHaveBeenCalled();
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
  });

  it('reconcile yields cleanly while another ENI owns .10 during a healthy update', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-old',
        primaryPrivateIp: '10.84.0.20',
        localIpv4s: ['10.84.0.20'],
        publicIp: '198.51.100.77',
      },
      expectedIpFile: '203.0.113.7',
    });
    vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockResolvedValueOnce([
      { networkInterfaceId: 'eni-new', privateIps: ['10.84.0.30', '10.84.0.10'] },
    ]);
    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'yielded', ownerEni: 'eni-new' });
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.removeLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.writeClaimYielded).toHaveBeenCalledTimes(1);

    // The next release update restarts the proxy, which retries the failed claim unit. The yield
    // marker keeps that boot from taking .10 back from the healthy replacement.
    vi.mocked(f.aws.describeAddress).mockClear();
    vi.mocked(f.aws.assignPrivateIpAddress).mockClear();
    vi.mocked(f.aws.associateAddress).mockClear();
    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.aws.describeAddress).not.toHaveBeenCalled();
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
  });

  it('reconcile clears the yield marker once this ENI owns .10 again', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-old',
        primaryPrivateIp: '10.84.0.20',
        localIpv4s: ['10.84.0.20'],
        publicIp: '198.51.100.77',
      },
      expectedIpFile: '203.0.113.7',
    });
    vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockResolvedValueOnce([
      { networkInterfaceId: 'eni-new', privateIps: ['10.84.0.30', '10.84.0.10'] },
    ]);
    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'yielded', ownerEni: 'eni-new' });
    expect(f.removeClaimYielded).not.toHaveBeenCalled();

    f.setState({
      interfaceId: 'eni-old',
      primaryPrivateIp: '10.84.0.20',
      localIpv4s: ['10.84.0.20', '10.84.0.10'],
      publicIp: '203.0.113.7',
    });
    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'healthy' });
    expect(f.removeClaimYielded).toHaveBeenCalledTimes(1);
  });

  it('reconcile reclaims .10 (without AllowReassignment) and EIP immediately after rollback frees .10', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.20',
        localIpv4s: ['10.84.0.20'],
        publicIp: '198.51.100.77',
      },
      expectedIpFile: '203.0.113.7',
    });
    vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockResolvedValueOnce([]);
    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'reclaimed' });
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledWith(
      'eni-0123456789abcdef0',
      '10.84.0.10',
      false
    );
    expect(f.aws.associateAddress).toHaveBeenCalledWith(
      config.egressAllocationId,
      'eni-0123456789abcdef0',
      '10.84.0.20',
      false
    );
    expect(f.writeClaimConfirmed).toHaveBeenCalledTimes(1);
    expect(f.writeClaimConfirmed.mock.invocationCallOrder[0]).toBeLessThan(
      f.restartProxy.mock.invocationCallOrder[0]
    );
    expect(f.restartProxy).toHaveBeenCalledTimes(1);
  });

  it('reconcile reassociates EIP when our own ENI holds .10 without the EIP', async () => {
    const f = createFixture({
      initialState: {
        interfaceId: 'eni-0123456789abcdef0',
        primaryPrivateIp: '10.84.0.20',
        localIpv4s: ['10.84.0.20', '10.84.0.10'],
        publicIp: '198.51.100.77',
      },
      expectedIpFile: '203.0.113.7',
    });
    vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockResolvedValueOnce([
      { networkInterfaceId: 'eni-0123456789abcdef0', privateIps: ['10.84.0.20', '10.84.0.10'] },
    ]);
    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'reassociated_eip' });
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.associateAddress).toHaveBeenCalledWith(
      config.egressAllocationId,
      'eni-0123456789abcdef0',
      '10.84.0.20',
      false
    );
    expect(f.restartProxy).toHaveBeenCalledTimes(1);
  });

  it('exercises fresh v2 stack boot: unassociated EIP + missing proxy CA -> DO handshake -> ready marker -> CFN SUCCESS', async () => {
    const f = createFixture();
    // Fresh stack: newly created EIP is unassociated and /kilo/<id>/proxy-ca does not exist yet.
    vi.mocked(f.aws.describeAddress).mockResolvedValue({
      allocationId: config.egressAllocationId,
      publicIp: '203.0.113.7',
    });
    vi.mocked(f.aws.readParameter).mockResolvedValue(undefined);

    const boot = await proxyClaimBoot(f.deps);
    if ('skipped' in boot) throw new Error('expected a fresh boot claim');
    expect(boot.expectedEgressIp).toBe('203.0.113.7');

    // Simulated stack-proxy WebSocket handshake completing against a pre-configured DO.
    let activeSocket:
      | {
          socket: LinkSocket;
          emit(type: string, event: unknown): void;
        }
      | undefined;
    const linkController = new AbortController();
    const link = createStackLink({
      origin: 'https://worker.example.com',
      installationId: config.installationId,
      proxyVersion: 'baked',
      generation: crypto.randomUUID(),
      prove: async nonce => ({
        nonce,
        date: '20261208T000000Z',
        sessionToken: 'token',
        authorization: 'AWS4-HMAC-SHA256 Credential=test',
      }),
      upstream: async () => new Response('ok'),
      readSecret: async () => 'secret',
      onReady: () => {
        f.setReady(true);
      },
      connect: () => {
        const listeners = new Map<string, Array<(event: unknown) => void>>();
        const socket: LinkSocket = {
          readyState: 1,
          addEventListener(type, listener) {
            const list = listeners.get(type) ?? [];
            list.push(listener as (event: unknown) => void);
            listeners.set(type, list);
          },
          send(data) {
            const parsed = JSON.parse(data) as AwsStackProxyMessage;
            if (parsed.type === 'proof') {
              for (const fn of listeners.get('message') ?? []) {
                fn({
                  data: JSON.stringify({
                    type: 'snapshot',
                    grants: [],
                    freshForMs: 30_000,
                  }),
                });
              }
            }
          },
          close(code = 1000) {
            for (const fn of listeners.get('close') ?? []) fn({ code });
          },
        };
        activeSocket = {
          socket,
          emit(type, event) {
            for (const fn of listeners.get(type) ?? []) fn(event);
          },
        };
        queueMicrotask(() => {
          activeSocket?.emit('message', {
            data: JSON.stringify({ type: 'challenge', nonce: 'n'.repeat(43) }),
          });
        });
        return socket;
      },
    });
    let signalClock = 0;
    const runPromise = link.run(linkController.signal);
    const signaled = await proxyClaimSignal({
      ...f.deps,
      now: () => signalClock,
      sleep: async ms => {
        signalClock += ms;
        const { promise, resolve } = Promise.withResolvers<void>();
        setImmediate(resolve);
        await promise;
      },
    });
    expect(signaled).toEqual({ signaled: 'SUCCESS' });
    expect(f.aws.signalResource).toHaveBeenCalledWith(
      config.stackName,
      config.proxyResourceId,
      identity.instanceId,
      'SUCCESS'
    );
    linkController.abort();
    await runPromise;
  });
});

describe('Option B persistent yield fence and post-signal reboots', () => {
  it('yielded old proxy reboots while replacement owns .10 and EIP without stealing the addresses', async () => {
    const f = createTwoEniFixture({
      newPrivateIps: ['10.84.0.30', '10.84.0.10'],
      eipOwner: 'new',
      ready: true,
    });
    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'yielded', ownerEni: 'eni-new' });
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    f.clearAwsCalls();
    f.reboot();

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.aws.describeAddress).not.toHaveBeenCalled();
    expect(f.aws.describeNetworkInterfacesByPrivateIp).not.toHaveBeenCalled();
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.signalResource).not.toHaveBeenCalled();
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.getEipOwner()).toBe('new');
  });

  it('already-signaled old proxy displaced and rebooted before reconcile yields instead of stealing', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
      ready: true,
    });
    await expect(proxyClaimSignal(f.deps)).resolves.toEqual({ signaled: 'SUCCESS' });
    expect(f.files.has(PERSISTENT_SIGNAL_FILE)).toBe(true);

    // A replacement claims both addresses while the old proxy is still running, before its
    // 15s reconcile timer observes the displacement, so no yield marker exists yet.
    f.movePrivateIp('10.84.0.10', 'new');
    f.setEipOwner('new');
    f.clearAwsCalls();
    f.reboot();

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.signalResource).not.toHaveBeenCalled();
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.getEipOwner()).toBe('new');
  });

  it('post-signal reboot yields when a peer wins the claim between Describe and Assign', async () => {
    const f = createTwoEniFixture({ eipOwner: null });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.raceNextAssignTo('new');

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledTimes(1);
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10', false);
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.signalResource).not.toHaveBeenCalled();
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
  });

  it('healthy sole post-signal proxy reboot restores local .10 and expected EIP with zero EC2 mutations', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
      ready: true,
    });
    await expect(proxyClaimSignal(f.deps)).resolves.toEqual({ signaled: 'SUCCESS' });
    expect(f.files.has(PERSISTENT_SIGNAL_FILE)).toBe(true);
    f.clearAwsCalls();
    f.reboot();

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({
      interfaceId: 'eni-old',
      expectedEgressIp: SHARED_EIP,
    });
    expect(f.localAddresses.has('10.84.0.10')).toBe(true);
    expect(f.files.get(VOLATILE_EXPECTED_IP_FILE)).toBe(SHARED_EIP);
    // /run is wiped, so boot verifies the expected address against the allocation with one read.
    expect(f.aws.describeAddress).toHaveBeenCalledTimes(1);
    expect(f.aws.describeNetworkInterfacesByPrivateIp).not.toHaveBeenCalled();
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.signalResource).not.toHaveBeenCalled();
  });

  it('post-signal reboot does not trust a non-stack public IP after /run is wiped', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: null,
      ready: true,
    });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    // The ENI carries an auto-assigned public address that is not the stack Elastic IP.
    f.setAutoPublicIp('old', '198.51.100.99');
    f.reboot();

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({
      interfaceId: 'eni-old',
      expectedEgressIp: SHARED_EIP,
    });
    expect(f.aws.describeAddress).toHaveBeenCalled();
    expect(f.aws.associateAddress).toHaveBeenCalledWith(
      config.egressAllocationId,
      'eni-old',
      '10.84.0.20',
      false
    );
    expect(f.files.get(VOLATILE_EXPECTED_IP_FILE)).toBe(SHARED_EIP);
    expect(f.files.get(VOLATILE_EXPECTED_IP_FILE)).not.toBe('198.51.100.99');
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(false);
    expect(f.getEipOwner()).toBe('old');
  });

  it('post-signal reboot yields when a peer owns the Elastic IP and this ENI still holds .10', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'new',
      ready: true,
    });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.reboot();

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.getEipOwner()).toBe('new');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
  });

  it('post-signal reboot yields when a peer wins the Elastic IP race before AssociateAddress', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: null,
      ready: true,
    });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.reboot();
    f.raceNextAssociateTo('new');

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.aws.associateAddress).toHaveBeenCalledTimes(1);
    expect(f.aws.associateAddress).toHaveBeenCalledWith(
      config.egressAllocationId,
      'eni-old',
      '10.84.0.20',
      false
    );
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.getEipOwner()).toBe('new');
  });

  it('yielded rebooted proxy reclaims after rollback without AllowReassignment and clears the persistent yield fence', async () => {
    const f = createTwoEniFixture({
      newPrivateIps: ['10.84.0.30', '10.84.0.10'],
      eipOwner: 'new',
      ready: true,
    });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'yielded', ownerEni: 'eni-new' });
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    f.clearAwsCalls();
    f.reboot();
    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });

    // The replacement failed and CloudFormation rolled it back, freeing .10 and the EIP.
    f.releasePrivateIp('10.84.0.10');
    f.setEipOwner(null);
    f.clearAwsCalls();

    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'reclaimed' });
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10', false);
    expect(f.aws.associateAddress).toHaveBeenCalledWith(
      config.egressAllocationId,
      'eni-old',
      '10.84.0.20',
      false
    );
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(false);
    expect(f.files.has(VOLATILE_CONFIRMED_FILE)).toBe(true);
    expect(f.localAddresses.has('10.84.0.10')).toBe(true);
    expect(f.restartProxy).toHaveBeenCalledTimes(1);
    expect(f.enis.old.privateIps).toContain('10.84.0.10');
    expect(f.getEipOwner()).toBe('old');
  });

  it('post-signal reboot failure strips local .10 without unassigning ownership or signaling FAILURE', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
      ready: true,
    });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.setStaleImds(true);

    await expect(proxyClaimBoot(f.deps)).rejects.toThrow('IMDS did not confirm');
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.removeLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.signalResource).not.toHaveBeenCalled();
    expect(f.enis.old.privateIps).toContain('10.84.0.10');
    expect(f.getEipOwner()).toBe('old');
  });

  it('fresh replacement instance still performs forcible preflight takeover', async () => {
    const f = createTwoEniFixture({
      actor: 'new',
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
    });

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({
      interfaceId: 'eni-new',
      expectedEgressIp: SHARED_EIP,
    });
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledWith('eni-new', '10.84.0.10', true);
    expect(f.aws.associateAddress).toHaveBeenCalledWith(
      config.egressAllocationId,
      'eni-new',
      '10.84.0.30',
      true
    );
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.getEipOwner()).toBe('new');
  });
});

describe('Option B stale reconciliation TOCTOU protection', () => {
  it('reconcile yields before mutating EC2 when a peer owns the Elastic IP', async () => {
    const f = createTwoEniFixture({ eipOwner: 'new', ready: true });

    expect(await proxyClaimReconcile(f.deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.writeClaimConfirmed).not.toHaveBeenCalled();
    expect(f.restartProxy).not.toHaveBeenCalled();
    expect(f.getEipOwner()).toBe('new');
    expect(f.enis.new.privateIps).not.toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
  });

  it('reconcile yields and releases its held proxy private IP when a peer owns the Elastic IP', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'new',
      ready: true,
    });

    expect(await proxyClaimReconcile(f.deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.getEipOwner()).toBe('new');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.restartProxy).not.toHaveBeenCalled();
  });

  it('reconcile yields when a peer wins the proxy private IP between Describe and Assign', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    f.raceNextAssignTo('new');

    expect(await proxyClaimReconcile(f.deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledTimes(1);
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10', false);
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.getEipOwner()).toBeNull();
    expect(f.restartProxy).not.toHaveBeenCalled();
  });

  it('reconcile yields when a peer wins the Elastic IP between Describe and Associate', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: null,
      ready: true,
    });
    f.raceNextAssociateTo('new');

    expect(await proxyClaimReconcile(f.deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.aws.associateAddress).toHaveBeenCalledTimes(1);
    expect(f.aws.associateAddress).toHaveBeenCalledWith(
      config.egressAllocationId,
      'eni-old',
      '10.84.0.20',
      false
    );
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.getEipOwner()).toBe('new');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.restartProxy).not.toHaveBeenCalled();
  });

  it('reconcile skips a redundant AssociateAddress already on our primary private IP', async () => {
    const f = createTwoEniFixture({ eipOwner: 'old', ready: true });
    vi.mocked(f.aws.associateAddress).mockRejectedValueOnce(
      new Error('Resource.AlreadyAssociated')
    );

    expect(await proxyClaimReconcile(f.deps)).toEqual({ action: 'reclaimed' });
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10', false);
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.files.has(VOLATILE_CONFIRMED_FILE)).toBe(true);
    expect(f.restartProxy).toHaveBeenCalledTimes(1);
  });

  it('reconcile strips local .10 when IMDS confirmation fails after configuring it', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    f.setStaleImds(true);

    await expect(proxyClaimReconcile(f.deps)).rejects.toThrow('IMDS did not confirm');
    expect(f.configureLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.removeLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.files.has(VOLATILE_CONFIRMED_FILE)).toBe(false);
    expect(f.restartProxy).not.toHaveBeenCalled();
    // A newly claimed .10 is rolled back when IMDS never confirms ownership.
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
  });
});

/** Deterministic shuffle so the seeded fault-injection partition order is reproducible. */
function seededOrder<T>(items: readonly T[], seed: number): T[] {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 0x1_0000_0000;
  };
  const ordered = [...items];
  for (let index = ordered.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(next() * (index + 1));
    const current = ordered[index];
    const swap = ordered[swapIndex];
    if (current === undefined || swap === undefined) continue;
    ordered[index] = swap;
    ordered[swapIndex] = current;
  }
  return ordered;
}

type SeededEc2Fault = {
  name: string;
  stage: 'associate' | 'follow-up-describe';
  error: Error;
};

function createSeededEc2Faults(seed: number): SeededEc2Fault[] {
  return seededOrder<SeededEc2Fault>(
    [
      {
        name: 'associate-429',
        stage: 'associate',
        error: new AwsRequestError(429, 'Throttling'),
      },
      {
        name: 'associate-502',
        stage: 'associate',
        error: new AwsRequestError(502, 'BadGateway'),
      },
      {
        name: 'associate-timeout',
        stage: 'associate',
        error: new AwsRequestError(0, 'TransportError'),
      },
      {
        name: 'associate-crash',
        stage: 'associate',
        error: new Error('EC2 connection reset'),
      },
      {
        name: 'follow-up-describe-429',
        stage: 'follow-up-describe',
        error: new AwsRequestError(429, 'Throttling'),
      },
      {
        name: 'follow-up-describe-502',
        stage: 'follow-up-describe',
        error: new AwsRequestError(502, 'BadGateway'),
      },
      {
        name: 'follow-up-describe-timeout',
        stage: 'follow-up-describe',
        error: new AwsRequestError(0, 'TransportError'),
      },
    ],
    seed
  );
}

function installSeededClaimFault(f: ReturnType<typeof createTwoEniFixture>, fault: SeededEc2Fault) {
  if (fault.stage === 'associate') {
    vi.mocked(f.aws.associateAddress).mockRejectedValueOnce(fault.error);
    return;
  }
  let failFollowUpDescribe = false;
  vi.mocked(f.aws.associateAddress).mockImplementationOnce(async () => {
    failFollowUpDescribe = true;
    throw new AwsRequestError(429, 'Throttling');
  });
  const originalDescribe = vi
    .mocked(f.aws.describeNetworkInterfacesByPrivateIp)
    .getMockImplementation();
  if (!originalDescribe) throw new Error('missing DescribeNetworkInterfaces stub');
  vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockImplementation(
    async (subnetId, privateIp) => {
      if (failFollowUpDescribe) {
        failFollowUpDescribe = false;
        throw fault.error;
      }
      return originalDescribe(subnetId, privateIp);
    }
  );
}

type SeededSignalFault = {
  name: string;
  error: Error;
};

function createSeededSignalFaults(seed: number): SeededSignalFault[] {
  return seededOrder<SeededSignalFault>(
    [
      { name: 'success-429', error: new AwsRequestError(429, 'Throttling') },
      { name: 'success-502', error: new AwsRequestError(502, 'BadGateway') },
      { name: 'success-timeout', error: new AwsRequestError(0, 'TransportError') },
      { name: 'success-crash', error: new Error('CloudFormation connection reset') },
    ],
    seed
  );
}

describe('Option B readiness signaling fault injection', () => {
  const SIGNAL_FAULT_SEED = 0x51a1_2026;

  it('ready proxy persists SUCCESS 503 through deadline without FAILURE rollback and later signals SUCCESS', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
      ready: true,
    });
    await f.configureLocalAddress('10.84.0.10');
    const sleeps: number[] = [];
    const baseSleep = f.deps.sleep;
    if (!baseSleep) throw new Error('missing sleep stub');
    const deps: ProxyClaimDeps = {
      ...f.deps,
      signalTimeoutMs: 2_000,
      sleep: async ms => {
        sleeps.push(ms);
        await baseSleep(ms);
      },
    };
    vi.mocked(f.aws.signalResource).mockImplementation(
      async (_stack, _resource, _instance, status) => {
        if (status === 'SUCCESS') throw new AwsRequestError(503, 'ServiceUnavailable');
      }
    );

    await expect(proxyClaimSignal(deps)).rejects.toThrow(
      'CloudFormation SUCCESS signal was not delivered before deadline'
    );
    expect(sleeps).toEqual([250, 500, 1_000, 250]);
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual([
      'SUCCESS',
      'SUCCESS',
      'SUCCESS',
      'SUCCESS',
      'SUCCESS',
    ]);
    expect(f.localAddresses.has('10.84.0.10')).toBe(true);
    expect(f.enis.old.privateIps).toContain('10.84.0.10');
    expect(f.files.has(PERSISTENT_SIGNAL_FILE)).toBe(false);
    expect(f.files.has(VOLATILE_CONFIRMED_FILE)).toBe(false);

    vi.mocked(f.aws.signalResource).mockClear();
    vi.mocked(f.aws.signalResource).mockImplementation(
      async (_stack, _resource, _instance, status) => {
        if (status === 'FAILURE') throw new Error('unexpected FAILURE signal');
      }
    );
    await expect(proxyClaimSignal(deps)).resolves.toEqual({ signaled: 'SUCCESS' });
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual(['SUCCESS']);
    expect(f.files.has(PERSISTENT_SIGNAL_FILE)).toBe(true);
    expect(f.enis.old.privateIps).toContain('10.84.0.10');
  });

  it('ready proxy fails fast on non-retryable SUCCESS 403 without FAILURE or release', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
      ready: true,
    });
    await f.configureLocalAddress('10.84.0.10');
    const sleeps: number[] = [];
    const baseSleep = f.deps.sleep;
    if (!baseSleep) throw new Error('missing sleep stub');
    const deps: ProxyClaimDeps = {
      ...f.deps,
      signalTimeoutMs: 120_000,
      sleep: async ms => {
        sleeps.push(ms);
        await baseSleep(ms);
      },
    };
    vi.mocked(f.aws.signalResource).mockImplementation(
      async (_stack, _resource, _instance, status) => {
        if (status === 'SUCCESS') throw new AwsRequestError(403, 'AccessDenied');
      }
    );

    await expect(proxyClaimSignal(deps)).rejects.toMatchObject({
      message: 'CloudFormation SUCCESS signal failed',
      cause: expect.objectContaining({ status: 403 }),
    });
    expect(sleeps).toEqual([]);
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual(['SUCCESS']);
    expect(f.localAddresses.has('10.84.0.10')).toBe(true);
    expect(f.enis.old.privateIps).toContain('10.84.0.10');
    expect(f.files.has(PERSISTENT_SIGNAL_FILE)).toBe(false);
  });

  it('ready proxy retries seeded SUCCESS transport faults with 250ms initial backoff and no rollback', async () => {
    const faults = createSeededSignalFaults(SIGNAL_FAULT_SEED);
    expect(new Set(faults.map(fault => fault.name)).size).toBe(4);

    for (const fault of faults) {
      const f = createTwoEniFixture({
        oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
        eipOwner: 'old',
        ready: true,
      });
      await f.configureLocalAddress('10.84.0.10');
      const sleeps: number[] = [];
      const baseSleep = f.deps.sleep;
      if (!baseSleep) throw new Error('missing sleep stub');
      const deps: ProxyClaimDeps = {
        ...f.deps,
        signalTimeoutMs: 2_000,
        sleep: async ms => {
          sleeps.push(ms);
          await baseSleep(ms);
        },
      };
      const signalResource = vi.mocked(f.aws.signalResource);
      signalResource.mockImplementationOnce(async (_stack, _resource, _instance, status) => {
        expect(status).toBe('SUCCESS');
        throw fault.error;
      });

      await expect(proxyClaimSignal(deps)).resolves.toEqual({ signaled: 'SUCCESS' });
      expect(sleeps).toEqual([250]);
      expect(signalResource.mock.calls.map(call => call[3])).toEqual(['SUCCESS', 'SUCCESS']);
      expect(f.localAddresses.has('10.84.0.10')).toBe(true);
      expect(f.enis.old.privateIps).toContain('10.84.0.10');
      expect(f.files.has(PERSISTENT_SIGNAL_FILE)).toBe(true);
    }
  });

  it('clears a recorded signaling failure when readiness is positively lost and rolls back at deadline', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
      ready: true,
    });
    await f.configureLocalAddress('10.84.0.10');
    const sleeps: number[] = [];
    const baseSleep = f.deps.sleep;
    if (!baseSleep) throw new Error('missing sleep stub');
    const deps: ProxyClaimDeps = {
      ...f.deps,
      signalTimeoutMs: 2_000,
      sleep: async ms => {
        sleeps.push(ms);
        if (sleeps.length === 1) f.setReady(false);
        await baseSleep(ms);
      },
    };
    vi.mocked(f.aws.signalResource).mockImplementation(
      async (_stack, _resource, _instance, status) => {
        if (status === 'SUCCESS') throw new AwsRequestError(503, 'ServiceUnavailable');
      }
    );

    await expect(proxyClaimSignal(deps)).rejects.toThrow('Proxy did not become ready');
    expect(sleeps).toEqual([250, 1_000, 1_000]);
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual([
      'SUCCESS',
      'FAILURE',
    ]);
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.files.has(PERSISTENT_SIGNAL_FILE)).toBe(false);
  });

  it('keeps a recorded signaling failure across transient IMDS read errors at the deadline', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
      ready: true,
    });
    await f.configureLocalAddress('10.84.0.10');
    const baseNetworkState = f.deps.networkState;
    let networkReads = 0;
    const sleeps: number[] = [];
    const baseSleep = f.deps.sleep;
    if (!baseSleep) throw new Error('missing sleep stub');
    const deps: ProxyClaimDeps = {
      ...f.deps,
      signalTimeoutMs: 2_000,
      networkState: async () => {
        networkReads += 1;
        if (networkReads === 1) return baseNetworkState();
        throw new Error('IMDS 503 ServiceUnavailable');
      },
      sleep: async ms => {
        sleeps.push(ms);
        await baseSleep(ms);
      },
    };
    vi.mocked(f.aws.signalResource).mockImplementation(
      async (_stack, _resource, _instance, status) => {
        if (status === 'SUCCESS') throw new AwsRequestError(503, 'ServiceUnavailable');
      }
    );

    await expect(proxyClaimSignal(deps)).rejects.toThrow(
      'CloudFormation SUCCESS signal was not delivered before deadline'
    );
    expect(sleeps).toEqual([250, 500, 1_000, 250]);
    expect(vi.mocked(f.aws.signalResource).mock.calls.map(call => call[3])).toEqual(['SUCCESS']);
    expect(f.localAddresses.has('10.84.0.10')).toBe(true);
    expect(f.enis.old.privateIps).toContain('10.84.0.10');
    expect(f.files.has(PERSISTENT_SIGNAL_FILE)).toBe(false);
  });
});

describe('Option B re-verification, rollback, and seeded EC2 fault injection', () => {
  // Seeded, isolated, and local: faults are injected through the in-process two-ENI EC2 stub.
  const FAULT_SEED = 0x5eed_2026;

  it('reconcile yields without associating when a replacement takes held .10 before AssociateAddress', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: null,
      ready: true,
    });
    const originalDescribe = vi
      .mocked(f.aws.describeNetworkInterfacesByPrivateIp)
      .getMockImplementation();
    if (!originalDescribe) throw new Error('missing DescribeNetworkInterfaces stub');
    let describeCalls = 0;
    vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockImplementation(
      async (subnetId, privateIp) => {
        describeCalls += 1;
        if (describeCalls === 2) f.movePrivateIp('10.84.0.10', 'new');
        return originalDescribe(subnetId, privateIp);
      }
    );

    expect(await proxyClaimReconcile(f.deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.getEipOwner()).toBeNull();
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.restartProxy).not.toHaveBeenCalled();
  });

  it('reconcile yields without associating when a replacement takes newly assigned .10 before AssociateAddress', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    const originalDescribe = vi
      .mocked(f.aws.describeNetworkInterfacesByPrivateIp)
      .getMockImplementation();
    if (!originalDescribe) throw new Error('missing DescribeNetworkInterfaces stub');
    let describeCalls = 0;
    vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockImplementation(
      async (subnetId, privateIp) => {
        describeCalls += 1;
        if (describeCalls === 2) f.movePrivateIp('10.84.0.10', 'new');
        return originalDescribe(subnetId, privateIp);
      }
    );

    expect(await proxyClaimReconcile(f.deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.getEipOwner()).toBeNull();
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.restartProxy).not.toHaveBeenCalled();
  });

  it('reconcile rolls back newly assigned .10 under a deterministic seeded EC2 fault schedule', async () => {
    const faults = createSeededEc2Faults(FAULT_SEED);
    expect(new Set(faults.map(fault => fault.name)).size).toBe(7);

    for (const fault of faults) {
      const f = createTwoEniFixture({ eipOwner: null, ready: true });
      installSeededClaimFault(f, fault);

      await expect(proxyClaimReconcile(f.deps)).rejects.toBe(fault.error);
      expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
      expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
      expect(f.getEipOwner()).toBeNull();
      expect(f.files.has(VOLATILE_CONFIRMED_FILE)).toBe(false);
      expect(f.restartProxy).not.toHaveBeenCalled();
    }
  });

  it('reconcile rolls back newly assigned .10 when pre-associate verification Describe fails', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    let failVerification = false;
    const originalDescribe = vi
      .mocked(f.aws.describeNetworkInterfacesByPrivateIp)
      .getMockImplementation();
    if (!originalDescribe) throw new Error('missing DescribeNetworkInterfaces stub');
    vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockImplementation(
      async (subnetId, privateIp) => {
        if (failVerification) throw new AwsRequestError(502, 'BadGateway');
        return originalDescribe(subnetId, privateIp);
      }
    );
    const originalAssign = vi.mocked(f.aws.assignPrivateIpAddress).getMockImplementation();
    if (!originalAssign) throw new Error('missing AssignPrivateIpAddress stub');
    vi.mocked(f.aws.assignPrivateIpAddress).mockImplementationOnce(
      async (interfaceId, privateIp, allowReassignment) => {
        await originalAssign(interfaceId, privateIp, allowReassignment);
        failVerification = true;
      }
    );

    await expect(proxyClaimReconcile(f.deps)).rejects.toMatchObject({ status: 502 });
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
  });

  it('reconcile yields and releases newly assigned .10 when stale Describe omits it while a peer owns the EIP', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    const originalAssign = vi.mocked(f.aws.assignPrivateIpAddress).getMockImplementation();
    if (!originalAssign) throw new Error('missing AssignPrivateIpAddress stub');
    vi.mocked(f.aws.assignPrivateIpAddress).mockImplementationOnce(
      async (interfaceId, privateIp, allowReassignment) => {
        await originalAssign(interfaceId, privateIp, allowReassignment);
        f.setEipOwner('new');
        f.setStaleDescribeNetworkInterfaces(true);
      }
    );

    expect(await proxyClaimReconcile(f.deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
  });

  it('reconcile aborts without associating when stale pre-associate Describe omits .10 and no peer owns it', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    const originalAssign = vi.mocked(f.aws.assignPrivateIpAddress).getMockImplementation();
    if (!originalAssign) throw new Error('missing AssignPrivateIpAddress stub');
    vi.mocked(f.aws.assignPrivateIpAddress).mockImplementationOnce(
      async (interfaceId, privateIp, allowReassignment) => {
        await originalAssign(interfaceId, privateIp, allowReassignment);
        f.setStaleDescribeNetworkInterfaces(true);
      }
    );

    await expect(proxyClaimReconcile(f.deps)).rejects.toThrow('no longer holds');
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.files.has(VOLATILE_CONFIRMED_FILE)).toBe(false);
  });

  it('reconcile releases newly assigned .10 when AssociateAddress fails and stale follow-up Describe omits it', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    vi.mocked(f.aws.associateAddress).mockImplementationOnce(async () => {
      f.setEipOwner('new');
      f.setStaleDescribeNetworkInterfaces(true);
      throw new Error('Resource.AlreadyAssociated');
    });

    expect(await proxyClaimReconcile(f.deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.aws.associateAddress).toHaveBeenCalledTimes(1);
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.getEipOwner()).toBe('new');
  });

  it('reconcile yields cleanly when a peer displaces .10 and the EIP during IMDS confirmation', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    f.setStaleImds(true);
    const baseSleep = f.deps.sleep;
    if (!baseSleep) throw new Error('missing sleep stub');
    let displaced = false;
    const deps: ProxyClaimDeps = {
      ...f.deps,
      sleep: async ms => {
        if (!displaced) {
          displaced = true;
          f.movePrivateIp('10.84.0.10', 'new');
          f.setEipOwner('new');
        }
        await baseSleep(ms);
      },
    };

    expect(await proxyClaimReconcile(deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.removeLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.restartProxy).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.getEipOwner()).toBe('new');
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
  });

  it('reconcile yields and releases newly assigned .10 when a peer takes only the EIP during a stale IMDS wait', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    f.setStaleImds(true);
    const baseSleep = f.deps.sleep;
    if (!baseSleep) throw new Error('missing sleep stub');
    let displaced = false;
    const deps: ProxyClaimDeps = {
      ...f.deps,
      sleep: async ms => {
        if (!displaced) {
          displaced = true;
          f.setEipOwner('new');
          f.setStaleDescribeNetworkInterfaces(true);
        }
        await baseSleep(ms);
      },
    };

    expect(await proxyClaimReconcile(deps)).toEqual({
      action: 'yielded',
      ownerEni: 'eni-new',
    });
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.getEipOwner()).toBe('new');
    expect(f.restartProxy).not.toHaveBeenCalled();
  });

  it('post-signal boot re-verifies held .10 before AssociateAddress and yields on concurrent takeover', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: null,
      ready: true,
    });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.reboot();
    const originalDescribe = vi
      .mocked(f.aws.describeNetworkInterfacesByPrivateIp)
      .getMockImplementation();
    if (!originalDescribe) throw new Error('missing DescribeNetworkInterfaces stub');
    let describeCalls = 0;
    vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockImplementation(
      async (subnetId, privateIp) => {
        describeCalls += 1;
        if (describeCalls === 2) f.movePrivateIp('10.84.0.10', 'new');
        return originalDescribe(subnetId, privateIp);
      }
    );

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.enis.new.privateIps).toContain('10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.getEipOwner()).toBeNull();
    expect(f.aws.signalResource).not.toHaveBeenCalled();
  });

  it('post-signal boot rolls back newly assigned .10 under a deterministic seeded EC2 fault schedule', async () => {
    const faults = createSeededEc2Faults(FAULT_SEED + 1);
    expect(new Set(faults.map(fault => fault.name)).size).toBe(7);

    for (const fault of faults) {
      const f = createTwoEniFixture({ eipOwner: null, ready: true });
      f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
      f.reboot();
      installSeededClaimFault(f, fault);

      await expect(proxyClaimBoot(f.deps)).rejects.toBe(fault.error);
      expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
      expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
      expect(f.getEipOwner()).toBeNull();
      expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(false);
      expect(f.aws.signalResource).not.toHaveBeenCalled();
    }
  });

  it('post-signal boot rolls back newly assigned .10 when pre-associate verification Describe fails', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.reboot();
    let failVerification = false;
    const originalDescribe = vi
      .mocked(f.aws.describeNetworkInterfacesByPrivateIp)
      .getMockImplementation();
    if (!originalDescribe) throw new Error('missing DescribeNetworkInterfaces stub');
    vi.mocked(f.aws.describeNetworkInterfacesByPrivateIp).mockImplementation(
      async (subnetId, privateIp) => {
        if (failVerification) throw new AwsRequestError(502, 'BadGateway');
        return originalDescribe(subnetId, privateIp);
      }
    );
    const originalAssign = vi.mocked(f.aws.assignPrivateIpAddress).getMockImplementation();
    if (!originalAssign) throw new Error('missing AssignPrivateIpAddress stub');
    vi.mocked(f.aws.assignPrivateIpAddress).mockImplementationOnce(
      async (interfaceId, privateIp, allowReassignment) => {
        await originalAssign(interfaceId, privateIp, allowReassignment);
        failVerification = true;
      }
    );

    await expect(proxyClaimBoot(f.deps)).rejects.toMatchObject({ status: 502 });
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
  });

  it('post-signal boot yields when AssignPrivateIpAddress fails and a peer owns the Elastic IP', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.reboot();
    vi.mocked(f.aws.assignPrivateIpAddress).mockImplementationOnce(async () => {
      f.setEipOwner('new');
      throw new Error('InvalidIPAddress.InUse');
    });

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledTimes(1);
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.getEipOwner()).toBe('new');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.aws.signalResource).not.toHaveBeenCalled();
  });

  it('post-signal boot skips redundant AssociateAddress when the EIP is already on our primary private IP', async () => {
    const f = createTwoEniFixture({
      oldPrivateIps: ['10.84.0.20', '10.84.0.10'],
      eipOwner: 'old',
      ready: true,
    });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.reboot();
    let stateCalls = 0;
    const deps: ProxyClaimDeps = {
      ...f.deps,
      networkState: async () => {
        stateCalls += 1;
        if (stateCalls === 1) {
          return {
            interfaceId: 'eni-old',
            primaryPrivateIp: '10.84.0.20',
            localIpv4s: ['10.84.0.20'],
          };
        }
        return {
          interfaceId: 'eni-old',
          primaryPrivateIp: '10.84.0.20',
          localIpv4s: ['10.84.0.20', '10.84.0.10'],
          publicIp: SHARED_EIP,
        };
      },
    };

    await expect(proxyClaimBoot(deps)).resolves.toEqual({
      interfaceId: 'eni-old',
      expectedEgressIp: SHARED_EIP,
    });
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.assignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(false);
    expect(f.files.get(VOLATILE_EXPECTED_IP_FILE)).toBe(SHARED_EIP);
  });

  it('post-signal boot yields and releases secondary IP when a peer takes the EIP during IMDS confirmation', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.reboot();
    f.setStaleImds(true);
    const baseSleep = f.deps.sleep;
    if (!baseSleep) throw new Error('missing sleep stub');
    let displaced = false;
    const deps: ProxyClaimDeps = {
      ...f.deps,
      sleep: async ms => {
        if (!displaced) {
          displaced = true;
          f.setEipOwner('new');
        }
        await baseSleep(ms);
      },
    };

    await expect(proxyClaimBoot(deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.removeLocalAddress).toHaveBeenCalledWith('10.84.0.10');
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.getEipOwner()).toBe('new');
    expect(f.aws.signalResource).not.toHaveBeenCalled();
  });

  it('post-signal boot rolls back newly assigned .10 when IMDS confirmation times out after association', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.reboot();
    f.setStaleImds(true);

    await expect(proxyClaimBoot(f.deps)).rejects.toThrow('IMDS did not confirm');
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.getEipOwner()).toBe('old');
    expect(f.localAddresses.has('10.84.0.10')).toBe(false);
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(false);
    expect(f.aws.signalResource).not.toHaveBeenCalled();
  });

  it('post-signal boot yields and releases newly assigned .10 when stale pre-associate Describe omits it with a peer EIP', async () => {
    const f = createTwoEniFixture({ eipOwner: null, ready: true });
    f.files.set(PERSISTENT_SIGNAL_FILE, 'signaled');
    f.reboot();
    const originalAssign = vi.mocked(f.aws.assignPrivateIpAddress).getMockImplementation();
    if (!originalAssign) throw new Error('missing AssignPrivateIpAddress stub');
    vi.mocked(f.aws.assignPrivateIpAddress).mockImplementationOnce(
      async (interfaceId, privateIp, allowReassignment) => {
        await originalAssign(interfaceId, privateIp, allowReassignment);
        f.setEipOwner('new');
        f.setStaleDescribeNetworkInterfaces(true);
      }
    );

    await expect(proxyClaimBoot(f.deps)).resolves.toEqual({ skipped: 'yielded' });
    expect(f.aws.associateAddress).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).toHaveBeenCalledWith('eni-old', '10.84.0.10');
    expect(f.enis.old.privateIps).not.toContain('10.84.0.10');
    expect(f.files.has(PERSISTENT_YIELDED_FILE)).toBe(true);
    expect(f.getEipOwner()).toBe('new');
    expect(f.aws.signalResource).not.toHaveBeenCalled();
  });
});

describe('proxy reconcile loop and steady-state work guards', () => {
  const healthyState: InstanceNetworkState = {
    interfaceId: 'eni-0123456789abcdef0',
    primaryPrivateIp: '10.84.0.25',
    localIpv4s: ['10.84.0.25', '10.84.0.10'],
    publicIp: '203.0.113.7',
  };

  it('runs reconciliation on a configurable interval and stops promptly on abort', async () => {
    vi.useFakeTimers();
    try {
      const f = createFixture({ initialState: healthyState, expectedIpFile: '203.0.113.7' });
      const originalNetworkState = f.deps.networkState;
      const ticks = vi.fn(() => originalNetworkState());
      f.deps.networkState = ticks;
      const results = vi.fn();
      const controller = new AbortController();

      const loop = proxyClaimReconcileLoop(f.deps, {
        intervalMs: 500,
        signal: controller.signal,
        onResult: results,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ticks).toHaveBeenCalledTimes(1);
      expect(results).toHaveBeenCalledWith({ action: 'healthy' });

      await vi.advanceTimersByTimeAsync(499);
      expect(ticks).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(ticks).toHaveBeenCalledTimes(2);

      controller.abort();
      await loop;
      expect(ticks).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses a 15s default interval and keeps running after transient per-tick errors', async () => {
    vi.useFakeTimers();
    try {
      expect(DEFAULT_RECONCILE_INTERVAL_MS).toBe(15_000);
      const f = createFixture({ initialState: healthyState, expectedIpFile: '203.0.113.7' });
      const original = f.deps.networkState;
      let calls = 0;
      const ticks = vi.fn(async () => {
        calls++;
        if (calls === 2) throw new Error('transient IMDS failure');
        return original();
      });
      f.deps.networkState = ticks;
      const onResult = vi.fn();
      const onError = vi.fn();
      const controller = new AbortController();

      const loop = proxyClaimReconcileLoop(f.deps, {
        signal: controller.signal,
        onResult,
        onError,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ticks).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(ticks).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(ticks).toHaveBeenCalledTimes(2);
      expect(onError).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(ticks).toHaveBeenCalledTimes(3);
      expect(onResult).toHaveBeenCalledTimes(2);

      controller.abort();
      await loop;
      expect(ticks).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects non-positive reconcile intervals', async () => {
    const f = createFixture({ initialState: healthyState, expectedIpFile: '203.0.113.7' });
    const signal = new AbortController().signal;
    for (const intervalMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(proxyClaimReconcileLoop(f.deps, { intervalMs, signal })).rejects.toThrow(
        'positive finite number'
      );
    }
  });

  it('aborts an in-flight reconcile promptly without mutating state after stop', async () => {
    const staleState: InstanceNetworkState = {
      interfaceId: 'eni-old',
      primaryPrivateIp: '10.84.0.20',
      localIpv4s: ['10.84.0.20'],
      publicIp: '198.51.100.77',
    };
    const f = createFixture({
      initialState: staleState,
      expectedIpFile: '203.0.113.7',
    });
    f.deps.networkState = async () => staleState;
    let markSleepStarted!: () => void;
    const sleepStarted = new Promise<void>(resolve => {
      markSleepStarted = resolve;
    });
    f.deps.sleep = () => {
      markSleepStarted();
      return new Promise(() => {});
    };
    const controller = new AbortController();
    const onError = vi.fn();
    const loop = proxyClaimReconcileLoop(f.deps, {
      signal: controller.signal,
      onError,
    });

    await sleepStarted;
    expect(f.aws.assignPrivateIpAddress).toHaveBeenCalledWith(
      'eni-old',
      '10.84.0.10',
      false,
      controller.signal
    );
    const removeLocalCalls = f.removeLocalAddress.mock.calls.length;
    controller.abort();
    await loop;

    expect(onError).not.toHaveBeenCalled();
    expect(f.aws.unassignPrivateIpAddress).not.toHaveBeenCalled();
    expect(f.restartProxy).not.toHaveBeenCalled();
    expect(f.removeLocalAddress).toHaveBeenCalledTimes(removeLocalCalls);
  });

  it('skips spawning ip when the configured address is already on an interface', async () => {
    const withAddress = {
      eth0: [
        {
          address: '10.84.0.10',
          netmask: '255.255.255.255',
          family: 'IPv4' as const,
          mac: '12:34:56:78:9a:bc',
          internal: false,
          cidr: '10.84.0.10/32',
        },
      ],
    };
    expect(hasKernelAddress('10.84.0.10', withAddress)).toBe(true);
    expect(hasKernelAddress('10.84.0.10', {})).toBe(false);

    const defaultDevice = vi.fn(async () => 'eth0');
    const replaceAddress = vi.fn(async () => {});
    await configureKernelAddress('10.84.0.10', {
      interfaces: withAddress,
      defaultDevice,
      replaceAddress,
    });
    expect(defaultDevice).not.toHaveBeenCalled();
    expect(replaceAddress).not.toHaveBeenCalled();

    await configureKernelAddress('10.84.0.10', {
      interfaces: {},
      defaultDevice,
      replaceAddress,
    });
    expect(defaultDevice).toHaveBeenCalledTimes(1);
    expect(replaceAddress).toHaveBeenCalledWith('10.84.0.10', 'eth0');
  });

  it('trusts the ready marker before falling back to systemctl for proxy liveness', async () => {
    const systemdActive = vi.fn(async () => true);
    await expect(
      isProxyServiceRunning('/run/kilo-proxy/ready', {
        fileExists: () => true,
        systemdActive,
      })
    ).resolves.toBe(true);
    expect(systemdActive).not.toHaveBeenCalled();

    await expect(
      isProxyServiceRunning('/run/kilo-proxy/ready', {
        fileExists: () => false,
        systemdActive,
      })
    ).resolves.toBe(true);
    expect(systemdActive).toHaveBeenCalledTimes(1);

    systemdActive.mockResolvedValue(false);
    await expect(
      isProxyServiceRunning('/run/kilo-proxy/ready', {
        fileExists: () => false,
        systemdActive,
      })
    ).resolves.toBe(false);
  });
});

async function withFaultStubs<T>(
  scripts: { ip: string; systemctl: string },
  fn: (dir: string) => Promise<T>
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'proxy-claim-stubs-'));
  const originalPath = process.env.PATH;
  try {
    for (const [name, content] of Object.entries(scripts)) {
      const path = join(dir, name);
      await writeFile(path, content, 'utf8');
      await chmod(path, 0o755);
    }
    process.env.PATH = `${dir}:${originalPath ?? ''}`;
    return await fn(dir);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    await rm(dir, { recursive: true, force: true });
  }
}

const BLOCKING_SCRIPT = '#!/bin/sh\nsleep 60\n';
const NOOP_SCRIPT = '#!/bin/sh\nexit 0\n';
const IP_ROUTE_THEN_FAIL_SCRIPT = `#!/bin/sh
if [ "$1" = "-o" ]; then
  echo "default via 10.0.0.1 dev eth0"
  exit 0
fi
exit 2
`;
const IP_ROUTE_THEN_BLOCK_SCRIPT = `#!/bin/sh
if [ "$1" = "-o" ]; then
  echo "default via 10.0.0.1 dev eth0"
  exit 0
fi
sleep 60
`;

describe('proxy claim subprocess timeout and abort resilience', () => {
  const healthyState: InstanceNetworkState = {
    interfaceId: 'eni-0123456789abcdef0',
    primaryPrivateIp: '10.84.0.25',
    localIpv4s: ['10.84.0.25', '10.84.0.10'],
    publicIp: '203.0.113.7',
  };

  it('uses finite default timeouts and bounds blocking ip shell wrappers', async () => {
    expect(DEFAULT_COMMAND_TIMEOUT_MS).toBe(10_000);
    expect(DEFAULT_RESTART_TIMEOUT_MS).toBe(30_000);
    await withFaultStubs({ ip: BLOCKING_SCRIPT, systemctl: NOOP_SCRIPT }, async () => {
      const started = Date.now();
      await expect(
        configureKernelAddress('10.84.0.10', { interfaces: {}, timeoutMs: 100 })
      ).rejects.toBeInstanceOf(CommandTimeoutError);
      expect(Date.now() - started).toBeLessThan(3_000);
    });
  });

  it('swallows ordinary non-zero ip addr del exits but rethrows timeouts', async () => {
    await withFaultStubs({ ip: IP_ROUTE_THEN_FAIL_SCRIPT, systemctl: NOOP_SCRIPT }, async () => {
      await expect(removeKernelAddress('10.84.0.10')).resolves.toBeUndefined();
    });
    await withFaultStubs({ ip: IP_ROUTE_THEN_BLOCK_SCRIPT, systemctl: NOOP_SCRIPT }, async () => {
      await expect(removeKernelAddress('10.84.0.10', { timeoutMs: 100 })).rejects.toBeInstanceOf(
        CommandTimeoutError
      );
    });
  });

  it('propagates a timed-out is-active probe instead of reporting the proxy stopped', async () => {
    await withFaultStubs({ ip: NOOP_SCRIPT, systemctl: '#!/bin/sh\nexit 3\n' }, async () => {
      await expect(
        isProxyServiceRunning('/run/kilo-proxy/missing-ready', { fileExists: () => false })
      ).resolves.toBe(false);
    });
    await withFaultStubs({ ip: NOOP_SCRIPT, systemctl: BLOCKING_SCRIPT }, async () => {
      await expect(
        isProxyServiceRunning('/run/kilo-proxy/missing-ready', {
          fileExists: () => false,
          timeoutMs: 100,
        })
      ).rejects.toBeInstanceOf(CommandTimeoutError);
    });
  });

  it('times out a wedged systemctl restart service call', async () => {
    await withFaultStubs({ ip: NOOP_SCRIPT, systemctl: BLOCKING_SCRIPT }, async () => {
      await expect(restartProxyService({ timeoutMs: 100 })).rejects.toBeInstanceOf(
        CommandTimeoutError
      );
    });
  });

  it('does not write claim-confirmed or restart the proxy when systemd is wedged', async () => {
    const f = createFixture({
      initialState: healthyState,
      expectedIpFile: '203.0.113.7',
    });
    f.deps.proxyRunning = signal =>
      isProxyServiceRunning('/run/kilo-proxy/missing-ready', {
        fileExists: () => false,
        timeoutMs: 100,
        ...(signal ? { signal } : {}),
      });

    await withFaultStubs({ ip: NOOP_SCRIPT, systemctl: BLOCKING_SCRIPT }, async () => {
      await expect(proxyClaimReconcile(f.deps)).rejects.toBeInstanceOf(CommandTimeoutError);
    });
    expect(f.writeClaimConfirmed).not.toHaveBeenCalled();
    expect(f.restartProxy).not.toHaveBeenCalled();
  });

  it('shuts down a reconcile loop promptly when aborted during a blocking command', async () => {
    const f = createFixture({
      initialState: healthyState,
      expectedIpFile: '203.0.113.7',
    });
    f.deps.proxyRunning = signal =>
      isProxyServiceRunning('/run/kilo-proxy/missing-ready', {
        fileExists: () => false,
        ...(signal ? { signal } : {}),
      });

    await withFaultStubs(
      {
        ip: NOOP_SCRIPT,
        systemctl: '#!/bin/sh\ntouch "$0.started"\nsleep 60\n',
      },
      async dir => {
        const marker = `${join(dir, 'systemctl')}.started`;
        const controller = new AbortController();
        const onError = vi.fn();
        const loop = proxyClaimReconcileLoop(f.deps, {
          signal: controller.signal,
          onError,
        });
        const deadline = Date.now() + 2_000;
        while (!existsSync(marker)) {
          if (Date.now() >= deadline) throw new Error('systemctl stub did not start');
          await delay(10);
        }
        const started = Date.now();
        controller.abort();
        await loop;
        expect(Date.now() - started).toBeLessThan(3_000);
        expect(onError).not.toHaveBeenCalled();
        expect(f.writeClaimConfirmed).not.toHaveBeenCalled();
        expect(f.restartProxy).not.toHaveBeenCalled();
      }
    );
  });

  it('rejects pre-aborted signals and invalid timeouts before spawning subprocesses', async () => {
    await withFaultStubs(
      {
        ip: '#!/bin/sh\ntouch "$0.spawned"\nexit 0\n',
        systemctl: '#!/bin/sh\ntouch "$0.spawned"\nexit 0\n',
      },
      async dir => {
        const controller = new AbortController();
        controller.abort(new Error('stop now'));
        await expect(
          configureKernelAddress('10.84.0.10', {
            interfaces: {},
            signal: controller.signal,
          })
        ).rejects.toThrow('stop now');
        await expect(
          removeKernelAddress('10.84.0.10', { signal: controller.signal })
        ).rejects.toThrow('stop now');
        await expect(
          isProxyServiceRunning('/run/kilo-proxy/missing-ready', {
            fileExists: () => false,
            signal: controller.signal,
          })
        ).rejects.toThrow('stop now');
        await expect(restartProxyService({ signal: controller.signal })).rejects.toThrow(
          'stop now'
        );

        for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
          await expect(
            configureKernelAddress('10.84.0.10', { interfaces: {}, timeoutMs })
          ).rejects.toThrow('positive finite number');
          await expect(removeKernelAddress('10.84.0.10', { timeoutMs })).rejects.toThrow(
            'positive finite number'
          );
          await expect(
            isProxyServiceRunning('/run/kilo-proxy/missing-ready', {
              fileExists: () => false,
              timeoutMs,
            })
          ).rejects.toThrow('positive finite number');
          await expect(restartProxyService({ timeoutMs })).rejects.toThrow(
            'positive finite number'
          );
        }

        expect(existsSync(join(dir, 'ip.spawned'))).toBe(false);
        expect(existsSync(join(dir, 'systemctl.spawned'))).toBe(false);
      }
    );
  });

  it('handles seeded command fault orderings deterministically', async () => {
    type FaultKind =
      | 'ip-timeout'
      | 'ip-nonzero'
      | 'systemd-inactive'
      | 'restart-timeout'
      | 'pre-aborted';
    const faults = seededOrder<FaultKind>(
      ['ip-timeout', 'ip-nonzero', 'systemd-inactive', 'restart-timeout', 'pre-aborted'],
      0x5eed
    );

    for (const fault of faults) {
      if (fault === 'ip-timeout') {
        await withFaultStubs({ ip: BLOCKING_SCRIPT, systemctl: NOOP_SCRIPT }, async () => {
          await expect(
            configureKernelAddress('10.84.0.10', { interfaces: {}, timeoutMs: 100 })
          ).rejects.toBeInstanceOf(CommandTimeoutError);
        });
      } else if (fault === 'ip-nonzero') {
        await withFaultStubs(
          { ip: IP_ROUTE_THEN_FAIL_SCRIPT, systemctl: NOOP_SCRIPT },
          async () => {
            await expect(removeKernelAddress('10.84.0.10')).resolves.toBeUndefined();
          }
        );
      } else if (fault === 'systemd-inactive') {
        await withFaultStubs({ ip: NOOP_SCRIPT, systemctl: '#!/bin/sh\nexit 3\n' }, async () => {
          await expect(
            isProxyServiceRunning('/run/kilo-proxy/missing-ready', { fileExists: () => false })
          ).resolves.toBe(false);
        });
      } else if (fault === 'restart-timeout') {
        await withFaultStubs({ ip: NOOP_SCRIPT, systemctl: BLOCKING_SCRIPT }, async () => {
          await expect(restartProxyService({ timeoutMs: 100 })).rejects.toBeInstanceOf(
            CommandTimeoutError
          );
        });
      } else {
        await withFaultStubs(
          {
            ip: '#!/bin/sh\ntouch "$0.spawned"\nexit 0\n',
            systemctl: '#!/bin/sh\ntouch "$0.spawned"\nexit 0\n',
          },
          async dir => {
            const controller = new AbortController();
            controller.abort(new Error('stop now'));
            await expect(
              configureKernelAddress('10.84.0.10', {
                interfaces: {},
                signal: controller.signal,
              })
            ).rejects.toThrow('stop now');
            expect(existsSync(join(dir, 'ip.spawned'))).toBe(false);
          }
        );
      }
    }
  });
});
