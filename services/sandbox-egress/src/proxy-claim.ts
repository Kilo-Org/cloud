import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { AwsRequestError } from '@kilocode/worker-utils/aws-client';
import {
  awsStackProxyEnvFilePathSchema,
  awsStackProxyEnvV2Schema,
} from '@kilocode/worker-utils/aws-stack-proxy';
import { isEntrypoint } from './entrypoint.js';
import {
  createInstanceRole,
  createProxyControlAws,
  type InstanceIdentity,
  type InstanceNetworkState,
  type ProxyControlAws,
} from './proxy-aws.js';
import {
  DEFAULT_CLAIM_CONFIRMED_FILE,
  DEFAULT_CLAIM_YIELDED_FILE,
  DEFAULT_EXPECTED_EGRESS_IP_FILE,
  DEFAULT_READY_FILE,
  DEFAULT_SIGNAL_MARKER_FILE,
} from './proxy-paths.js';

export {
  DEFAULT_CLAIM_CONFIRMED_FILE,
  DEFAULT_CLAIM_YIELDED_FILE,
  DEFAULT_EXPECTED_EGRESS_IP_FILE,
  DEFAULT_READY_FILE,
  DEFAULT_SIGNAL_MARKER_FILE,
};

export interface ProxyClaimConfig {
  installationId: string;
  proxyAddress: string;
  egressAllocationId: string;
  publicSubnetId: string;
  stackName: string;
  proxyResourceId: string;
  expectedEgressIpFile?: string;
  readyFile?: string;
  signalMarkerFile?: string;
  claimConfirmedFile?: string;
  claimYieldedFile?: string;
}

export interface ProxyClaimDeps {
  config: ProxyClaimConfig;
  identity: InstanceIdentity;
  networkState: () => Promise<InstanceNetworkState>;
  aws: ProxyControlAws;
  configureLocalAddress: (address: string, signal?: AbortSignal) => Promise<void>;
  removeLocalAddress: (address: string, signal?: AbortSignal) => Promise<void>;
  writeExpectedEgressIp: (path: string, publicIp: string) => Promise<void>;
  readExpectedEgressIp: (path: string) => Promise<string | undefined>;
  hasReadyMarker: (path: string) => Promise<boolean>;
  removeReadyMarker: (path: string) => Promise<void>;
  writeSignalMarker: (path: string) => Promise<void>;
  hasSignalMarker: (path: string) => Promise<boolean>;
  /** Whether a reconcile run already confirmed ownership in this boot. */
  hasClaimConfirmed: (path: string) => Promise<boolean>;
  writeClaimConfirmed: (path: string) => Promise<void>;
  /**
   * Whether a yield marker exists on persistent storage (`DEFAULT_CLAIM_YIELDED_FILE` under
   * `DEFAULT_STATE_DIR`, surviving reboots). Written by post-signal boot or reconciliation when
   * yielding .10 or the Elastic IP to a peer.
   */
  hasClaimYielded: (path: string) => Promise<boolean>;
  writeClaimYielded: (path: string) => Promise<void>;
  removeClaimYielded: (path: string) => Promise<void>;
  restartProxy: (signal?: AbortSignal) => Promise<void>;
  /** Whether kilo-proxy.service is running, so a failed boot claim can be recovered. */
  proxyRunning: (signal?: AbortSignal) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  assignTimeoutMs?: number;
  imdsConfirmTimeoutMs?: number;
  signalTimeoutMs?: number;
  failureSignalTimeoutMs?: number;
}

function ownsAddressAndEip(
  state: InstanceNetworkState,
  proxyAddress: string,
  expectedEgressIp: string
): boolean {
  return state.localIpv4s.includes(proxyAddress) && state.publicIp === expectedEgressIp;
}

function addressOwnedByPeer(
  address: { networkInterfaceId?: string; instanceId?: string },
  interfaceId: string,
  instanceId: string
): boolean {
  return Boolean(
    (address.networkInterfaceId !== undefined && address.networkInterfaceId !== interfaceId) ||
    (address.instanceId !== undefined && address.instanceId !== instanceId)
  );
}

function peerClaimOwner(input: {
  holders: Array<{ networkInterfaceId: string }>;
  address?: { networkInterfaceId?: string; instanceId?: string };
  interfaceId: string;
  instanceId: string;
}): string | undefined {
  const peerHolder = input.holders.find(eni => eni.networkInterfaceId !== input.interfaceId);
  if (peerHolder) return peerHolder.networkInterfaceId;
  if (input.address && addressOwnedByPeer(input.address, input.interfaceId, input.instanceId)) {
    return input.address.networkInterfaceId ?? input.address.instanceId ?? 'unknown';
  }
  return undefined;
}
async function describeClaimState(deps: ProxyClaimDeps, signal?: AbortSignal) {
  const [holders, address] = await Promise.all([
    signal
      ? deps.aws.describeNetworkInterfacesByPrivateIp(
          deps.config.publicSubnetId,
          deps.config.proxyAddress,
          signal
        )
      : deps.aws.describeNetworkInterfacesByPrivateIp(
          deps.config.publicSubnetId,
          deps.config.proxyAddress
        ),
    signal
      ? deps.aws.describeAddress(deps.config.egressAllocationId, signal)
      : deps.aws.describeAddress(deps.config.egressAllocationId),
  ]);
  return { holders, address };
}

function shouldReleasePrivateIp(input: {
  observedHolders: Array<{ networkInterfaceId: string }>;
  interfaceId: string;
  claimedPrivateIp: boolean;
}): boolean {
  const observedSelf = input.observedHolders.some(
    eni => eni.networkInterfaceId === input.interfaceId
  );
  const peerHolder = input.observedHolders.some(
    eni => eni.networkInterfaceId !== input.interfaceId
  );
  // An eventually-consistent Describe may omit this ENI right after we claimed .10. Release a
  // claimed address unless a peer is reported holding it, so yielding cannot strand .10 here.
  return observedSelf || (input.claimedPrivateIp && !peerHolder);
}

async function waitForImdsOwnership(input: {
  networkState: () => Promise<InstanceNetworkState>;
  proxyAddress: string;
  expectedEgressIp: string;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  signal?: AbortSignal;
}): Promise<InstanceNetworkState> {
  const deadline = input.now() + input.timeoutMs;
  while (true) {
    throwIfAborted(input.signal);
    const state = await input.networkState();
    throwIfAborted(input.signal);
    if (ownsAddressAndEip(state, input.proxyAddress, input.expectedEgressIp)) return state;
    if (input.now() >= deadline) {
      throw new Error(
        `IMDS did not confirm ${input.proxyAddress} and ${input.expectedEgressIp} before deadline`
      );
    }
    await input.sleep(1_000);
  }
}

async function assignWithRetry(input: {
  aws: ProxyControlAws;
  interfaceId: string;
  proxyAddress: string;
  timeoutMs: number;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}) {
  const deadline = input.now() + input.timeoutMs;
  while (true) {
    try {
      await input.aws.assignPrivateIpAddress(input.interfaceId, input.proxyAddress, true);
      return;
    } catch (error) {
      if (input.now() >= deadline) throw error;
      await input.sleep(2_000);
    }
  }
}

/** CloudFormation accepts a resource signal only while the stack action is creating or updating. */
function isStackNotSignaling(error: unknown): boolean {
  return (
    error instanceof AwsRequestError && error.status === 400 && error.code === 'ValidationError'
  );
}

const DEFAULT_FAILURE_SIGNAL_TIMEOUT_MS = 30_000;
const FAILURE_SIGNAL_MAX_ATTEMPTS = 5;
const SIGNAL_RETRY_INITIAL_BACKOFF_MS = 250;
const SIGNAL_RETRY_MAX_BACKOFF_MS = 10_000;

function isRetryableSignalError(error: unknown): boolean {
  if (!(error instanceof AwsRequestError)) return true;
  if (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500) {
    return true;
  }
  return (
    error.code === 'Throttling' ||
    error.code === 'ThrottlingException' ||
    error.code === 'RequestLimitExceeded'
  );
}

async function releaseClaim(deps: ProxyClaimDeps, interfaceId: string | undefined) {
  const readyFile = deps.config.readyFile ?? DEFAULT_READY_FILE;
  await deps.removeReadyMarker(readyFile).catch(() => {});
  await deps.removeLocalAddress(deps.config.proxyAddress).catch(() => {});
  let resolvedInterfaceId = interfaceId;
  if (!resolvedInterfaceId) {
    // The readiness loop may fail before capturing IMDS state; fall back to a best-effort lookup
    // so the claimed address is still released from this ENI.
    resolvedInterfaceId = await deps
      .networkState()
      .then(state => state.interfaceId)
      .catch(() => undefined);
  }
  if (resolvedInterfaceId) {
    await deps.aws
      .unassignPrivateIpAddress(resolvedInterfaceId, deps.config.proxyAddress)
      .catch(() => {});
  }
}

type FailureSignalOutcome =
  | { outcome: 'signaled' }
  | { outcome: 'skipped' }
  | { outcome: 'failed'; error: unknown };

async function signalFailureWithRetry(
  deps: ProxyClaimDeps,
  input: { sleep: (ms: number) => Promise<void>; now: () => number }
): Promise<FailureSignalOutcome> {
  const deadline = input.now() + (deps.failureSignalTimeoutMs ?? DEFAULT_FAILURE_SIGNAL_TIMEOUT_MS);
  let attempts = 0;
  let backoffMs = 250;
  let lastError: unknown;
  while (true) {
    try {
      await deps.aws.signalResource(
        deps.config.stackName,
        deps.config.proxyResourceId,
        deps.identity.instanceId,
        'FAILURE'
      );
      return { outcome: 'signaled' };
    } catch (error) {
      if (isStackNotSignaling(error)) return { outcome: 'skipped' };
      lastError = error;
      attempts += 1;
      if (
        !isRetryableSignalError(error) ||
        attempts >= FAILURE_SIGNAL_MAX_ATTEMPTS ||
        input.now() >= deadline
      ) {
        return { outcome: 'failed', error: lastError };
      }
      const waitMs = Math.min(backoffMs, deadline - input.now());
      if (waitMs <= 0) return { outcome: 'failed', error: lastError };
      await input.sleep(waitMs);
      backoffMs = Math.min(backoffMs * 2, SIGNAL_RETRY_MAX_BACKOFF_MS);
    }
  }
}

async function rollbackAfterClaimFailure(
  deps: ProxyClaimDeps,
  interfaceId: string | undefined,
  signalFailure: boolean
) {
  // A preflight failure claimed nothing, so the live proxy keeps its ready marker and address.
  if (interfaceId) await releaseClaim(deps, interfaceId);
  if (signalFailure) {
    await signalFailureWithRetry(deps, {
      sleep: deps.sleep ?? (ms => delay(ms)),
      now: deps.now ?? Date.now,
    });
  }
}

type AcquireClaimOutcome =
  | { outcome: 'acquired'; expectedEgressIp: string; hadPrivateIp: boolean }
  | { outcome: 'yielded'; ownerEni: string };

async function acquireClaimWithoutTakeover(
  deps: ProxyClaimDeps,
  input: {
    interfaceId: string;
    primaryPrivateIp: string;
    yieldedFile: string;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
    signal?: AbortSignal;
    onAddressDescribed?: (publicIp: string | undefined) => Promise<void>;
  }
): Promise<AcquireClaimOutcome> {
  const { interfaceId, yieldedFile, sleep, now, signal } = input;
  const instanceId = deps.identity.instanceId;
  const proxyAddress = deps.config.proxyAddress;
  let claimedPrivateIp = false;
  let newlyAssignedPrivateIp = false;
  let awaitingImdsOwnership = false;
  const unassignPrivateIp = () =>
    signal
      ? deps.aws.unassignPrivateIpAddress(interfaceId, proxyAddress, signal)
      : deps.aws.unassignPrivateIpAddress(interfaceId, proxyAddress);

  const yieldToPeer = async (
    ownerEni: string,
    observedHolders: Array<{ networkInterfaceId: string }>
  ): Promise<AcquireClaimOutcome> => {
    throwIfAborted(signal);
    await deps.writeClaimYielded(yieldedFile);
    throwIfAborted(signal);
    await (
      signal ? deps.removeLocalAddress(proxyAddress, signal) : deps.removeLocalAddress(proxyAddress)
    ).catch(() => {});
    if (
      shouldReleasePrivateIp({
        observedHolders,
        interfaceId,
        claimedPrivateIp,
      })
    ) {
      throwIfAborted(signal);
      await unassignPrivateIp().catch(() => {});
      newlyAssignedPrivateIp = false;
    }
    return { outcome: 'yielded', ownerEni };
  };

  try {
    throwIfAborted(signal);
    const { holders, address } = await describeClaimState(deps, signal);
    claimedPrivateIp = holders.some(eni => eni.networkInterfaceId === interfaceId);
    throwIfAborted(signal);
    await input.onAddressDescribed?.(address?.publicIp);
    const ownerEni = peerClaimOwner({ holders, address, interfaceId, instanceId });
    if (ownerEni) return yieldToPeer(ownerEni, holders);
    if (!address) {
      throw new Error(`Elastic IP ${deps.config.egressAllocationId} was not found`);
    }
    const hadPrivateIp = claimedPrivateIp;
    const expectedEgressIp = address.publicIp;

    if (!claimedPrivateIp) {
      try {
        throwIfAborted(signal);
        // Never pass AllowReassignment=true so we cannot steal from a healthy peer.
        await (signal
          ? deps.aws.assignPrivateIpAddress(interfaceId, proxyAddress, false, signal)
          : deps.aws.assignPrivateIpAddress(interfaceId, proxyAddress, false));
        claimedPrivateIp = true;
        newlyAssignedPrivateIp = true;
      } catch (error) {
        if (signal?.aborted) throw error;
        // A replacement may win the race between DescribeNetworkInterfaces and Assign. Re-check
        // both addresses before surfacing the error so a lost race yields cleanly.
        const raced = await describeClaimState(deps, signal);
        const racedOwner = peerClaimOwner({
          holders: raced.holders,
          address: raced.address,
          interfaceId,
          instanceId,
        });
        if (racedOwner) return yieldToPeer(racedOwner, raced.holders);
        throw error;
      }
    }

    // Re-verify both resources immediately before AssociateAddress: a concurrent replacement
    // may have taken .10 or the Elastic IP since our initial Describe.
    throwIfAborted(signal);
    const verified = await describeClaimState(deps, signal);
    const verifiedOwner = peerClaimOwner({
      holders: verified.holders,
      address: verified.address,
      interfaceId,
      instanceId,
    });
    if (verifiedOwner) return yieldToPeer(verifiedOwner, verified.holders);
    if (!verified.address) {
      throw new Error(`Elastic IP ${deps.config.egressAllocationId} was not found`);
    }
    if (!verified.holders.some(eni => eni.networkInterfaceId === interfaceId)) {
      throw new Error(`Network interface ${interfaceId} no longer holds ${proxyAddress}`);
    }

    const associatedWithOurPrimaryIp =
      verified.address.networkInterfaceId === interfaceId &&
      verified.address.privateIpAddress === input.primaryPrivateIp;
    if (!associatedWithOurPrimaryIp) {
      try {
        throwIfAborted(signal);
        // Never pass AllowReassociation=true here: EC2 rejects the call if a replacement owns
        // the Elastic IP, so this path yields instead of stealing it.
        await (signal
          ? deps.aws.associateAddress(
              deps.config.egressAllocationId,
              interfaceId,
              input.primaryPrivateIp,
              false,
              signal
            )
          : deps.aws.associateAddress(
              deps.config.egressAllocationId,
              interfaceId,
              input.primaryPrivateIp,
              false
            ));
      } catch (error) {
        if (signal?.aborted) throw error;
        // A replacement may win the EIP between DescribeAddress and Associate. Re-check both
        // addresses before surfacing the error so a lost race yields cleanly.
        const raced = await describeClaimState(deps, signal);
        const racedOwner = peerClaimOwner({
          holders: raced.holders,
          address: raced.address,
          interfaceId,
          instanceId,
        });
        if (racedOwner) return yieldToPeer(racedOwner, raced.holders);
        throw error;
      }
    }

    throwIfAborted(signal);
    await (signal
      ? deps.configureLocalAddress(proxyAddress, signal)
      : deps.configureLocalAddress(proxyAddress));
    awaitingImdsOwnership = true;
    try {
      await waitForImdsOwnership({
        networkState: deps.networkState,
        proxyAddress,
        expectedEgressIp,
        timeoutMs: deps.imdsConfirmTimeoutMs ?? 30_000,
        sleep,
        now,
        signal,
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      await (
        signal
          ? deps.removeLocalAddress(proxyAddress, signal)
          : deps.removeLocalAddress(proxyAddress)
      ).catch(() => {});
      awaitingImdsOwnership = false;
      throwIfAborted(signal);
      const raced = await describeClaimState(deps, signal).catch(() => undefined);
      if (raced) {
        const racedOwner = peerClaimOwner({
          holders: raced.holders,
          address: raced.address,
          interfaceId,
          instanceId,
        });
        if (racedOwner) return yieldToPeer(racedOwner, raced.holders);
      }
      throw error;
    }
    awaitingImdsOwnership = false;
    newlyAssignedPrivateIp = false;
    return { outcome: 'acquired', expectedEgressIp, hadPrivateIp };
  } catch (error) {
    if (!signal?.aborted) {
      if (awaitingImdsOwnership) {
        await (
          signal
            ? deps.removeLocalAddress(proxyAddress, signal)
            : deps.removeLocalAddress(proxyAddress)
        ).catch(() => {});
      }
      if (newlyAssignedPrivateIp) {
        newlyAssignedPrivateIp = false;
        if (!signal?.aborted) {
          await unassignPrivateIp().catch(() => {});
        }
      }
    }
    throw error;
  }
}

export type ProxyClaimBootResult =
  | { interfaceId: string; expectedEgressIp: string }
  | { skipped: 'reconcile-confirmed' }
  | { skipped: 'yielded' };

/**
 * Boot path for an instance that already completed its initial CloudFormation signal and then
 * rebooted. /run markers and the local /32 were wiped, but the stack is finished: never use a
 * forcible takeover claim and never signal FAILURE. Restore local state if IMDS still confirms
 * ownership; otherwise delegate to acquireClaimWithoutTakeover, which yields when a peer owns .10
 * or the Elastic IP and, when yielding, unassigns .10 from this ENI if shouldReleasePrivateIp
 * holds (this ENI is observed as holder or claimed .10 with no peer reported holding it). If no
 * peer owns either address, reclaim an unassigned .10 without AllowReassignment.
 */
async function proxyClaimPostSignalBoot(
  deps: ProxyClaimDeps,
  input: {
    expectedFile: string;
    yieldedFile: string;
    sleep: (ms: number) => Promise<void>;
    now: () => number;
  }
): Promise<ProxyClaimBootResult> {
  const { expectedFile, yieldedFile, sleep, now } = input;
  const state = await deps.networkState();
  const storedExpectedIp = await deps.readExpectedEgressIp(expectedFile);

  if (state.localIpv4s.includes(deps.config.proxyAddress) && state.publicIp) {
    let expectedEgressIp = storedExpectedIp;
    if (!expectedEgressIp) {
      // /run is wiped on reboot, so verify the address IMDS reports against the allocation
      // instead of trusting any public IP attached to this ENI.
      const address = await deps.aws.describeAddress(deps.config.egressAllocationId);
      if (address && !addressOwnedByPeer(address, state.interfaceId, deps.identity.instanceId)) {
        expectedEgressIp = address.publicIp;
      }
    }
    if (expectedEgressIp && state.publicIp === expectedEgressIp) {
      await deps.configureLocalAddress(deps.config.proxyAddress);
      await deps.writeExpectedEgressIp(expectedFile, state.publicIp);
      return { interfaceId: state.interfaceId, expectedEgressIp: state.publicIp };
    }
  }

  const result = await acquireClaimWithoutTakeover(deps, {
    interfaceId: state.interfaceId,
    primaryPrivateIp: state.primaryPrivateIp,
    yieldedFile,
    sleep,
    now,
  });
  if (result.outcome === 'yielded') return { skipped: 'yielded' };
  await deps.writeExpectedEgressIp(expectedFile, result.expectedEgressIp);
  return { interfaceId: state.interfaceId, expectedEgressIp: result.expectedEgressIp };
}

/**
 * Option B boot sequence (runs before dnsmasq and stack-proxy.mjs):
 * 1. Preflight while on ephemeral IP (old proxy untouched): verify EIP and SSM proxy CA access.
 * 2. Claim 10.84.0.10 + associate EIP onto primary private IP.
 * 3. Add local 10.84.0.10/32 noprefixroute and wait for IMDS confirmation of both .10 and EIP.
 * Any failure signals CloudFormation FAILURE promptly without stranding .10.
 *
 * When reconciliation already confirmed both addresses in this boot, the unit is running again
 * only because the proxy start pulled in the failed claim. It then does no AWS work: the takeover
 * claim could take the address back from a replacement that claimed it meanwhile. The same applies
 * when reconciliation yielded .10 to a replacement.
 *
 * Once the persistent signal-complete marker exists, the stack is finished and a reboot must never
 * perform a forcible takeover: it restores ownership from IMDS or yields/reclaims without
 * AllowReassignment, and never signals CloudFormation FAILURE.
 */
export async function proxyClaimBoot(deps: ProxyClaimDeps): Promise<ProxyClaimBootResult> {
  const sleep = deps.sleep ?? (ms => delay(ms));
  const now = deps.now ?? Date.now;
  const expectedFile = deps.config.expectedEgressIpFile ?? DEFAULT_EXPECTED_EGRESS_IP_FILE;
  const confirmedFile = deps.config.claimConfirmedFile ?? DEFAULT_CLAIM_CONFIRMED_FILE;
  const yieldedFile = deps.config.claimYieldedFile ?? DEFAULT_CLAIM_YIELDED_FILE;
  const signalFile = deps.config.signalMarkerFile ?? DEFAULT_SIGNAL_MARKER_FILE;
  let claimedInterfaceId: string | undefined;

  if (await deps.hasClaimConfirmed(confirmedFile)) return { skipped: 'reconcile-confirmed' };
  if (await deps.hasClaimYielded(yieldedFile)) return { skipped: 'yielded' };
  if (await deps.hasSignalMarker(signalFile)) {
    return proxyClaimPostSignalBoot(deps, { expectedFile, yieldedFile, sleep, now });
  }

  try {
    // Stage 1: Preflight while on ephemeral IP (old proxy remains untouched).
    const address = await deps.aws.describeAddress(deps.config.egressAllocationId);
    if (!address) {
      throw new Error(`Elastic IP ${deps.config.egressAllocationId} was not found`);
    }
    const expectedEgressIp = address.publicIp;
    // Verify SSM access to the proxy CA path (ParameterNotFound is valid on first-ever stack boot).
    await deps.aws.readParameter(`/kilo/${deps.config.installationId}/proxy-ca`);

    // Stage 2: Claim .10 and reassociate the Elastic IP onto this ENI's primary private IP.
    const state = await deps.networkState();
    claimedInterfaceId = state.interfaceId;
    await assignWithRetry({
      aws: deps.aws,
      interfaceId: state.interfaceId,
      proxyAddress: deps.config.proxyAddress,
      timeoutMs: deps.assignTimeoutMs ?? 120_000,
      sleep,
      now,
    });
    await deps.aws.associateAddress(
      deps.config.egressAllocationId,
      state.interfaceId,
      state.primaryPrivateIp,
      true
    );
    await deps.configureLocalAddress(deps.config.proxyAddress);

    // Stage 3: Wait for IMDS to observe both .10 and the Elastic IP before letting proxy listen.
    await waitForImdsOwnership({
      networkState: deps.networkState,
      proxyAddress: deps.config.proxyAddress,
      expectedEgressIp,
      timeoutMs: deps.imdsConfirmTimeoutMs ?? 30_000,
      sleep,
      now,
    });
    await deps.writeExpectedEgressIp(expectedFile, expectedEgressIp);
    return { interfaceId: state.interfaceId, expectedEgressIp };
  } catch (error) {
    await rollbackAfterClaimFailure(deps, claimedInterfaceId, true);
    throw error;
  }
}

export type ProxySignalResult = { signaled: 'SUCCESS' } | { signaled: 'skipped' };

/**
 * Waits for /run/kilo-proxy/ready (written only after listeners + DO snapshot succeed) AND IMDS
 * confirmation of .10 + EIP, then signals CloudFormation SUCCESS once. The marker makes later boots
 * skip the wait: a completed stack rejects every signal, and its healthy proxy stays untouched.
 * During creation a timeout still signals FAILURE and releases .10 so CFN rolls back at once.
 *
 * Once readiness and IMDS ownership are confirmed, a SUCCESS signaling failure is not readiness
 * evidence: retryable errors back off until the deadline and non-retryable errors fail fast, but
 * neither sends FAILURE nor releases the claimed address. Only positively observing that the
 * proxy is no longer ready and owned re-enters the failure-rollback path.
 */
export async function proxyClaimSignal(deps: ProxyClaimDeps): Promise<ProxySignalResult> {
  const sleep = deps.sleep ?? (ms => delay(ms));
  const now = deps.now ?? Date.now;
  const expectedFile = deps.config.expectedEgressIpFile ?? DEFAULT_EXPECTED_EGRESS_IP_FILE;
  const readyFile = deps.config.readyFile ?? DEFAULT_READY_FILE;
  const markerFile = deps.config.signalMarkerFile ?? DEFAULT_SIGNAL_MARKER_FILE;
  const deadline = now() + (deps.signalTimeoutMs ?? 120_000);
  let interfaceId: string | undefined;
  let hasSignalError = false;
  let lastSignalError: unknown;
  let signalBackoffMs = SIGNAL_RETRY_INITIAL_BACKOFF_MS;

  async function markSignaled() {
    await deps.writeSignalMarker(markerFile).catch(() => {});
  }

  if (await deps.hasSignalMarker(markerFile)) return { signaled: 'skipped' };

  try {
    const expectedEgressIp =
      (await deps.readExpectedEgressIp(expectedFile)) ??
      (await deps.aws.describeAddress(deps.config.egressAllocationId))?.publicIp;
    if (!expectedEgressIp) throw new Error('Expected egress IP unavailable for readiness signal');
    while (true) {
      let ready = false;
      let state: InstanceNetworkState | undefined;
      try {
        [ready, state] = await Promise.all([deps.hasReadyMarker(readyFile), deps.networkState()]);
        interfaceId = state.interfaceId;
      } catch (error) {
        // A transient IMDS read is not evidence that the proxy is unhealthy, and must not clear a
        // previously recorded SUCCESS signaling failure so a blip at the deadline cannot roll back
        // a ready proxy.
        console.error(
          `proxy-claim: readiness retry: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (state && ready && ownsAddressAndEip(state, deps.config.proxyAddress, expectedEgressIp)) {
        try {
          await deps.aws.signalResource(
            deps.config.stackName,
            deps.config.proxyResourceId,
            deps.identity.instanceId,
            'SUCCESS'
          );
          await markSignaled();
          return { signaled: 'SUCCESS' };
        } catch (error) {
          if (isStackNotSignaling(error)) {
            await markSignaled();
            return { signaled: 'skipped' };
          }
          hasSignalError = true;
          lastSignalError = error;
          if (!isRetryableSignalError(error)) {
            throw new Error('CloudFormation SUCCESS signal failed', { cause: error });
          }
          console.error(
            `proxy-claim: signal retry: ${error instanceof Error ? error.message : String(error)}`
          );
          // Retry with bounded exponential backoff below.
        }
      } else if (state) {
        // Readiness was positively observed to be absent or ownership lost; a proxy that stays
        // unready past the deadline must still signal FAILURE and release its claim.
        hasSignalError = false;
        lastSignalError = undefined;
        signalBackoffMs = SIGNAL_RETRY_INITIAL_BACKOFF_MS;
      }
      if (now() >= deadline) {
        if (hasSignalError) {
          throw new Error('CloudFormation SUCCESS signal was not delivered before deadline', {
            cause: lastSignalError,
          });
        }
        throw new Error('Proxy did not become ready with .10 and EIP before signal deadline');
      }
      if (hasSignalError) {
        const waitMs = Math.min(signalBackoffMs, deadline - now());
        signalBackoffMs = Math.min(signalBackoffMs * 2, SIGNAL_RETRY_MAX_BACKOFF_MS);
        await sleep(waitMs);
      } else {
        await sleep(1_000);
      }
    }
  } catch (error) {
    if (hasSignalError) throw error;
    // Only a stack that still waits for this signal may fail and release .10. A rejected FAILURE
    // means the stack finished creating, so the healthy proxy keeps its address. Transient
    // FAILURE-signal errors are retried with a bounded budget; regardless of how signaling ends
    // (except for a completed stack), release the claimed address before surfacing the error.
    const failure = await signalFailureWithRetry(deps, { sleep, now });
    if (failure.outcome === 'skipped') {
      await markSignaled();
      return { signaled: 'skipped' };
    }
    await releaseClaim(deps, interfaceId);
    throw error;
  }
}

export type ProxyReconcileResult =
  | { action: 'healthy' }
  | { action: 'started' }
  | { action: 'yielded'; ownerEni: string }
  | { action: 'reclaimed' }
  | { action: 'reassociated_eip' };

export const DEFAULT_RECONCILE_INTERVAL_MS = 15_000;

export interface ProxyClaimReconcileLoopOptions {
  intervalMs?: number;
  signal?: AbortSignal;
  onResult?: (result: ProxyReconcileResult) => void;
  onError?: (error: unknown) => void;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal);
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      promise.catch(() => {});
      reject(abortError(signal));
    };
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        cleanup();
        resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      }
    );
  });
}

function reconcileSleep(
  customSleep: ((ms: number) => Promise<void>) | undefined,
  signal?: AbortSignal
): (ms: number) => Promise<void> {
  if (!signal) return customSleep ?? (ms => delay(ms));
  if (!customSleep) return ms => delay(ms, undefined, { signal });
  return ms => {
    throwIfAborted(signal);
    return raceAbort(customSleep(ms), signal);
  };
}

function waitForReconcileInterval(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, ms);
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function proxyClaimReconcileLoop(
  deps: ProxyClaimDeps,
  options: ProxyClaimReconcileLoopOptions | AbortSignal = {}
): Promise<void> {
  const resolved: ProxyClaimReconcileLoopOptions =
    options instanceof AbortSignal ? { signal: options } : options;
  const intervalMs = resolved.intervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error('Reconcile interval must be a positive finite number');
  }
  const signal = resolved.signal;
  while (!signal?.aborted) {
    try {
      const result = await proxyClaimReconcile(deps, signal);
      if (signal?.aborted) break;
      resolved.onResult?.(result);
    } catch (error) {
      if (signal?.aborted) break;
      if (resolved.onError) {
        resolved.onError(error);
      } else {
        console.error(
          `proxy-claim: reconcile failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (signal?.aborted) break;
    if (!(await waitForReconcileInterval(intervalMs, signal))) break;
  }
}

/**
 * Periodic reconciliation (15s timer):
 * - Zero AWS API calls in steady state (checks IMDS only).
 * - If .10 or EIP was lost:
 *   - Yields while another ENI holds .10 or another ENI/instance owns the Elastic IP (healthy
 *     replacement in progress; see peerClaimOwner).
 *   - Immediately reclaims .10 (without AllowReassignment) + EIP when .10 is unassigned (CFN
 *     rollback terminated the failed replacement) or when our ENI still holds .10 without EIP.
 */
export async function proxyClaimReconcile(
  deps: ProxyClaimDeps,
  signal?: AbortSignal
): Promise<ProxyReconcileResult> {
  const sleep = reconcileSleep(deps.sleep, signal);
  const now = deps.now ?? Date.now;
  const expectedFile = deps.config.expectedEgressIpFile ?? DEFAULT_EXPECTED_EGRESS_IP_FILE;
  const readyFile = deps.config.readyFile ?? DEFAULT_READY_FILE;
  const confirmedFile = deps.config.claimConfirmedFile ?? DEFAULT_CLAIM_CONFIRMED_FILE;
  const yieldedFile = deps.config.claimYieldedFile ?? DEFAULT_CLAIM_YIELDED_FILE;

  throwIfAborted(signal);
  let expectedEgressIp = await deps.readExpectedEgressIp(expectedFile);
  if (!expectedEgressIp) {
    throwIfAborted(signal);
    const address = signal
      ? await deps.aws.describeAddress(deps.config.egressAllocationId, signal)
      : await deps.aws.describeAddress(deps.config.egressAllocationId);
    if (!address) throw new Error(`Elastic IP ${deps.config.egressAllocationId} was not found`);
    expectedEgressIp = address.publicIp;
    throwIfAborted(signal);
    await deps.writeExpectedEgressIp(expectedFile, expectedEgressIp);
  }

  throwIfAborted(signal);
  const state = await deps.networkState();
  throwIfAborted(signal);
  if (ownsAddressAndEip(state, deps.config.proxyAddress, expectedEgressIp)) {
    await deps.removeClaimYielded(yieldedFile).catch(() => {});
    throwIfAborted(signal);
    // Re-assert local address in case DHCP lease renewal flushed the secondary /32.
    await (signal
      ? deps.configureLocalAddress(deps.config.proxyAddress, signal)
      : deps.configureLocalAddress(deps.config.proxyAddress));
    throwIfAborted(signal);
    if (!(await (signal ? deps.proxyRunning(signal) : deps.proxyRunning()))) {
      throwIfAborted(signal);
      // The boot claim can fail on a transient preflight while the ENI still owns both
      // addresses, and systemd then never starts the dependent proxy. Mark the confirmed
      // ownership first: starting the proxy pulls in the failed claim unit, and its retry must
      // not run the takeover claim. Then start the proxy.
      await deps.writeClaimConfirmed(confirmedFile);
      throwIfAborted(signal);
      await (signal ? deps.restartProxy(signal) : deps.restartProxy());
      return { action: 'started' };
    }
    return { action: 'healthy' };
  }

  // Ownership is lost or incomplete: strip local .10 immediately so no partial traffic is served.
  throwIfAborted(signal);
  await deps.removeReadyMarker(readyFile).catch(() => {});
  throwIfAborted(signal);
  await (
    signal
      ? deps.removeLocalAddress(deps.config.proxyAddress, signal)
      : deps.removeLocalAddress(deps.config.proxyAddress)
  ).catch(() => {});

  throwIfAborted(signal);
  const result = await acquireClaimWithoutTakeover(deps, {
    interfaceId: state.interfaceId,
    primaryPrivateIp: state.primaryPrivateIp,
    yieldedFile,
    sleep,
    now,
    signal,
    onAddressDescribed: async publicIp => {
      if (publicIp && publicIp !== expectedEgressIp) {
        throwIfAborted(signal);
        expectedEgressIp = publicIp;
        await deps.writeExpectedEgressIp(expectedFile, publicIp);
      }
    },
  });
  throwIfAborted(signal);
  if (result.outcome === 'yielded') return { action: 'yielded', ownerEni: result.ownerEni };
  // Ownership is confirmed. Record it before the restart pulls in a failed claim unit, so its
  // retry cannot reassign the address while this ENI owns it.
  await deps.writeClaimConfirmed(confirmedFile);
  throwIfAborted(signal);
  await deps.removeClaimYielded(yieldedFile).catch(() => {});
  throwIfAborted(signal);
  await (signal ? deps.restartProxy(signal) : deps.restartProxy());
  return { action: result.hadPrivateIp ? 'reassociated_eip' : 'reclaimed' };
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
export const DEFAULT_RESTART_TIMEOUT_MS = 30_000;
const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;

export interface CommandOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class CommandTimeoutError extends Error {
  readonly command: string;
  readonly timeoutMs: number;

  constructor(command: string, timeoutMs: number) {
    super(`Command ${command} timed out after ${timeoutMs}ms`);
    this.name = 'CommandTimeoutError';
    this.command = command;
    this.timeoutMs = timeoutMs;
  }
}

function killCommandProcess(child: ChildProcess) {
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Fall back to killing the direct child below.
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // The child may already have exited.
  }
}

function assertValidCommandTimeout(timeoutMs: number) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Command timeout must be a positive finite number');
  }
}

function runCommand(
  command: string,
  args: readonly string[],
  options: CommandOptions = {}
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  try {
    assertValidCommandTimeout(timeoutMs);
  } catch (error) {
    return Promise.reject(error);
  }
  const { signal } = options;
  if (signal?.aborted) return Promise.reject(abortError(signal));

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;
    let stdout = '';
    let stdoutBytes = 0;
    const timer = setTimeout(() => {
      const error = new CommandTimeoutError(command, timeoutMs);
      terminate();
      settle(() => reject(error));
    }, timeoutMs);

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const destroyStreams = () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const terminate = () => {
      killCommandProcess(child);
      destroyStreams();
      child.unref();
    };
    const onAbort = () => {
      if (!signal) return;
      const reason = abortError(signal);
      terminate();
      settle(() => reject(reason));
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdoutBytes >= MAX_COMMAND_OUTPUT_BYTES) return;
      const remaining = MAX_COMMAND_OUTPUT_BYTES - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdout += slice.toString('utf8');
      stdoutBytes += slice.length;
    });
    child.stderr?.on('data', () => {});
    child.on('error', error => {
      settle(() => reject(error));
    });
    child.on('close', (code, closeSignal) => {
      if (settled) return;
      destroyStreams();
      if (code === 0) {
        settle(() => resolve(stdout));
        return;
      }
      const detail = closeSignal ? `signal ${closeSignal}` : `code ${code ?? 'unknown'}`;
      settle(() => reject(new Error(`Command ${command} exited with ${detail}`)));
    });

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function defaultNetworkDevice(options: CommandOptions = {}): Promise<string> {
  const stdout = await runCommand('ip', ['-o', 'route', 'show', 'default'], options);
  const match = /\bdev\s+([^\s]+)/.exec(stdout);
  if (!match?.[1]) throw new Error('Default network interface not found');
  return match[1];
}

export function hasKernelAddress(
  address: string,
  interfaces: ReturnType<typeof networkInterfaces> = networkInterfaces()
): boolean {
  return Object.values(interfaces).some(entries =>
    entries?.some(entry => entry.address === address)
  );
}

async function replaceKernelAddress(address: string, dev: string, options: CommandOptions = {}) {
  await runCommand(
    'ip',
    ['addr', 'replace', `${address}/32`, 'dev', dev, 'noprefixroute'],
    options
  );
}

export async function configureKernelAddress(
  address: string,
  options: {
    interfaces?: ReturnType<typeof networkInterfaces>;
    defaultDevice?: () => Promise<string>;
    replaceAddress?: (address: string, dev: string) => Promise<void>;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
) {
  const commandOptions: CommandOptions = {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
  throwIfAborted(options.signal);
  if (options.timeoutMs !== undefined) assertValidCommandTimeout(options.timeoutMs);
  if (hasKernelAddress(address, options.interfaces)) return;
  const defaultDevice = options.defaultDevice ?? (() => defaultNetworkDevice(commandOptions));
  const replaceAddress =
    options.replaceAddress ??
    ((target: string, device: string) => replaceKernelAddress(target, device, commandOptions));
  const dev = await defaultDevice();
  await replaceAddress(address, dev);
}

export async function removeKernelAddress(
  address: string,
  options: CommandOptions = {}
): Promise<void> {
  throwIfAborted(options.signal);
  if (options.timeoutMs !== undefined) assertValidCommandTimeout(options.timeoutMs);
  const dev = await defaultNetworkDevice(options);
  try {
    await runCommand('ip', ['addr', 'del', `${address}/32`, 'dev', dev], options);
  } catch (error) {
    if (error instanceof CommandTimeoutError || options.signal?.aborted) throw error;
  }
}

async function checkProxySystemdActive(options: CommandOptions = {}): Promise<boolean> {
  try {
    await runCommand('systemctl', ['is-active', '--quiet', 'kilo-proxy.service'], options);
    return true;
  } catch (error) {
    if (error instanceof CommandTimeoutError || options.signal?.aborted) throw error;
    return false;
  }
}

export async function restartProxyService(options: CommandOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESTART_TIMEOUT_MS;
  throwIfAborted(options.signal);
  assertValidCommandTimeout(timeoutMs);
  await runCommand('systemctl', ['restart', 'kilo-proxy.service'], {
    timeoutMs,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
}

export async function isProxyServiceRunning(
  readyFile: string,
  options: {
    fileExists?: (path: string) => boolean;
    systemdActive?: () => Promise<boolean>;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<boolean> {
  throwIfAborted(options.signal);
  if (options.timeoutMs !== undefined) assertValidCommandTimeout(options.timeoutMs);
  if ((options.fileExists ?? existsSync)(readyFile)) return true;
  if (options.systemdActive) return options.systemdActive();
  return checkProxySystemdActive({
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  });
}

async function writeFileAtomically(path: string, content: string) {
  const directory = dirname(path);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  const handle = await open(tmp, 'w', 0o600);
  try {
    await handle.writeFile(content);
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
  const dirHandle = await open(directory, 'r').catch(() => undefined);
  if (dirHandle) {
    await dirHandle.sync().catch(() => {});
    await dirHandle.close().catch(() => {});
  }
}

const envSchema = awsStackProxyEnvV2Schema
  .pick({
    KILO_INSTALLATION_ID: true,
    KILO_PROXY_ADDRESS: true,
    KILO_EGRESS_ALLOCATION_ID: true,
    KILO_PUBLIC_SUBNET_ID: true,
    KILO_STACK_NAME: true,
    KILO_PROXY_RESOURCE_ID: true,
  })
  .extend({
    KILO_EXPECTED_EGRESS_IP_FILE: awsStackProxyEnvFilePathSchema.optional(),
    KILO_READY_FILE: awsStackProxyEnvFilePathSchema.optional(),
    KILO_SIGNAL_MARKER_FILE: awsStackProxyEnvFilePathSchema.optional(),
  });

async function runCli(mode: string | undefined) {
  if (mode !== 'boot' && mode !== 'signal' && mode !== 'reconcile' && mode !== 'watch') {
    throw new Error('Usage: proxy-claim <boot|signal|reconcile|watch>');
  }
  const env = envSchema.parse(process.env);
  const role = createInstanceRole();
  const identity = await role.identity();
  const aws = createProxyControlAws({ role, identity });
  const readyFile = env.KILO_READY_FILE ?? DEFAULT_READY_FILE;
  const deps: ProxyClaimDeps = {
    config: {
      installationId: env.KILO_INSTALLATION_ID,
      proxyAddress: env.KILO_PROXY_ADDRESS,
      egressAllocationId: env.KILO_EGRESS_ALLOCATION_ID,
      publicSubnetId: env.KILO_PUBLIC_SUBNET_ID,
      stackName: env.KILO_STACK_NAME,
      proxyResourceId: env.KILO_PROXY_RESOURCE_ID,
      expectedEgressIpFile: env.KILO_EXPECTED_EGRESS_IP_FILE,
      readyFile: env.KILO_READY_FILE,
      signalMarkerFile: env.KILO_SIGNAL_MARKER_FILE,
    },
    identity,
    networkState: () => role.networkState(),
    aws,
    configureLocalAddress: (address, signal) =>
      configureKernelAddress(address, signal ? { signal } : {}),
    removeLocalAddress: (address, signal) => removeKernelAddress(address, signal ? { signal } : {}),
    writeExpectedEgressIp: async (path, publicIp) => {
      await writeFileAtomically(path, `${publicIp}\n`);
    },
    readExpectedEgressIp: async path => {
      try {
        const text = (await readFile(path, 'utf8')).trim();
        const parsed = z.ipv4().safeParse(text);
        return parsed.success ? parsed.data : undefined;
      } catch {
        return undefined;
      }
    },
    hasReadyMarker: async path => existsSync(path),
    removeReadyMarker: async path => {
      await rm(path, { force: true });
    },
    writeSignalMarker: async path => {
      await writeFileAtomically(path, `${new Date().toISOString()}\n`);
    },
    hasSignalMarker: async path => existsSync(path),
    restartProxy: signal => restartProxyService(signal ? { signal } : {}),
    proxyRunning: signal => isProxyServiceRunning(readyFile, signal ? { signal } : {}),
    hasClaimConfirmed: async path => existsSync(path),
    writeClaimConfirmed: async path => {
      await writeFileAtomically(path, `${new Date().toISOString()}\n`);
    },
    hasClaimYielded: async path => existsSync(path),
    writeClaimYielded: async path => {
      await writeFileAtomically(path, `${new Date().toISOString()}\n`);
    },
    removeClaimYielded: async path => {
      await rm(path, { force: true });
    },
  };
  if (mode === 'boot') {
    const result = await proxyClaimBoot(deps);
    console.log(JSON.stringify(result));
  } else if (mode === 'signal') {
    const result = await proxyClaimSignal(deps);
    console.log(JSON.stringify(result));
  } else {
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
    try {
      if (mode === 'reconcile') {
        const result = await proxyClaimReconcile(deps, controller.signal);
        console.log(JSON.stringify(result));
      } else {
        await proxyClaimReconcileLoop(deps, {
          signal: controller.signal,
          onResult: result => console.log(JSON.stringify(result)),
        });
      }
    } finally {
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
    }
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  void runCli(process.argv[2]).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
    console.error(`proxy-claim failed: ${detail}`);
    process.exitCode = 1;
  });
}
