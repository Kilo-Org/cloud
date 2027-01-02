import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { queryIsolatedCloudJson, sqlLiteral } from './cloud-db';
import { startIsolatedEnvironment, type RunningIsolatedEnvironment } from './lifecycle';
import { verifyThirdPartyOidc } from './oidc';
import { assertOwnsRoot, readVerifiedBundleIdentity, type IsolatedEnvironmentPlan } from './plan';
import { signInAndOnboardWebUser } from './product-flow';
import {
  createInitialMessageId,
  createWebProductClient,
  fundSyntheticAccountThroughStripe,
  getLatestAssistantMessage,
  getSandboxStatus,
  getSessionMessages,
  interruptCloudAgentSession,
  messageError,
  messageText,
  prepareCloudAgentSession,
  signOutWebBrowser,
  teardownCloudAgentSession,
  verifyTeardownOwnership,
  type PreparedCloudSession,
  type SandboxStatus,
  type SessionMessage,
  type WebProductClient,
} from './product-session';
import {
  assertObservedSandboxMatchesManifest,
  verifyImportedRuntimeState,
} from './runtime-evidence';

const PUBLIC_REPO_URL = 'https://github.com/octocat/Hello-World.git';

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

async function waitFor<T>(
  label: string,
  timeoutMs: number,
  probe: () => Promise<T | null | undefined>,
  intervalMs = 500
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== null && value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError === undefined ? '' : `: ${String(lastError)}`}`
  );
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

export type InstanceTeardownHooks = {
  beforeFirstTeardown?: () => Promise<Record<string, unknown>>;
  afterFirstTeardown?: () => Promise<Record<string, unknown>>;
};

export async function verifyInstanceTeardown(
  first: TeardownInstance,
  second: TeardownInstance,
  listContainers = dockerContainerNames,
  hooks: InstanceTeardownHooks = {}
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
  const survivorBefore =
    hooks.beforeFirstTeardown === undefined ? null : await hooks.beforeFirstTeardown();
  const firstTeardown = await stopAndVerify(first);
  const afterStop =
    hooks.afterFirstTeardown === undefined
      ? await checkSecondProfile('after first teardown')
      : null;
  const survivorAfter =
    hooks.afterFirstTeardown === undefined ? null : await hooks.afterFirstTeardown();
  const secondTeardown = await stopAndVerify(second);
  return {
    ownership: { wrongOwnerRefused: true },
    otherInstance: { webStatus, ready: true },
    ...(survivorBefore === null
      ? {}
      : { otherInstanceSignedInBeforeFirstTeardown: survivorBefore }),
    firstTeardown,
    otherInstanceAfterFirstStop: survivorAfter ?? { webStatus: afterStop },
    secondTeardown,
  };
}

type UsageRow = {
  id: string;
  provider: string | null;
  model: string | null;
  requested_model: string | null;
  feature: string | null;
  mode: string | null;
  session_id: string | null;
  status_code: number | null;
  has_error: boolean | null;
  is_free: boolean | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost: number | null;
};

type WorktreeRow = {
  worktree_id: string;
  deletion_started_at: string | null;
  deletion_completed_at: string | null;
  runtime_locations: unknown[];
  session_manifest: unknown[];
  deleted_session_ids: string[];
};

type IntervalRow = {
  id: string;
  status: string;
  close_reason: string | null;
  session_id: string | null;
  settled_billable_seconds: number | null;
  billing_mode: string | null;
};

type SessionCleanupEvidence = {
  sessionRowsRemaining: number;
  worktreeDeletedAt: string;
  worktreeRuntimeLocations: number;
  worktreeSessionManifest: number;
  openIntervals: number;
  sessionIntervals: Array<{
    status: string;
    close_reason: string | null;
    settled_billable_seconds: number | null;
    billing_mode: string | null;
  }>;
};

function queryUsageRows(plan: IsolatedEnvironmentPlan, userId: string): UsageRow[] {
  return queryIsolatedCloudJson<UsageRow>(
    plan,
    `SELECT id, provider, model, requested_model, feature, mode, session_id, status_code, has_error, is_free, input_tokens, output_tokens, cost
     FROM microdollar_usage_view
     WHERE kilo_user_id = ${sqlLiteral(userId)}
     ORDER BY created_at DESC
     LIMIT 25`
  );
}

async function waitForActiveSandbox(
  client: WebProductClient,
  cloudAgentSessionId: string
): Promise<SandboxStatus> {
  const result = await waitFor(
    'sandbox active',
    180_000,
    async () => {
      const status = await getSandboxStatus(client, cloudAgentSessionId);
      if (status.status === 'active') return { kind: 'active' as const, status };
      if (status.status === 'error' || /fail/i.test(status.detailCode ?? '')) {
        return { kind: 'error' as const, status };
      }
      return null;
    },
    1_000
  );
  if (result.kind === 'error') {
    throw new Error(`Sandbox failed before becoming active: ${JSON.stringify(result.status)}`);
  }
  return result.status;
}

async function verifySessionCleanup(
  plan: IsolatedEnvironmentPlan,
  input: {
    userId: string;
    session: PreparedCloudSession;
    requireMeteredInterval: boolean;
  }
): Promise<SessionCleanupEvidence> {
  return waitFor(
    'session teardown cleanup',
    30_000,
    async () => {
      const sessionRows = queryIsolatedCloudJson<{ session_id: string }>(
        plan,
        `SELECT session_id FROM cli_sessions_v2 WHERE session_id = ${sqlLiteral(input.session.kiloSessionId)}`
      );
      const worktrees = queryIsolatedCloudJson<WorktreeRow>(
        plan,
        `SELECT worktree_id, deletion_started_at, deletion_completed_at, runtime_locations, session_manifest, deleted_session_ids
         FROM cloud_agent_worktrees
         WHERE worktree_id = ${sqlLiteral(input.session.worktreeId)}`
      );
      const worktree = worktrees[0];
      const intervals = queryIsolatedCloudJson<IntervalRow>(
        plan,
        `SELECT id, status, close_reason, session_id, settled_billable_seconds, billing_mode
         FROM container_usage_interval
         WHERE subject_id = ${sqlLiteral(input.userId)}
         ORDER BY started_at DESC
         LIMIT 50`
      );
      const openIntervals = intervals.filter(interval => interval.status !== 'closed');
      const sessionIntervals = intervals.filter(
        interval => interval.session_id === input.session.cloudAgentSessionId
      );
      const sessionIntervalsClosed = sessionIntervals.every(
        interval => interval.status === 'closed'
      );
      const hasMeteredInterval =
        !input.requireMeteredInterval ||
        sessionIntervals.some(
          interval =>
            interval.billing_mode === 'paid' && (interval.settled_billable_seconds ?? 0) > 0
        );
      if (
        sessionRows.length !== 0 ||
        worktree === undefined ||
        worktree.deletion_completed_at === null ||
        !Array.isArray(worktree.runtime_locations) ||
        worktree.runtime_locations.length !== 0 ||
        !Array.isArray(worktree.session_manifest) ||
        worktree.session_manifest.length !== 0 ||
        openIntervals.length !== 0 ||
        sessionIntervals.length === 0 ||
        !sessionIntervalsClosed ||
        !hasMeteredInterval
      ) {
        return null;
      }
      return {
        sessionRowsRemaining: sessionRows.length,
        worktreeDeletedAt: worktree.deletion_completed_at,
        worktreeRuntimeLocations: worktree.runtime_locations.length,
        worktreeSessionManifest: worktree.session_manifest.length,
        openIntervals: openIntervals.length,
        sessionIntervals: sessionIntervals.map(interval => ({
          status: interval.status,
          close_reason: interval.close_reason,
          settled_billable_seconds: interval.settled_billable_seconds,
          billing_mode: interval.billing_mode,
        })),
      };
    },
    500
  );
}

type TurnTeardownEvidence = {
  ownership: Awaited<ReturnType<typeof verifyTeardownOwnership>> | null;
  teardown: Awaited<ReturnType<typeof teardownCloudAgentSession>>;
  cleanup: SessionCleanupEvidence;
};

async function verifyTurnTeardown(input: {
  client: WebProductClient;
  otherClient?: WebProductClient;
  plan: IsolatedEnvironmentPlan;
  session: PreparedCloudSession;
  userId: string;
  requireMeteredInterval: boolean;
}): Promise<TurnTeardownEvidence> {
  const ownership =
    input.otherClient === undefined
      ? null
      : await verifyTeardownOwnership(input.otherClient, input.session);
  const teardown = await teardownCloudAgentSession(input.client, input.session);
  const cleanup = await verifySessionCleanup(input.plan, {
    userId: input.userId,
    session: input.session,
    requireMeteredInterval: input.requireMeteredInterval,
  });
  return { ownership, teardown, cleanup };
}

async function runSuccessfulTurn(input: {
  client: WebProductClient;
  otherClient?: WebProductClient;
  plan: IsolatedEnvironmentPlan;
  bundle: RunningIsolatedEnvironment['plan']['bundle'];
  model: string;
  userId: string;
}): Promise<Record<string, unknown>> {
  const echoToken = `pf0echo${letterSuffix(6)}`;
  const session = await prepareCloudAgentSession(input.client, {
    prompt: `__fake__:echo:${echoToken}`,
    model: input.model,
    publicRepoUrl: PUBLIC_REPO_URL,
    initialMessageId: createInitialMessageId(),
  });
  const status = await waitForActiveSandbox(input.client, session.cloudAgentSessionId);
  const observedSandbox = assertObservedSandboxMatchesManifest(
    status,
    input.bundle.expectedSandboxVersions
  );
  const assistant = await waitFor<SessionMessage>(
    'assistant turn completion',
    120_000,
    async () => {
      const page = await getSessionMessages(input.client, session.cloudAgentSessionId);
      const message = getLatestAssistantMessage(page);
      return message !== undefined &&
        message.info.time?.completed !== undefined &&
        messageText(message).includes(echoToken)
        ? message
        : null;
    },
    500
  );
  assert.equal(messageError(assistant), null);
  assert.equal(assistant.info.finish, 'stop');
  assert.equal(assistant.info.modelID, input.model);
  const tokens = assistant.info.tokens as { input?: number; output?: number } | undefined;
  assert.ok(tokens, 'Assistant turn did not report token usage');
  const usage = await waitFor<UsageRow>(
    'usage record',
    30_000,
    async () => {
      const rows = queryUsageRows(input.plan, input.userId);
      const row = rows.find(
        candidate =>
          candidate.session_id === session.kiloSessionId &&
          candidate.model === input.model &&
          candidate.requested_model === input.model &&
          candidate.status_code === 200 &&
          candidate.has_error === false &&
          candidate.input_tokens === tokens.input &&
          candidate.output_tokens === tokens.output
      );
      return row ?? null;
    },
    250
  );
  assert.equal(usage.input_tokens, tokens.input ?? null);
  assert.equal(usage.output_tokens, tokens.output ?? null);
  assert.ok((usage.input_tokens ?? 0) > 0);
  assert.ok((usage.output_tokens ?? 0) > 0);
  assert.equal(usage.mode, 'code');
  assert.equal(usage.is_free, true);
  assert.equal(usage.cost, 0);
  const teardown = await verifyTurnTeardown({
    client: input.client,
    ...(input.otherClient === undefined ? {} : { otherClient: input.otherClient }),
    plan: input.plan,
    session,
    userId: input.userId,
    requireMeteredInterval: true,
  });
  return {
    session: {
      cloudAgentSessionPrefix: session.cloudAgentSessionId.split('_')[0],
      kiloSessionPrefix: session.kiloSessionId.split('_')[0],
      worktreePrefix: session.worktreeId.split('_')[0],
    },
    observedSandbox,
    assistantTurn: {
      finish: assistant.info.finish,
      modelID: assistant.info.modelID,
      providerID: assistant.info.providerID ?? null,
      error: messageError(assistant),
      textMatchedSyntheticEchoToken: messageText(assistant).includes(echoToken),
      textLength: messageText(assistant).length,
      tokens: { input: usage.input_tokens, output: usage.output_tokens },
    },
    usageRecord: {
      provider: usage.provider,
      model: usage.model,
      requested_model: usage.requested_model,
      feature: usage.feature,
      mode: usage.mode,
      status_code: usage.status_code,
      has_error: usage.has_error,
      is_free: usage.is_free,
      cost: usage.cost,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      sessionMatchesKiloSession: usage.session_id === session.kiloSessionId,
    },
    ...teardown,
  };
}

async function runCancelledTurn(input: {
  client: WebProductClient;
  otherClient: WebProductClient;
  plan: IsolatedEnvironmentPlan;
  bundle: RunningIsolatedEnvironment['plan']['bundle'];
  model: string;
  userId: string;
}): Promise<Record<string, unknown>> {
  const session = await prepareCloudAgentSession(input.client, {
    prompt: '__fake__:slow:40:700',
    model: input.model,
    publicRepoUrl: PUBLIC_REPO_URL,
    initialMessageId: createInitialMessageId(),
  });
  const status = await waitForActiveSandbox(input.client, session.cloudAgentSessionId);
  const observedSandbox = assertObservedSandboxMatchesManifest(
    status,
    input.bundle.expectedSandboxVersions
  );
  await waitFor(
    'streaming assistant turn',
    60_000,
    async () => {
      const page = await getSessionMessages(input.client, session.cloudAgentSessionId);
      const message = getLatestAssistantMessage(page);
      return message !== undefined && message.info.time?.completed === undefined ? message : null;
    },
    250
  );
  await new Promise(resolve => setTimeout(resolve, 500));
  const interruptStartedAt = Date.now();
  const interrupt = await interruptCloudAgentSession(input.client, session.cloudAgentSessionId);
  assert.equal(interrupt.success, true);
  const assistant = await waitFor<SessionMessage>(
    'cancelled assistant turn',
    20_000,
    async () => {
      const page = await getSessionMessages(input.client, session.cloudAgentSessionId);
      const message = getLatestAssistantMessage(page);
      return message !== undefined &&
        message.info.time?.completed !== undefined &&
        messageError(message) !== null
        ? message
        : null;
    },
    250
  );
  const interruptElapsedMs = Date.now() - interruptStartedAt;
  const error = messageError(assistant);
  assert.ok(
    error !== null && /interrupted/i.test(error),
    `Expected interruption error, got ${error}`
  );
  assert.ok(assistant.info.time?.completed !== undefined, 'Interrupted turn did not complete');
  assert.ok(
    interruptElapsedMs < 15_000,
    `Interrupted turn took too long to stop: ${interruptElapsedMs}ms`
  );
  const teardown = await verifyTurnTeardown({
    client: input.client,
    otherClient: input.otherClient,
    plan: input.plan,
    session,
    userId: input.userId,
    requireMeteredInterval: false,
  });
  return {
    session: {
      cloudAgentSessionPrefix: session.cloudAgentSessionId.split('_')[0],
      kiloSessionPrefix: session.kiloSessionId.split('_')[0],
    },
    observedSandbox,
    interrupt: {
      success: interrupt.success,
      message: interrupt.message,
      processesFound: interrupt.processesFound,
      elapsedMs: interruptElapsedMs,
    },
    assistantTurn: {
      error,
      completed: assistant.info.time?.completed !== undefined,
      textLength: messageText(assistant).length,
    },
    ...teardown,
  };
}

async function runFailedTurn(input: {
  client: WebProductClient;
  otherClient: WebProductClient;
  plan: IsolatedEnvironmentPlan;
  bundle: RunningIsolatedEnvironment['plan']['bundle'];
  model: string;
  userId: string;
}): Promise<Record<string, unknown>> {
  const session = await prepareCloudAgentSession(input.client, {
    prompt: `__fake__:error-terminal:${letterSuffix(6)}`,
    model: input.model,
    publicRepoUrl: PUBLIC_REPO_URL,
    initialMessageId: createInitialMessageId(),
  });
  const status = await waitForActiveSandbox(input.client, session.cloudAgentSessionId);
  const observedSandbox = assertObservedSandboxMatchesManifest(
    status,
    input.bundle.expectedSandboxVersions
  );
  const assistant = await waitFor<SessionMessage>(
    'failed assistant turn',
    60_000,
    async () => {
      const page = await getSessionMessages(input.client, session.cloudAgentSessionId);
      const message = getLatestAssistantMessage(page);
      return message !== undefined &&
        message.info.time?.completed !== undefined &&
        messageError(message) !== null
        ? message
        : null;
    },
    500
  );
  const error = messageError(assistant);
  assert.ok(error !== null && error.length > 0, 'Expected the fake turn to fail');
  const teardown = await verifyTurnTeardown({
    client: input.client,
    otherClient: input.otherClient,
    plan: input.plan,
    session,
    userId: input.userId,
    requireMeteredInterval: false,
  });
  return {
    session: {
      cloudAgentSessionPrefix: session.cloudAgentSessionId.split('_')[0],
      kiloSessionPrefix: session.kiloSessionId.split('_')[0],
    },
    observedSandbox,
    assistantTurn: {
      error,
      finish: assistant.info.finish ?? null,
      textLength: messageText(assistant).length,
    },
    ...teardown,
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
      'normal-stripe-boundary-synthetic-account-funding-and-insufficient-balance-denial',
      'verified-local-runtime-bundle-import-and-observed-sandbox-runtime-digests',
      'deterministic-gateway-catalog-turn-usage-record-and-cancel-failure-lifecycle',
      'ownership-checked-idempotent-teardown-after-success-cancel-failure-and-no-orphans',
      'web-revocation-logout-and-second-instance-remains-usable-with-real-sandbox',
      'ownership-checked-idempotent-instance-teardown-and-no-owned-containers-or-roots-left',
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

    const webEmail = `user-${letterSuffix()}@example.test`;
    const web = await signInAndOnboardWebUser({
      webOrigin: a.origins.web,
      utsOrigin: a.origins.uts,
      email: webEmail,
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
    const client = createWebProductClient({
      webOrigin: a.origins.web,
      cookieHeader: web.cookieHeader,
    });
    const catalogModels = await client.getCatalogModels();
    const catalogIds = catalogModels.map(model => model.id);
    const deterministicModel = web.deterministicModelIds.find(id => catalogIds.includes(id));
    assert.ok(deterministicModel, 'Normal gateway catalog did not expose a deterministic model');
    const paidModel = catalogModels.find(model => {
      if (/fake|deterministic/i.test(model.id)) return false;
      if (model.isFree === true) return false;
      if (model.isFree === false) return true;
      const prompt = Number(model.pricing?.prompt);
      const completion = Number(model.pricing?.completion);
      return Number.isFinite(prompt) && Number.isFinite(completion) && prompt > 0 && completion > 0;
    });
    assert.ok(paidModel, 'Normal gateway catalog did not expose a paid model');
    evidence.catalog = {
      status: web.catalogStatus,
      totalModels: catalogModels.length,
      deterministicModel,
      deterministicExposedThroughGatewayCatalog: catalogIds.includes(deterministicModel),
      paidModel: paidModel.id,
      paidModelReportedFree: paidModel.isFree ?? null,
    };

    const denial = await client.rawMutation('cloudAgentNext.prepareSession', {
      prompt: 'balance denial probe',
      mode: 'code',
      model: paidModel.id,
      publicRepoUrl: PUBLIC_REPO_URL,
      autoInitiate: true,
      operationKey: randomUUID(),
    });
    assert.equal(denial.status, 402);
    assert.equal(denial.error?.code, 'PAYMENT_REQUIRED');
    assert.match(denial.error?.message ?? '', /Insufficient credits: \$1 minimum required/);
    const sessionsAfterDenial = queryIsolatedCloudJson<{ session_id: string }>(
      a,
      `SELECT session_id FROM cli_sessions_v2 WHERE kilo_user_id = ${sqlLiteral(web.userId)}`
    );
    assert.equal(sessionsAfterDenial.length, 0);
    evidence.insufficientBalance = {
      model: paidModel.id,
      balance: web.balance,
      status: denial.status,
      code: denial.error?.code ?? null,
      message: denial.error?.message ?? null,
      sessionsCreated: sessionsAfterDenial.length,
    };

    const funding = await fundSyntheticAccountThroughStripe({
      client,
      webOrigin: a.origins.web,
      mocks: first.mocks,
      userId: web.userId,
    });
    assert.equal(funding.creditedUsd, funding.amountUsd);
    evidence.funding = {
      ...funding,
      method: 'normal /payments/topup checkout and signed charge.succeeded webhook boundary',
    };

    const runtimeImport = await verifyImportedRuntimeState({
      plan: a,
      expectedBundle: verifiedBundle,
      verifyStoredObjects: true,
    });
    assert.equal(runtimeImport.storedDescriptorMatched, true);
    assert.equal(runtimeImport.storedArtifactsMatched, true);
    evidence.runtimeImport = runtimeImport;

    const otherWeb = await signInAndOnboardWebUser({
      webOrigin: a.origins.web,
      utsOrigin: a.origins.uts,
      email: `other-${letterSuffix()}@example.test`,
      getCode: email => first.mocks.mail.waitForCode(email, 15_000),
      log: progress,
    });
    const otherClient = createWebProductClient({
      webOrigin: a.origins.web,
      cookieHeader: otherWeb.cookieHeader,
    });
    const otherProfile = await otherClient.getProfile();
    assert.equal(otherProfile.user?.id, otherWeb.userId);

    const successTurn = await runSuccessfulTurn({
      client,
      otherClient,
      plan: a,
      bundle: a.bundle,
      model: deterministicModel,
      userId: web.userId,
    });
    const successObserved = successTurn.observedSandbox as {
      kiloCliVersion: string;
      wrapperVersion: string;
    };
    assert.equal(successObserved.kiloCliVersion, runtimeImport.observedCliVersion);
    assert.equal(successObserved.wrapperVersion, runtimeImport.wrapperVersion);
    evidence.runtimeMatch = {
      imported: runtimeImport,
      observed: successObserved,
      observedCliVersionMatchesManifest: true,
      observedWrapperVersionMatchesManifest: true,
      cliDigest: runtimeImport.cliDigest,
      wrapperDigest: runtimeImport.wrapperDigest,
      storedDescriptorDigestMatched: runtimeImport.storedDescriptorMatched,
      storedCliAndWrapperDigestsMatched: runtimeImport.storedArtifactsMatched,
    };
    const cancelTurn = await runCancelledTurn({
      client,
      otherClient,
      plan: a,
      bundle: a.bundle,
      model: deterministicModel,
      userId: web.userId,
    });
    const failedTurn = await runFailedTurn({
      client,
      otherClient,
      plan: a,
      bundle: a.bundle,
      model: deterministicModel,
      userId: web.userId,
    });
    evidence.sandbox = {
      catalogModel: deterministicModel,
      success: successTurn,
      cancel: cancelTurn,
      failure: failedTurn,
    };

    const signOutEvidence = await signOutWebBrowser(client, {
      revokeAllBrowsers: true,
      expectedUserId: web.userId,
    });
    const otherProfileAfterSignOut = await otherClient.getProfile();
    assert.equal(otherProfileAfterSignOut.user?.id, otherWeb.userId);
    evidence.revocationLogout = {
      webSignOut: signOutEvidence,
      oidc: {
        revocationRejected: oidc.revocationRejected,
        loggedOut: oidc.loggedOut,
        afterLogoutError: oidc.afterLogoutError,
      },
      otherSyntheticAccountUnaffected: true,
    };

    let survivorClient: WebProductClient | null = null;
    let survivorUserId: string | null = null;
    let survivorModel: string | null = null;
    const twoInstanceEvidence = await verifyInstanceTeardown(first, second, dockerContainerNames, {
      async beforeFirstTeardown() {
        const survivorWeb = await signInAndOnboardWebUser({
          webOrigin: b.origins.web,
          utsOrigin: b.origins.uts,
          email: `survivor-${letterSuffix()}@example.test`,
          getCode: email => second.mocks.mail.waitForCode(email, 15_000),
          log: progress,
        });
        const survivor = createWebProductClient({
          webOrigin: b.origins.web,
          cookieHeader: survivorWeb.cookieHeader,
        });
        const survivorCatalog = await survivor.getCatalogIds();
        const model = survivorWeb.deterministicModelIds.find(id => survivorCatalog.includes(id));
        assert.ok(model, 'Second instance catalog did not expose the deterministic model');
        const survivorFunding = await fundSyntheticAccountThroughStripe({
          client: survivor,
          webOrigin: b.origins.web,
          mocks: second.mocks,
          userId: survivorWeb.userId,
        });
        assert.equal(survivorFunding.creditedUsd, survivorFunding.amountUsd);
        survivorClient = survivor;
        survivorUserId = survivorWeb.userId;
        survivorModel = model;
        return {
          signedIn: survivorWeb.signedIn,
          profileStatus: survivorWeb.profileStatus,
          deterministicModelIds: survivorWeb.deterministicModelIds,
          funding: survivorFunding,
        };
      },
      async afterFirstTeardown() {
        assert.ok(survivorClient && survivorUserId && survivorModel);
        const profile = await survivorClient.getProfile();
        assert.equal(profile.user?.id, survivorUserId);
        const balance = await survivorClient.getBalance();
        assert.equal(balance.balance, 20);
        const catalog = await survivorClient.getCatalogIds();
        assert.ok(catalog.includes(survivorModel));
        const secondRuntimeImport = await verifyImportedRuntimeState({
          plan: b,
          expectedBundle: verifiedBundle,
          verifyStoredObjects: true,
        });
        assert.equal(secondRuntimeImport.storedDescriptorMatched, true);
        assert.equal(secondRuntimeImport.storedArtifactsMatched, true);
        const turn = await runSuccessfulTurn({
          client: survivorClient,
          plan: b,
          bundle: b.bundle,
          model: survivorModel,
          userId: survivorUserId,
        });
        return {
          signedInProfileStatus: 200,
          balance: balance.balance,
          catalogHasDeterministicModel: true,
          runtimeImport: secondRuntimeImport,
          sandboxTurn: turn,
        };
      },
    });
    evidence.twoInstanceTeardown = twoInstanceEvidence;

    evidence.verifiedBundle = {
      sandboxRevision: verifiedBundle.sandboxRevision,
      expectedSandboxVersions: verifiedBundle.expectedSandboxVersions,
    };
    evidence.completedAt = new Date().toISOString();
    evidence.result = 'live-acceptance-passed';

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
