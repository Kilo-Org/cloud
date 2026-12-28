import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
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

const execFileAsync = promisify(execFile);

export const DEFAULT_EXPECTED_EGRESS_IP_FILE = '/run/kilo-proxy/expected-egress-ip';
export const DEFAULT_READY_FILE = '/run/kilo-proxy/ready';
export const DEFAULT_SIGNAL_MARKER_FILE = '/var/lib/kilo-proxy/signal-complete';
/**
 * Written by reconciliation after it confirms this ENI owns both addresses. The claim unit runs
 * again only because the proxy start pulls in its failed unit; the marker makes that retry skip
 * the takeover claim so it cannot take the address back from a replacement.
 */
export const DEFAULT_CLAIM_CONFIRMED_FILE = '/run/kilo-proxy/claim-confirmed';
/**
 * Written when the proxy yields .10 to another ENI. It lives on persistent storage alongside the
 * signal marker because the release updater restarts the proxy and a host reboot wipes /run; this
 * marker makes every later boot exit before the takeover claim, so a displaced proxy cannot take
 * .10 and the Elastic IP back from a healthy replacement.
 */
export const DEFAULT_CLAIM_YIELDED_FILE = '/var/lib/kilo-proxy/claim-yielded';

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
  configureLocalAddress: (address: string) => Promise<void>;
  removeLocalAddress: (address: string) => Promise<void>;
  writeExpectedEgressIp: (path: string, publicIp: string) => Promise<void>;
  readExpectedEgressIp: (path: string) => Promise<string | undefined>;
  hasReadyMarker: (path: string) => Promise<boolean>;
  removeReadyMarker: (path: string) => Promise<void>;
  writeSignalMarker: (path: string) => Promise<void>;
  hasSignalMarker: (path: string) => Promise<boolean>;
  /** Whether a reconcile run already confirmed ownership in this boot. */
  hasClaimConfirmed: (path: string) => Promise<boolean>;
  writeClaimConfirmed: (path: string) => Promise<void>;
  /** Whether reconciliation yielded .10 to another ENI in this boot. */
  hasClaimYielded: (path: string) => Promise<boolean>;
  writeClaimYielded: (path: string) => Promise<void>;
  removeClaimYielded: (path: string) => Promise<void>;
  restartProxy: () => Promise<void>;
  /** Whether kilo-proxy.service is running, so a failed boot claim can be recovered. */
  proxyRunning: () => Promise<boolean>;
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
async function describeClaimState(deps: ProxyClaimDeps) {
  const [holders, address] = await Promise.all([
    deps.aws.describeNetworkInterfacesByPrivateIp(
      deps.config.publicSubnetId,
      deps.config.proxyAddress
    ),
    deps.aws.describeAddress(deps.config.egressAllocationId),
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
}): Promise<InstanceNetworkState> {
  const deadline = input.now() + input.timeoutMs;
  while (true) {
    const state = await input.networkState();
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

function isRetryableFailureSignalError(error: unknown): boolean {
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
        !isRetryableFailureSignalError(error) ||
        attempts >= FAILURE_SIGNAL_MAX_ATTEMPTS ||
        input.now() >= deadline
      ) {
        return { outcome: 'failed', error: lastError };
      }
      const waitMs = Math.min(backoffMs, deadline - input.now());
      if (waitMs <= 0) return { outcome: 'failed', error: lastError };
      await input.sleep(waitMs);
      backoffMs = Math.min(backoffMs * 2, 10_000);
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

export type ProxyClaimBootResult =
  | { interfaceId: string; expectedEgressIp: string }
  | { skipped: 'reconcile-confirmed' }
  | { skipped: 'yielded' };

/**
 * Boot path for an instance that already completed its initial CloudFormation signal and then
 * rebooted. /run markers and the local /32 were wiped, but the stack is finished: never use a
 * forcible takeover claim, never signal FAILURE, and never unassign address ownership this ENI
 * already holds. Restore local state if IMDS still confirms ownership; otherwise yield to a peer
 * ENI holding .10, or reclaim an unassigned .10 without AllowReassignment.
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
  let claimedPrivateIp = false;
  let newlyAssignedPrivateIp = false;
  let awaitingImdsOwnership = false;
  const yieldToPeer = async (
    observedHolders: Array<{ networkInterfaceId: string }>
  ): Promise<ProxyClaimBootResult> => {
    await deps.writeClaimYielded(yieldedFile);
    await deps.removeLocalAddress(deps.config.proxyAddress).catch(() => {});
    if (
      shouldReleasePrivateIp({
        observedHolders,
        interfaceId: state.interfaceId,
        claimedPrivateIp,
      })
    ) {
      await deps.aws
        .unassignPrivateIpAddress(state.interfaceId, deps.config.proxyAddress)
        .catch(() => {});
      newlyAssignedPrivateIp = false;
    }
    return { skipped: 'yielded' };
  };
  const rollbackNewAssignment = async () => {
    if (!newlyAssignedPrivateIp) return;
    newlyAssignedPrivateIp = false;
    await deps.aws
      .unassignPrivateIpAddress(state.interfaceId, deps.config.proxyAddress)
      .catch(() => {});
  };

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

  try {
    const { holders, address } = await describeClaimState(deps);
    const otherHolder = holders.find(eni => eni.networkInterfaceId !== state.interfaceId);
    if (otherHolder) return yieldToPeer(holders);
    if (!address) {
      throw new Error(`Elastic IP ${deps.config.egressAllocationId} was not found`);
    }
    claimedPrivateIp = holders.some(eni => eni.networkInterfaceId === state.interfaceId);
    if (addressOwnedByPeer(address, state.interfaceId, deps.identity.instanceId)) {
      return yieldToPeer(holders);
    }
    const expectedEgressIp = address.publicIp;
    if (!claimedPrivateIp) {
      try {
        await deps.aws.assignPrivateIpAddress(state.interfaceId, deps.config.proxyAddress, false);
        claimedPrivateIp = true;
        newlyAssignedPrivateIp = true;
      } catch (error) {
        // A replacement may win the claim between DescribeNetworkInterfaces and Assign. Re-check
        // both addresses before surfacing the error so a lost race yields cleanly instead of
        // retrying blindly.
        const raced = await describeClaimState(deps);
        const racedOwner = peerClaimOwner({
          holders: raced.holders,
          address: raced.address,
          interfaceId: state.interfaceId,
          instanceId: deps.identity.instanceId,
        });
        if (racedOwner) return yieldToPeer(raced.holders);
        throw error;
      }
    }

    // Re-verify both resources immediately before AssociateAddress: a concurrent replacement
    // may have taken .10 or the Elastic IP since our initial Describe.
    const verified = await describeClaimState(deps);
    const verifiedOwner = peerClaimOwner({
      holders: verified.holders,
      address: verified.address,
      interfaceId: state.interfaceId,
      instanceId: deps.identity.instanceId,
    });
    if (verifiedOwner) return yieldToPeer(verified.holders);
    if (!verified.address) {
      throw new Error(`Elastic IP ${deps.config.egressAllocationId} was not found`);
    }
    if (!verified.holders.some(eni => eni.networkInterfaceId === state.interfaceId)) {
      throw new Error(
        `Network interface ${state.interfaceId} no longer holds ${deps.config.proxyAddress}`
      );
    }
    const associatedWithOurPrimaryIp =
      verified.address.networkInterfaceId === state.interfaceId &&
      verified.address.privateIpAddress === state.primaryPrivateIp;
    if (!associatedWithOurPrimaryIp) {
      try {
        // Never forcibly take the Elastic IP back from a peer: the post-signal path must yield
        // instead, and keep AllowReassociation=false so a concurrent claim cannot be stolen.
        await deps.aws.associateAddress(
          deps.config.egressAllocationId,
          state.interfaceId,
          state.primaryPrivateIp,
          false
        );
      } catch (error) {
        const raced = await describeClaimState(deps);
        const racedOwner = peerClaimOwner({
          holders: raced.holders,
          address: raced.address,
          interfaceId: state.interfaceId,
          instanceId: deps.identity.instanceId,
        });
        if (racedOwner) return yieldToPeer(raced.holders);
        throw error;
      }
    }
    await deps.configureLocalAddress(deps.config.proxyAddress);
    awaitingImdsOwnership = true;
    try {
      await waitForImdsOwnership({
        networkState: deps.networkState,
        proxyAddress: deps.config.proxyAddress,
        expectedEgressIp,
        timeoutMs: deps.imdsConfirmTimeoutMs ?? 30_000,
        sleep,
        now,
      });
    } catch (error) {
      await deps.removeLocalAddress(deps.config.proxyAddress).catch(() => {});
      awaitingImdsOwnership = false;
      const raced = await describeClaimState(deps).catch(() => undefined);
      if (raced) {
        const racedOwner = peerClaimOwner({
          holders: raced.holders,
          address: raced.address,
          interfaceId: state.interfaceId,
          instanceId: deps.identity.instanceId,
        });
        if (racedOwner) return yieldToPeer(raced.holders);
      }
      throw error;
    }
    awaitingImdsOwnership = false;
    newlyAssignedPrivateIp = false;
    await deps.writeExpectedEgressIp(expectedFile, expectedEgressIp);
    return { interfaceId: state.interfaceId, expectedEgressIp };
  } catch (error) {
    if (awaitingImdsOwnership) {
      await deps.removeLocalAddress(deps.config.proxyAddress).catch(() => {});
    }
    await rollbackNewAssignment();
    throw error;
  }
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
 */
export async function proxyClaimSignal(deps: ProxyClaimDeps): Promise<ProxySignalResult> {
  const sleep = deps.sleep ?? (ms => delay(ms));
  const now = deps.now ?? Date.now;
  const expectedFile = deps.config.expectedEgressIpFile ?? DEFAULT_EXPECTED_EGRESS_IP_FILE;
  const readyFile = deps.config.readyFile ?? DEFAULT_READY_FILE;
  const markerFile = deps.config.signalMarkerFile ?? DEFAULT_SIGNAL_MARKER_FILE;
  const deadline = now() + (deps.signalTimeoutMs ?? 120_000);
  let interfaceId: string | undefined;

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
      try {
        const [ready, state] = await Promise.all([
          deps.hasReadyMarker(readyFile),
          deps.networkState(),
        ]);
        interfaceId = state.interfaceId;
        if (ready && ownsAddressAndEip(state, deps.config.proxyAddress, expectedEgressIp)) {
          try {
            await deps.aws.signalResource(
              deps.config.stackName,
              deps.config.proxyResourceId,
              deps.identity.instanceId,
              'SUCCESS'
            );
          } catch (error) {
            if (!isStackNotSignaling(error)) throw error;
            await markSignaled();
            return { signaled: 'skipped' };
          }
          await markSignaled();
          return { signaled: 'SUCCESS' };
        }
      } catch (error) {
        // A transient IMDS read or signal failure is not evidence that the proxy is unhealthy.
        // Retry until the deadline; only then does a creating stack get a FAILURE signal.
        console.error(
          `proxy-claim: readiness retry: ${error instanceof Error ? error.message : String(error)}`
        );
      }
      if (now() >= deadline) {
        throw new Error('Proxy did not become ready with .10 and EIP before signal deadline');
      }
      await sleep(1_000);
    }
  } catch (error) {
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

/**
 * Periodic reconciliation (15s timer):
 * - Zero AWS API calls in steady state (checks IMDS only).
 * - If .10 or EIP was lost:
 *   - Yields while another ENI holds .10 (healthy replacement in progress).
 *   - Immediately reclaims .10 (without AllowReassignment) + EIP when .10 is unassigned (CFN
 *     rollback terminated the failed replacement) or when our ENI still holds .10 without EIP.
 */
export async function proxyClaimReconcile(deps: ProxyClaimDeps): Promise<ProxyReconcileResult> {
  const sleep = deps.sleep ?? (ms => delay(ms));
  const now = deps.now ?? Date.now;
  const expectedFile = deps.config.expectedEgressIpFile ?? DEFAULT_EXPECTED_EGRESS_IP_FILE;
  const readyFile = deps.config.readyFile ?? DEFAULT_READY_FILE;
  const confirmedFile = deps.config.claimConfirmedFile ?? DEFAULT_CLAIM_CONFIRMED_FILE;
  const yieldedFile = deps.config.claimYieldedFile ?? DEFAULT_CLAIM_YIELDED_FILE;

  let expectedEgressIp = await deps.readExpectedEgressIp(expectedFile);
  if (!expectedEgressIp) {
    const address = await deps.aws.describeAddress(deps.config.egressAllocationId);
    if (!address) throw new Error(`Elastic IP ${deps.config.egressAllocationId} was not found`);
    expectedEgressIp = address.publicIp;
    await deps.writeExpectedEgressIp(expectedFile, expectedEgressIp);
  }

  const state = await deps.networkState();
  if (ownsAddressAndEip(state, deps.config.proxyAddress, expectedEgressIp)) {
    await deps.removeClaimYielded(yieldedFile).catch(() => {});
    // Re-assert local address in case DHCP lease renewal flushed the secondary /32.
    await deps.configureLocalAddress(deps.config.proxyAddress);
    if (!(await deps.proxyRunning())) {
      // The boot claim can fail on a transient preflight while the ENI still owns both
      // addresses, and systemd then never starts the dependent proxy. Mark the confirmed
      // ownership first: starting the proxy pulls in the failed claim unit, and its retry must
      // not run the takeover claim. Then start the proxy.
      await deps.writeClaimConfirmed(confirmedFile);
      await deps.restartProxy();
      return { action: 'started' };
    }
    return { action: 'healthy' };
  }

  // Ownership is lost or incomplete: strip local .10 immediately so no partial traffic is served.
  await deps.removeReadyMarker(readyFile).catch(() => {});
  await deps.removeLocalAddress(deps.config.proxyAddress).catch(() => {});

  const { holders, address } = await describeClaimState(deps);
  const liveExpectedIp = address?.publicIp ?? expectedEgressIp;
  if (liveExpectedIp !== expectedEgressIp) {
    await deps.writeExpectedEgressIp(expectedFile, liveExpectedIp);
  }

  const weHoldPrivateIp = holders.some(eni => eni.networkInterfaceId === state.interfaceId);
  let claimedPrivateIp = weHoldPrivateIp;
  let newlyAssignedPrivateIp = false;
  const yieldToPeer = async (
    ownerEni: string,
    observedHolders: Array<{ networkInterfaceId: string }>
  ): Promise<ProxyReconcileResult> => {
    // The release updater restarts the proxy, which retries the failed claim unit. Record the
    // yield so that retry does not pass AllowReassignment=true and take .10 back.
    await deps.writeClaimYielded(yieldedFile);
    if (
      shouldReleasePrivateIp({
        observedHolders,
        interfaceId: state.interfaceId,
        claimedPrivateIp,
      })
    ) {
      await deps.aws
        .unassignPrivateIpAddress(state.interfaceId, deps.config.proxyAddress)
        .catch(() => {});
      newlyAssignedPrivateIp = false;
    }
    return { action: 'yielded', ownerEni };
  };

  const ownerEni = peerClaimOwner({
    holders,
    address,
    interfaceId: state.interfaceId,
    instanceId: deps.identity.instanceId,
  });
  if (ownerEni) return yieldToPeer(ownerEni, holders);

  try {
    if (!weHoldPrivateIp) {
      try {
        // Never pass AllowReassignment=true during reclaim so we cannot steal from a healthy peer.
        await deps.aws.assignPrivateIpAddress(state.interfaceId, deps.config.proxyAddress, false);
        claimedPrivateIp = true;
        newlyAssignedPrivateIp = true;
      } catch (error) {
        // A replacement may win the race between DescribeNetworkInterfaces and Assign. Re-check
        // both addresses before surfacing the error so a lost race yields cleanly.
        const raced = await describeClaimState(deps);
        const racedOwner = peerClaimOwner({
          holders: raced.holders,
          address: raced.address,
          interfaceId: state.interfaceId,
          instanceId: deps.identity.instanceId,
        });
        if (racedOwner) return yieldToPeer(racedOwner, raced.holders);
        throw error;
      }
    }

    // Re-verify both resources immediately before AssociateAddress: a concurrent replacement
    // may have taken .10 or the Elastic IP since our initial Describe.
    const verified = await describeClaimState(deps);
    const verifiedOwner = peerClaimOwner({
      holders: verified.holders,
      address: verified.address,
      interfaceId: state.interfaceId,
      instanceId: deps.identity.instanceId,
    });
    if (verifiedOwner) return yieldToPeer(verifiedOwner, verified.holders);
    if (!verified.address) {
      throw new Error(`Elastic IP ${deps.config.egressAllocationId} was not found`);
    }
    if (!verified.holders.some(eni => eni.networkInterfaceId === state.interfaceId)) {
      throw new Error(
        `Network interface ${state.interfaceId} no longer holds ${deps.config.proxyAddress}`
      );
    }

    const associatedWithOurPrimaryIp =
      verified.address.networkInterfaceId === state.interfaceId &&
      verified.address.privateIpAddress === state.primaryPrivateIp;
    if (!associatedWithOurPrimaryIp) {
      try {
        // Keep AllowReassociation=false so EC2 rejects the call if a replacement owns the EIP.
        await deps.aws.associateAddress(
          deps.config.egressAllocationId,
          state.interfaceId,
          state.primaryPrivateIp,
          false
        );
      } catch (error) {
        // A replacement may win the EIP between DescribeAddress and Associate. Re-check both
        // addresses before surfacing the error so a lost race yields cleanly.
        const raced = await describeClaimState(deps);
        const racedOwner = peerClaimOwner({
          holders: raced.holders,
          address: raced.address,
          interfaceId: state.interfaceId,
          instanceId: deps.identity.instanceId,
        });
        if (racedOwner) return yieldToPeer(racedOwner, raced.holders);
        throw error;
      }
    }

    await deps.configureLocalAddress(deps.config.proxyAddress);
    try {
      await waitForImdsOwnership({
        networkState: deps.networkState,
        proxyAddress: deps.config.proxyAddress,
        expectedEgressIp: liveExpectedIp,
        timeoutMs: deps.imdsConfirmTimeoutMs ?? 30_000,
        sleep,
        now,
      });
    } catch (error) {
      await deps.removeLocalAddress(deps.config.proxyAddress).catch(() => {});
      const raced = await describeClaimState(deps).catch(() => undefined);
      if (raced) {
        const racedOwner = peerClaimOwner({
          holders: raced.holders,
          address: raced.address,
          interfaceId: state.interfaceId,
          instanceId: deps.identity.instanceId,
        });
        if (racedOwner) return yieldToPeer(racedOwner, raced.holders);
      }
      throw error;
    }
    newlyAssignedPrivateIp = false;
    // Ownership is confirmed. Record it before the restart pulls in a failed claim unit, so its
    // retry cannot reassign the address while this ENI owns it.
    await deps.writeClaimConfirmed(confirmedFile);
    await deps.removeClaimYielded(yieldedFile).catch(() => {});
    await deps.restartProxy();
    return { action: weHoldPrivateIp ? 'reassociated_eip' : 'reclaimed' };
  } catch (error) {
    if (newlyAssignedPrivateIp) {
      newlyAssignedPrivateIp = false;
      await deps.aws
        .unassignPrivateIpAddress(state.interfaceId, deps.config.proxyAddress)
        .catch(() => {});
    }
    throw error;
  }
}

async function defaultNetworkDevice(): Promise<string> {
  const { stdout } = await execFileAsync('ip', ['-o', 'route', 'show', 'default']);
  const match = /\bdev\s+([^\s]+)/.exec(stdout);
  if (!match?.[1]) throw new Error('Default network interface not found');
  return match[1];
}

async function configureKernelAddress(address: string) {
  const dev = await defaultNetworkDevice();
  await execFileAsync('ip', ['addr', 'replace', `${address}/32`, 'dev', dev, 'noprefixroute']);
}

async function removeKernelAddress(address: string) {
  const dev = await defaultNetworkDevice();
  await execFileAsync('ip', ['addr', 'del', `${address}/32`, 'dev', dev]).catch(() => {});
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
  if (mode !== 'boot' && mode !== 'signal' && mode !== 'reconcile') {
    throw new Error('Usage: proxy-claim <boot|signal|reconcile>');
  }
  const env = envSchema.parse(process.env);
  const role = createInstanceRole();
  const identity = await role.identity();
  const aws = createProxyControlAws({ role, identity });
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
    configureLocalAddress: configureKernelAddress,
    removeLocalAddress: removeKernelAddress,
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
    restartProxy: async () => {
      await execFileAsync('systemctl', ['restart', 'kilo-proxy.service']);
    },
    proxyRunning: async () => {
      try {
        await execFileAsync('systemctl', ['is-active', '--quiet', 'kilo-proxy.service']);
        return true;
      } catch {
        return false;
      }
    },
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
    const result = await proxyClaimReconcile(deps);
    console.log(JSON.stringify(result));
  }
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  void runCli(process.argv[2]).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
    console.error(`proxy-claim failed: ${detail}`);
    process.exitCode = 1;
  });
}
