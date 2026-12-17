import { describe, expect, it, vi } from 'vitest';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import type { AwsStackProxyMessage } from '@kilocode/worker-utils/aws-stack-proxy';
import type { InstanceNetworkState, ProxyControlAws } from './proxy-aws.js';
import { createProxyControlAws } from './proxy-aws.js';
import {
  proxyClaimBoot,
  proxyClaimReconcile,
  proxyClaimSignal,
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
      associationId: 'eipassoc-0123456789abcdef0',
      instanceId: 'i-00000000000000000',
    })),
    describeNetworkInterfacesByPrivateIp: vi.fn(async () => []),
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
      true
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
    expect(f.aws.associateAddress).toHaveBeenCalledTimes(1);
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
