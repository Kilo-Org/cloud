import { readCloudAgentNextSecret } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  FRESH_ALLOCATION_VERSION,
  type RuntimeHarness,
} from '../shared/control-plane-runtime-contract.js';
import type { Env } from '../types.js';
import { sandboxControlStartupFailurePath } from './control-url.js';
import { ProviderCreationError, type ProviderStartupCommand } from './provider.js';
import {
  loadRuntimeRelease,
  RuntimeReleaseStorageError,
  type RuntimeReleaseLoadOptions,
} from './runtime-release-loader.js';
import { mintRuntimeArtifactGrant } from './runtime-artifact-grant.js';
import { renderRuntimeBootstrap } from './runtime-bootstrap.js';
import {
  runtimeArtifactHashes,
  runtimeReleaseHarness,
  RUNTIME_ARTIFACT_HTTP_PREFIX,
  SHA256_PATTERN,
  serializeRuntimeRelease,
} from './runtime-release.js';

export const RUNTIME_RELEASE_FAULT_ENV = 'RUNTIME_RELEASE_FAULT_UNTIL';

/** Development-only storage fault window; see `RUNTIME_RELEASE_FAULT_ENV`. */
type RuntimeReleaseFaultEnv = { ENVIRONMENT?: string; [RUNTIME_RELEASE_FAULT_ENV]?: string };

export async function loadFreshAllocationRelease(
  descriptor: string,
  bucket: Env['RUNTIME_RELEASE_BUCKET'],
  harness: RuntimeHarness,
  options?: RuntimeReleaseLoadOptions
) {
  if (!SHA256_PATTERN.test(descriptor)) throw new ProviderCreationError('invalid_configuration');
  const release = await loadRuntimeRelease(descriptor, bucket, options);
  if (
    release.freshAllocation !== FRESH_ALLOCATION_VERSION ||
    runtimeReleaseHarness(release) !== harness
  ) {
    throw new ProviderCreationError('invalid_configuration');
  }
  return release;
}

/**
 * Development-only fault window, so a local run can reproduce a storage outage:
 * every release read fails until this epoch instant. It is inert outside the
 * development environment, like the control-plane timer override, so a stray
 * variable in a deployment cannot inject startup failures.
 */
function storageFaultUntil(source: RuntimeReleaseFaultEnv): number | null {
  if (source.ENVIRONMENT !== 'development') return null;
  const raw = Number(source[RUNTIME_RELEASE_FAULT_ENV]);
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

export async function downloadedStartup(input: {
  env: Pick<Env, 'WORKER_URL' | 'NEXTAUTH_SECRET' | 'RUNTIME_RELEASE_BUCKET'> &
    RuntimeReleaseFaultEnv;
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
  requireFreshAllocation?: true;
  /** An attempt-scoped signing secret read shared with the wrapper launch environment. */
  readSigningSecret?: () => Promise<string | null>;
  /** Aborts the caller's storage preflight without mutating another caller's shared load. */
  signal?: AbortSignal;
}): Promise<ProviderStartupCommand> {
  const faultUntil = storageFaultUntil(input.env);
  if (faultUntil !== null && Date.now() < faultUntil) {
    throw new RuntimeReleaseStorageError(
      'runtime_release_read',
      new Error('Simulated runtime release storage outage (10001)')
    );
  }
  const harness = input.harness ?? 'kilo';
  const loadOptions: RuntimeReleaseLoadOptions | undefined =
    input.signal === undefined ? undefined : { signal: input.signal };
  const release = input.requireFreshAllocation
    ? await loadFreshAllocationRelease(
        input.descriptor,
        input.env.RUNTIME_RELEASE_BUCKET,
        harness,
        loadOptions
      )
    : await loadRuntimeRelease(input.descriptor, input.env.RUNTIME_RELEASE_BUCKET, loadOptions);
  if (runtimeReleaseHarness(release) !== harness)
    throw new ProviderCreationError('invalid_configuration');
  const secret = await Promise.resolve()
    .then(() =>
      input.readSigningSecret
        ? input.readSigningSecret()
        : readCloudAgentNextSecret(input.env, 'NEXTAUTH_SECRET', input.ctx)
    )
    .catch(() => null);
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
        new URL(sandboxControlStartupFailurePath(input.sandboxId), input.env.WORKER_URL).toString(),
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
