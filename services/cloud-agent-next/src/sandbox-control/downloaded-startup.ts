import { readCloudAgentNextSecret } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { RuntimeHarness } from '../shared/control-plane-runtime-contract.js';
import type { Env } from '../types.js';
import { ProviderCreationError, type ProviderStartupCommand } from './provider.js';
import { loadRuntimeRelease } from './runtime-release-loader.js';
import { mintRuntimeArtifactGrant } from './runtime-artifact-grant.js';
import { renderRuntimeBootstrap } from './runtime-bootstrap.js';
import {
  runtimeArtifactHashes,
  runtimeReleaseHarness,
  RUNTIME_ARTIFACT_HTTP_PREFIX,
  serializeRuntimeRelease,
} from './runtime-release.js';

export async function downloadedStartup(input: {
  env: Pick<Env, 'WORKER_URL' | 'NEXTAUTH_SECRET' | 'RUNTIME_RELEASE_BUCKET'>;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  descriptor: string;
  sandboxId: string;
  allocationId: string;
  deadlineAt: number;
  mainProcess?: 'environment-builder';
  /** The owning coordinator receives builder startup failures. */
  reportUrl?: string;
  /** The sandbox's stored harness. A release for another harness is a configuration error. */
  harness?: RuntimeHarness;
}): Promise<ProviderStartupCommand> {
  const release = await loadRuntimeRelease(input.descriptor, input.env.RUNTIME_RELEASE_BUCKET);
  if (runtimeReleaseHarness(release) !== (input.harness ?? 'kilo'))
    throw new ProviderCreationError('invalid_configuration');
  const secret = await readCloudAgentNextSecret(input.env, 'NEXTAUTH_SECRET', input.ctx).catch(
    () => null
  );
  if (!secret) throw new Error('Runtime signing unavailable');
  const hashes = runtimeArtifactHashes(release);
  const grant = mintRuntimeArtifactGrant(hashes, secret, input.deadlineAt);
  let command: ProviderStartupCommand;
  try {
    command = renderRuntimeBootstrap({
      descriptor: new TextDecoder().decode(serializeRuntimeRelease(release)),
      artifactBaseUrl: new URL(RUNTIME_ARTIFACT_HTTP_PREFIX, input.env.WORKER_URL).toString(),
      reportUrl:
        input.reportUrl ??
        new URL(
          `/sandbox-control/${encodeURIComponent(input.sandboxId)}/startup-failure`,
          input.env.WORKER_URL
        ).toString(),
      allocationId: input.allocationId,
      grant,
      deadlineAt: input.deadlineAt,
      mainProcess: input.mainProcess,
    });
  } catch {
    throw new ProviderCreationError('invalid_configuration');
  }
  if (command.argv.some(arg => new TextEncoder().encode(arg).byteLength >= 128 * 1024))
    throw new ProviderCreationError('invalid_configuration');
  return { ...command, user: 'root', runtimeArtifactHashes: hashes };
}
