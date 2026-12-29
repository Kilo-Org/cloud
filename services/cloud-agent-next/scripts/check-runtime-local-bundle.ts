import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { SandboxStatusSnapshotSchema } from '../src/shared/sandbox-status.js';
import { loadDevVars } from '../test/e2e/auth.js';
import {
  collectUntilTerminal,
  getMessageResult,
  isMessageCompleted,
  openConnectedStream,
  sendMessage,
  trpcCall,
  type DriverConfig,
} from '../test/e2e/client.js';
import {
  ProviderCleanupRequest,
  ProviderPrepareRequest,
  SCHEMA_VERSION,
} from '../test/e2e/fixture-contract.js';
import { cleanupFixture, prepareFixture, scopeForRun } from '../test/e2e/fixture-provider.js';
import {
  FAKE_MODEL,
  createCloudResources,
  scopedDirective,
} from '../test/e2e/fixture-resources.js';
import { discoverLocalStack } from '../test/e2e/fixture-stack.js';
import {
  defaultRuntimeStateRoot,
  expectedSandboxRuntimeVersions,
  parseRuntimeLocalBundleManifest,
  runtimeStateRootMetadataPath,
} from './runtime-local-bundle.js';

function argValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) throw new Error(`${name} requires a value`);
  return value;
}

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stateRootArg = argValue(process.argv.slice(2), '--state-root');
const stateRoot =
  stateRootArg === undefined
    ? path.resolve(defaultRuntimeStateRoot(packageRoot))
    : path.resolve(stateRootArg);
const metadataPath = runtimeStateRootMetadataPath(stateRoot);
let metadataText: string;
try {
  metadataText = await fs.readFile(metadataPath, 'utf8');
} catch {
  throw new Error(
    `Imported runtime bundle metadata is missing at ${metadataPath}; import a bundle into ${stateRoot} first`
  );
}
const manifest = parseRuntimeLocalBundleManifest(metadataText);
const expected = expectedSandboxRuntimeVersions(manifest, 'kilo');
const stack = await discoverLocalStack();
const cloud = createCloudResources({ stack });
const runId = `bundle-${Date.now().toString(36)}`;
const identity = await cloud.identity(runId);
const devVars = loadDevVars(stack.service);
const config: DriverConfig = {
  workerUrl: stack.worker,
  user: identity.user,
  nextAuthSecret: devVars.NEXTAUTH_SECRET,
  bearerToken: identity.token,
  skipBalanceCheck: true,
  internalApiSecret: devVars.INTERNAL_API_SECRET,
  expectControlPlane: true,
  gitUrl: '',
  model: FAKE_MODEL,
  fakeLlmUrl: stack.fake,
};
const runRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-bundle-check-'));
const scope = scopeForRun(runId);
const descriptorPath = path.join(runRoot, 'descriptor.json');
const prepareRequest = ProviderPrepareRequest.parse({
  schemaVersion: SCHEMA_VERSION,
  operation: 'prepare',
  runId,
  lane: 'cloud',
  scenarioId: 'prompt.stream',
  fakeLlmScope: scope,
  descriptorPath,
  projectDir: path.join(runRoot, 'project'),
  state: {
    data: path.join(runRoot, 'state', 'data'),
    config: path.join(runRoot, 'state', 'config'),
    state: path.join(runRoot, 'state', 'state'),
    cache: path.join(runRoot, 'state', 'cache'),
  },
});
const cleanupRequest = ProviderCleanupRequest.parse({
  schemaVersion: SCHEMA_VERSION,
  operation: 'cleanup',
  runId,
  descriptorPath,
  descriptorPresent: true,
});
let descriptor: Awaited<ReturnType<typeof prepareFixture>> | undefined;
let cleaned = false;
try {
  descriptor = await prepareFixture({ request: prepareRequest, cloud });
  const cloudAgentSessionId = descriptor.resources.cloudSessionId;
  if (cloudAgentSessionId === undefined)
    throw new Error('Prepared Cloud fixture did not create a cloud session');
  const token = `bundle-${Date.now().toString(36)}`;
  const sent = await sendMessage(config, {
    cloudAgentSessionId,
    prompt: scopedDirective(scope, `echo:${token}`),
  });
  const stream = await openConnectedStream(config, cloudAgentSessionId);
  let completed = false;
  try {
    const turn = await collectUntilTerminal(stream, sent.messageId, 240_000);
    completed = isMessageCompleted(turn.terminal, sent.messageId);
  } finally {
    stream.close();
  }
  const message = await getMessageResult(config, cloudAgentSessionId, sent.messageId);
  if (!completed || message.status !== 'completed')
    throw new Error(`Deterministic turn did not complete (status=${message.status})`);
  if (!message.assistant?.text?.includes(token))
    throw new Error('Deterministic echo turn did not return the requested token');

  const readStatus = () =>
    trpcCall(
      config,
      'getSandboxStatus',
      { cloudAgentSessionId },
      { method: 'GET', signal: AbortSignal.timeout(30_000) }
    ).then(raw => SandboxStatusSnapshotSchema.parse(raw));
  let observed = await readStatus();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (
      observed.runtime?.kiloCliVersion === expected.kiloCliVersion &&
      observed.runtime.wrapperVersion === expected.wrapperVersion
    )
      break;
    await delay(500);
    observed = await readStatus();
  }
  if (
    observed.runtime?.kiloCliVersion !== expected.kiloCliVersion ||
    observed.runtime?.wrapperVersion !== expected.wrapperVersion
  )
    throw new Error(
      `Observed sandbox runtime ${JSON.stringify(observed.runtime)} does not match bundle metadata ${JSON.stringify(expected)}`
    );

  const cleanup = await cleanupFixture({ request: cleanupRequest, descriptor, cloud });
  if (cleanup.status !== 'clean' || cleanup.leftovers.length > 0)
    throw new Error(`Owned fixture cleanup was not clean: ${JSON.stringify(cleanup)}`);
  const retry = await cleanupFixture({ request: cleanupRequest, descriptor, cloud });
  if (retry.status !== 'clean' || retry.leftovers.length > 0)
    throw new Error(`Repeated teardown was not clean: ${JSON.stringify(retry)}`);
  cleaned = true;
  console.log(
    JSON.stringify(
      {
        stateRoot,
        sandboxRevision: manifest.sandboxRevision,
        bundleReleases: manifest.releases.map(release => release.harness),
        expected,
        observed: observed.runtime,
        deterministicTurn: { messageId: sent.messageId, status: message.status },
        cleanup: {
          removed: cleanup.removed.length,
          repeatedRemoved: retry.removed.length,
          repeatedStatus: retry.status,
        },
      },
      null,
      2
    )
  );
} finally {
  if (descriptor !== undefined && !cleaned) {
    await cleanupFixture({ request: cleanupRequest, descriptor, cloud }).catch(error => {
      console.error(
        `Best-effort fixture cleanup failed: ${error instanceof Error ? error.message : String(error)}`
      );
    });
  }
  await cloud.close();
  await fs.rm(runRoot, { recursive: true, force: true });
}
