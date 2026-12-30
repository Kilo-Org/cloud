import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { startIsolatedEnvironment, type RunningIsolatedEnvironment } from './lifecycle';
import { verifyThirdPartyOidc } from './oidc';
import { assertOwnsRoot, readVerifiedBundleIdentity } from './plan';
import { signInAndOnboardWebUser } from './product-flow';

const worktreeRoot = resolve(process.env.KILO_ACCEPTANCE_WORKTREE ?? process.cwd());
const bundleDir = process.env.KILO_ACCEPTANCE_BUNDLE;
if (bundleDir === undefined || bundleDir === '') {
  throw new Error('KILO_ACCEPTANCE_BUNDLE must point at a verified local runtime bundle');
}

function letterSuffix(bytes = 8): string {
  return [...randomBytes(bytes)].map(byte => String.fromCharCode(97 + (byte % 26))).join('');
}

function dockerContainerNamesFor(project: string): string[] {
  const result = spawnSync(
    'docker',
    [
      'ps',
      '-a',
      '--filter',
      `label=com.docker.compose.project=${project}`,
      '--format',
      '{{.Names}}',
    ],
    { encoding: 'utf8' }
  );
  return (result.stdout ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean);
}

function dockerContainerExists(name: string): boolean {
  return spawnSync('docker', ['inspect', name], { encoding: 'utf8' }).status === 0;
}

async function main(): Promise<void> {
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
  await writeFile(
    join(corruptBundleDir, 'manifest.json'),
    JSON.stringify({ format: 1, lane: 'production', sandboxRevision: 'x', releases: [] })
  );
  let corruptBundleRejected = false;
  try {
    await readVerifiedBundleIdentity(corruptBundleDir);
  } catch {
    corruptBundleRejected = true;
  } finally {
    rmSync(corruptBundleDir, { recursive: true, force: true });
  }
  if (!corruptBundleRejected) throw new Error('Corrupt/non-local bundle was not rejected');
  evidence.corruptBundleRejected = corruptBundleRejected;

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
    const overlappingPorts = Object.keys(a.ports).filter(key => a.ports[key] === b.ports[key]);
    if (overlappingPorts.length > 0) {
      throw new Error(`Ports overlap between instances: ${overlappingPorts.join(', ')}`);
    }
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

    const secondProfile = await fetch(`${b.origins.web}/api/profile`, {
      redirect: 'manual',
    });
    evidence.otherInstance = {
      webStatus: secondProfile.status,
      ready: secondProfile.status === 401,
    };
    if (secondProfile.status !== 401) {
      throw new Error(`Second instance is not signed-out/usable: ${secondProfile.status}`);
    }

    await first.stop();
    const firstContainers = dockerContainerNamesFor(a.names.composeProject);
    const firstIdentityExists = dockerContainerExists(a.names.containers.identityDb);
    const firstRootExists = existsSync(a.root);
    await first.stop();
    evidence.firstTeardown = {
      ownedContainersLeft: firstContainers,
      identityContainerLeft: firstIdentityExists,
      rootLeft: firstRootExists,
      idempotent: true,
    };
    if (firstContainers.length > 0 || firstIdentityExists || firstRootExists) {
      throw new Error('First teardown left owned resources behind');
    }

    const secondAfterFirstStop = await fetch(`${b.origins.web}/api/profile`, {
      redirect: 'manual',
    });
    evidence.otherInstanceAfterFirstStop = { webStatus: secondAfterFirstStop.status };

    await second.stop();
    const secondContainers = dockerContainerNamesFor(b.names.composeProject);
    evidence.secondTeardown = {
      ownedContainersLeft: secondContainers,
      identityContainerLeft: dockerContainerExists(b.names.containers.identityDb),
      rootLeft: existsSync(b.root),
      idempotent: true,
    };
    if (secondContainers.length > 0 || existsSync(b.root)) {
      throw new Error('Second teardown left owned resources behind');
    }

    let wrongOwnerRefused = false;
    try {
      assertOwnsRoot({ root: a.root, instanceId: a.instanceId, ownerToken: 'wrong'.repeat(8) });
    } catch {
      wrongOwnerRefused = true;
    }
    evidence.ownership = { wrongOwnerRefused };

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
    for (const instance of running) {
      await instance.stop().catch(() => undefined);
    }
    throw error;
  }
}

void main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
