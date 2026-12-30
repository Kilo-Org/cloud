import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { z } from 'zod';
import type { ArtifactObjectStore } from '../src/sandbox-control/runtime-artifact-keys.js';
import {
  runtimeStartupConfigSchema,
  type RuntimeStartupConfig,
} from '../src/shared/runtime-startup-config.js';
import { verifyRuntimeSourceCheckout } from './runtime-source.js';
import { remoteArtifactStore } from './runtime-publish-store.js';
import { loadRuntimeHandoff, runtimeHandoffKey } from './runtime-handoff.js';
import { probePublication } from './runtime-publication-runs.js';
import {
  runtimeBaseInputId,
  verifyRuntimeBase,
  withRuntimeRegistry,
  type RuntimeBase,
} from './runtime-base.js';
import {
  selectRuntimeTarget,
  renderRuntimeTarget,
  validateRuntimeTarget,
  runtimeBucketBindings,
} from './runtime-target.js';

/** Validate references and render JSON. */
export async function prepareRuntimeDeployment(input: {
  config: unknown;
  environment: string;
  startup: RuntimeStartupConfig;
  sourceSha: string;
  runtimeSourceSha?: string;
  bucket: string;
  accountId: string;
  baseInputId: string;
  store: ArtifactObjectStore;
  verifyBase: (base: RuntimeBase) => void | Promise<void>;
}) {
  const startup = runtimeStartupConfigSchema.parse(input.startup);
  const { target } = validateRuntimeTarget(input.config, input.environment);
  runtimeBucketBindings(target.r2_buckets, input.bucket);
  const { handoff } = await loadRuntimeHandoff(
    input.store,
    input.runtimeSourceSha ?? input.sourceSha,
    input.baseInputId
  );
  if (!handoff.base.image.startsWith('registry.cloudflare.com/' + input.accountId + '/'))
    throw new Error('Runtime handoff belongs to another account');
  const config = renderRuntimeTarget({
    config: input.config,
    environment: input.environment,
    startup,
    release: {
      descriptorSha256: handoff.descriptorSha256,
      ...(handoff.kilo2DescriptorSha256 === undefined
        ? {}
        : { kilo2DescriptorSha256: handoff.kilo2DescriptorSha256 }),
      baseImage: handoff.base.image,
      bucket: input.bucket,
    },
  });
  await input.verifyBase(handoff.base);
  return config;
}

export const RUNTIME_HANDOFF_WAIT_MS = 70 * 60_000;
const R2_CHECK_RESERVE_MS = 5 * 60_000;
const TEMPORARY_CREDENTIAL_POLL_MS = 40 * 60_000;
const HANDOFF_POLL_MS = 5_000;
const PUBLICATION_PROBE_MS = 30_000;

type PublicationProbe = (waitedMs: number, signal: AbortSignal) => Promise<string | null>;

async function beforeDeadline(deadline: number, run: (signal: AbortSignal) => Promise<void>) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return false;
  const abort = new AbortController();
  const { promise, resolve } = Promise.withResolvers<false>();
  const timer = setTimeout(() => {
    resolve(false);
    abort.abort();
  }, remaining);
  try {
    return await Promise.race([promise, run(abort.signal).then(() => true)]);
  } finally {
    clearTimeout(timer);
  }
}

async function delayUntil(deadline: number, interval: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, Math.min(interval, remaining));
  await promise;
}

export async function waitForRuntimePublication(
  sourceSha: string,
  deadline: number,
  probe: PublicationProbe
): Promise<void> {
  const started = Date.now();
  const cutoff = deadline - R2_CHECK_RESERVE_MS;
  const completed = await beforeDeadline(cutoff, async signal => {
    while (Date.now() < cutoff) {
      try {
        // Even a terminal run may have published the handoff before it stopped.
        if ((await probe(Date.now() - started, signal)) !== null) return;
      } catch (error) {
        if (!signal.aborted) {
          console.warn('Runtime publication status is unavailable; checking R2 instead', error);
        }
        return;
      }
      await delayUntil(cutoff, PUBLICATION_PROBE_MS);
    }
  });
  if (!completed) console.info(`Checking R2 for ${sourceSha} after the publisher wait cutoff`);
}

/**
 * Wait for the exact-SHA handoff. When the publication can no longer produce it, fail with the
 * probe's reason instead of holding the deployment for the full wait.
 */
export async function waitForRuntimeHandoff(
  store: ArtifactObjectStore,
  sourceSha: string,
  probe?: PublicationProbe,
  deadline = Date.now() + RUNTIME_HANDOFF_WAIT_MS
): Promise<void> {
  const key = runtimeHandoffKey(sourceSha);
  const started = Date.now();
  const error = `Exact-SHA runtime publication for ${sourceSha} did not complete before the handoff deadline`;
  const completed = await beforeDeadline(deadline, async signal => {
    let probedAt = Number.NEGATIVE_INFINITY;
    while (Date.now() < deadline) {
      if ((await store.getBytes(key)) !== null) return;
      if (probe && Date.now() < deadline && Date.now() - probedAt >= PUBLICATION_PROBE_MS) {
        probedAt = Date.now();
        const failure = await probe(probedAt - started, signal);
        if (failure && Date.now() < deadline) {
          // The publication may have written the handoff just before its run completed.
          if ((await store.getBytes(key)) !== null) return;
          throw new Error(failure);
        }
      }
      await delayUntil(deadline, HANDOFF_POLL_MS);
    }
    throw new Error(error);
  });
  if (!completed) throw new Error(error);
}

async function writeDeploymentConfig(packageRoot: string, environment: string, config: unknown) {
  await fs.writeFile(
    path.join(packageRoot, 'wrangler.runtime-generated.json'),
    JSON.stringify(config)
  );
  if (process.env.GITHUB_OUTPUT)
    await fs.appendFile(
      process.env.GITHUB_OUTPUT,
      'command=deploy --config wrangler.runtime-generated.json' +
        (environment === 'production'
          ? ''
          : ' --env ' +
            z
              .string()
              .regex(/^[a-z0-9-]+$/)
              .parse(environment)) +
        '\n'
    );
}
/**
 * Resolve the runtime-source SHA for a deploy. Workflows pass RUNTIME_SOURCE_SHA explicitly; a
 * manual CLI invocation resolves it from git history and falls back to sourceSha only when git
 * history is unavailable (for example a shallow checkout).
 */
export function resolveRuntimeSourceShaForDeploy(sourceSha: string, packageRoot: string): string {
  const configured = process.env.RUNTIME_SOURCE_SHA;
  if (configured)
    return z
      .string()
      .regex(/^[a-f0-9]{40}$/)
      .parse(configured);
  const resolver = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'resolve-runtime-source-sha.mjs'
  );
  const result = spawnSync(process.execPath, [resolver, '--repo', packageRoot, sourceSha], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status === 0) {
    const resolved = result.stdout.trim();
    if (/^[a-f0-9]{40}$/.test(resolved)) return resolved;
    throw new Error('Runtime source resolver returned an invalid SHA');
  }
  const stderr = result.stderr ?? '';
  if (
    result.error ||
    /complete git history|Could not read git history|Could not read runtime input history|Could not read git repository root|Runtime source commit is unavailable|No runtime input commit exists|not a git repository/i.test(
      stderr
    )
  )
    return sourceSha;
  throw new Error(stderr.trim() || 'Runtime source resolution failed');
}

export async function main(
  argv = process.argv.slice(2),
  packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
) {
  const [environment, sourceSha] = argv;
  z.string()
    .regex(/^[a-f0-9]{40}$/)
    .parse(sourceSha);
  verifyRuntimeSourceCheckout(sourceSha, packageRoot);
  const runtimeSourceSha = resolveRuntimeSourceShaForDeploy(sourceSha, packageRoot);
  const errors: ParseError[] = [];
  const raw: unknown = parseJsonc(
    await fs.readFile(path.join(packageRoot, 'wrangler.jsonc'), 'utf8'),
    errors,
    { allowTrailingComma: true }
  );
  if (errors.length > 0) throw new Error('Invalid wrangler.jsonc syntax');
  const startup = selectRuntimeTarget(
    JSON.parse(await fs.readFile(path.join(packageRoot, 'runtime-targets.json'), 'utf8')),
    environment
  );
  const { target } = validateRuntimeTarget(raw, environment);
  const accountId = z.string().parse(process.env.RUNTIME_R2_ACCOUNT_ID);
  const bucket = z.string().parse(process.env.RUNTIME_R2_BUCKET);
  runtimeBucketBindings(target.r2_buckets, bucket);
  const baseInputId = await runtimeBaseInputId(packageRoot);
  const sessionToken = process.env.RUNTIME_R2_SESSION_TOKEN || undefined;
  const overallDeadline = z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .parse(process.env.RUNTIME_HANDOFF_DEADLINE_MS);
  const deadline = Math.min(
    overallDeadline ?? Infinity,
    Date.now() + (sessionToken ? TEMPORARY_CREDENTIAL_POLL_MS : RUNTIME_HANDOFF_WAIT_MS)
  );
  const store = remoteArtifactStore({
    accountId,
    bucket,
    accessKeyId: z.string().parse(process.env.RUNTIME_R2_ACCESS_KEY_ID),
    secretAccessKey: z.string().parse(process.env.RUNTIME_R2_SECRET_ACCESS_KEY),
    sessionToken,
  });
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  // The handoff is keyed by the runtime source SHA, while publication/CI status is probed for
  // the deployed source SHA: an intermediate runtime-input commit in a merge-queue batch can have
  // no CI run of its own, and the deployed SHA always has a green main CI run.
  await waitForRuntimeHandoff(
    store,
    runtimeSourceSha,
    token && repository
      ? async (waitedMs, signal) => {
          try {
            return await probePublication(
              sourceSha,
              runtimeSourceSha,
              repository,
              token,
              waitedMs,
              undefined,
              signal
            );
          } catch (error) {
            if (!signal.aborted) {
              console.warn('Runtime publication status is unavailable; still waiting', error);
            }
            return null;
          }
        }
      : undefined,
    deadline
  );
  await withRuntimeRegistry(packageRoot, async () => {
    const config = await prepareRuntimeDeployment({
      config: raw,
      environment,
      startup,
      sourceSha,
      runtimeSourceSha,
      bucket,
      accountId,
      baseInputId,
      store,
      verifyBase: base => verifyRuntimeBase(base, packageRoot),
    });
    await writeDeploymentConfig(packageRoot, environment, config);
  });
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2), process.argv[4]);
