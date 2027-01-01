import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { startIsolatedEnvironment, type RunningIsolatedEnvironment } from './lifecycle';
import { verifyThirdPartyOidc } from './oidc';
import { assertOwnsRoot, readVerifiedBundleIdentity } from './plan';
import { signInAndOnboardWebUser } from './product-flow';

function letterSuffix(bytes = 8): string {
  return [...randomBytes(bytes)].map(byte => String.fromCharCode(97 + (byte % 26))).join('');
}

function dockerContainerNames(filter: string): string[] {
  const result = spawnSync('docker', ['ps', '-a', '--filter', filter, '--format', '{{.Names}}'], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Failed to list containers for ${filter}: ${result.stderr}`);
  }
  return result.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

export function assertDisjointPorts(first: Record<string, number>, second: Record<string, number>) {
  const occupied = new Set(Object.values(first));
  const overlappingPorts = Object.values(second).filter(port => occupied.has(port));
  if (overlappingPorts.length > 0) {
    throw new Error(`Ports overlap between instances: ${overlappingPorts.join(', ')}`);
  }
  return overlappingPorts;
}

type TeardownInstance = {
  plan: Pick<
    RunningIsolatedEnvironment['plan'],
    'worktreeRoot' | 'root' | 'instanceId' | 'origins'
  > & {
    names: { composeProject: string; containers: { identityDb: string } };
    secrets: { ownershipToken: string };
  };
  stop(): Promise<void>;
};

export async function verifyInstanceTeardown(
  first: TeardownInstance,
  second: TeardownInstance,
  listContainers = dockerContainerNames
) {
  for (const [plan, other] of [
    [first.plan, second.plan],
    [second.plan, first.plan],
  ]) {
    const { worktreeRoot, root, instanceId } = plan;
    const owner = { worktreeRoot, root, instanceId, ownerToken: plan.secrets.ownershipToken };
    assertOwnsRoot(owner);
    assert.throws(
      () => assertOwnsRoot({ ...owner, ownerToken: other.secrets.ownershipToken }),
      /ownership verification failed/,
      `${instanceId} must reject the other instance's ownership token`
    );
  }

  async function checkSecondProfile(phase: string) {
    const response = await fetch(`${second.plan.origins.web}/api/profile`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    });
    await response.body?.cancel();
    if (response.status !== 401) {
      throw new Error(`Expected signed-out profile status 401 ${phase}, got ${response.status}`);
    }
    return response.status;
  }

  async function stopOnce(instance: TeardownInstance) {
    const { instanceId, names, root } = instance.plan;
    await instance.stop();
    const ownedContainersLeft = listContainers(
      `label=com.docker.compose.project=${names.composeProject}`
    );
    const identity = names.containers.identityDb;
    const identityContainerLeft = listContainers(`name=${identity}`).includes(identity);
    const rootLeft = lstatSync(root, { throwIfNoEntry: false }) !== undefined;
    if (ownedContainersLeft.length > 0 || identityContainerLeft || rootLeft) {
      throw new Error(`Teardown of ${instanceId} left owned resources behind`);
    }
    return { ownedContainersLeft, identityContainerLeft, rootLeft };
  }

  async function stopAndVerify(instance: TeardownInstance) {
    await stopOnce(instance);
    return { ...(await stopOnce(instance)), idempotent: true };
  }

  const webStatus = await checkSecondProfile('before first teardown');
  const firstTeardown = await stopAndVerify(first);
  const afterStop = await checkSecondProfile('after first teardown');
  const secondTeardown = await stopAndVerify(second);
  return {
    ownership: { wrongOwnerRefused: true },
    otherInstance: { webStatus, ready: true },
    firstTeardown,
    otherInstanceAfterFirstStop: { webStatus: afterStop },
    secondTeardown,
  };
}

async function main(): Promise<void> {
  const worktreeRoot = resolve(process.env.KILO_ACCEPTANCE_WORKTREE ?? process.cwd());
  const bundleDir = process.env.KILO_ACCEPTANCE_BUNDLE;
  if (bundleDir === undefined || bundleDir === '') {
    throw new Error('KILO_ACCEPTANCE_BUNDLE must point at a verified local runtime bundle');
  }
  const evidence: Record<string, unknown> = {
    startedAt: new Date().toISOString(),
    worktreeRoot,
    bundleDir: resolve(bundleDir),
    scope: [
      'bundle-identity-verification-and-corrupt-input-rejection',
      'two-concurrent-instances-from-one-bundle-in-separate-roots',
      'instance-readiness-descriptor-and-disjoint-ports-names-secrets',
      'real-local-uts-third-party-oidc-loopback-dcr-pkce-email-consent-revocation-logout',
      'signed-out-web-sign-in-through-local-uts-onboarding-and-account-balance-catalog-fetch',
      'ownership-checked-idempotent-teardown-and-no-owned-containers-or-roots-left',
      'other-instance-remains-usable-after-first-teardown',
    ],
    pendingAcceptanceCriteria: [
      'normal-contract synthetic account funding (local seed / payment boundary)',
      'real sandbox launch and deterministic catalog turn',
      'metered usage record observation',
      'insufficient-balance denial',
      'cancel-during-turn with sandbox teardown after success/cancel/failure',
    ],
  };

  const verifiedBundle = await readVerifiedBundleIdentity(bundleDir);
  const corruptBundleDir = join(worktreeRoot, '.wrangler', 'isolated', `corrupt-${letterSuffix()}`);
  mkdirSync(dirname(corruptBundleDir), { recursive: true, mode: 0o700 });
  await mkdir(corruptBundleDir, { recursive: true, mode: 0o700 });
  try {
    await writeFile(
      join(corruptBundleDir, 'manifest.json'),
      JSON.stringify({ format: 1, lane: 'production', sandboxRevision: 'x', releases: [] })
    );
    await assert.rejects(
      readVerifiedBundleIdentity(corruptBundleDir),
      /Unsupported runtime local bundle lane: production/
    );
    evidence.corruptBundleRejected = true;
  } finally {
    rmSync(corruptBundleDir, { recursive: true, force: true });
  }

  const running: RunningIsolatedEnvironment[] = [];
  try {
    const progress = (message: string) => console.log(`[acceptance] ${message}`);
    const first = await startIsolatedEnvironment({
      worktreeRoot,
      bundleDir,
      label: 'accept-a',
      onProgress: progress,
    });
    running.push(first);
    const second = await startIsolatedEnvironment({
      worktreeRoot,
      bundleDir,
      label: 'accept-b',
      onProgress: progress,
    });
    running.push(second);

    const [a, b] = [first.plan, second.plan];
    const overlappingPorts = assertDisjointPorts(a.ports, b.ports);
    if (
      a.portOffset === b.portOffset ||
      a.names.composeProject === b.names.composeProject ||
      a.names.database === b.names.database ||
      a.secrets.nextauthSecret === b.secrets.nextauthSecret ||
      a.root === b.root
    ) {
      throw new Error('Instance names, offsets, secrets or roots overlap');
    }
    evidence.isolation = {
      instances: [
        {
          instanceId: a.instanceId,
          portOffset: a.portOffset,
          root: a.root,
          composeProject: a.names.composeProject,
        },
        {
          instanceId: b.instanceId,
          portOffset: b.portOffset,
          root: b.root,
          composeProject: b.names.composeProject,
        },
      ],
      overlappingPorts,
      secretsDistinct: a.secrets.nextauthSecret !== b.secrets.nextauthSecret,
      bundleIdentity: {
        sandboxRevision: a.bundle.sandboxRevision,
        releases: a.bundle.releases.map(release => ({
          harness: release.harness,
          cliVersion: release.cliVersion,
          wrapperVersion: release.wrapperVersion,
          descriptorSha256: release.descriptorSha256,
          artifacts: release.artifacts,
        })),
        expectedSandboxVersions: a.bundle.expectedSandboxVersions,
        declaredDeviation: a.bundle.declaredDeviation,
      },
    };

    const oidc = await verifyThirdPartyOidc({
      utsOrigin: a.origins.uts,
      email: `oidc-${letterSuffix()}@example.test`,
      getCode: email => first.mocks.mail.waitForCode(email, 15_000),
      log: progress,
    });
    evidence.oidc = oidc;

    const web = await signInAndOnboardWebUser({
      webOrigin: a.origins.web,
      utsOrigin: a.origins.uts,
      email: `user-${letterSuffix()}@example.test`,
      getCode: email => first.mocks.mail.waitForCode(email, 15_000),
      log: progress,
    });
    evidence.webJourney = {
      signedOutProfileStatus: web.signedOutProfileStatus,
      signedIn: web.signedIn,
      onboardingStatus: web.onboardingStatus,
      onboardingRedirect: web.onboardingRedirect,
      profileStatus: web.profileStatus,
      balance: web.balance,
      balanceStatus: web.balanceStatus,
      policyStatus: web.policyStatus,
      catalogStatus: web.catalogStatus,
      deterministicModelIds: web.deterministicModelIds,
    };

    Object.assign(evidence, await verifyInstanceTeardown(first, second));

    evidence.verifiedBundle = {
      sandboxRevision: verifiedBundle.sandboxRevision,
      expectedSandboxVersions: verifiedBundle.expectedSandboxVersions,
    };
    evidence.completedAt = new Date().toISOString();
    evidence.result = 'partial-live-acceptance';

    const evidencePath = resolve(
      process.env.KILO_ISOLATED_EVIDENCE_PATH ??
        join(worktreeRoot, '.wrangler', 'isolated', 'acceptance-evidence.json')
    );
    mkdirSync(dirname(evidencePath), { recursive: true, mode: 0o700 });
    writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
    console.log(JSON.stringify({ evidencePath, result: evidence.result }));
  } catch (error) {
    const failures = [error];
    for (const instance of running) {
      try {
        await instance.stop();
      } catch (cleanupError) {
        failures.push(cleanupError);
      }
    }
    if (failures.length > 1) throw new AggregateError(failures, 'Acceptance and cleanup failed');
    throw error;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  void main().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
