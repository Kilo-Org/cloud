import { z } from 'zod';
import type { Hono } from 'hono';
import type { HonoContext } from '../hono-context.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import { requestContext } from '../request-context.js';
import { parseSandboxLaunchBearer, verifySandboxLaunchCredential } from './credential.js';
import { boundedBodyReadFailureResponse, readBoundedBytes } from './sandbox-transfer-http.js';
import { reportSandboxControlSecretReadFailure } from './socket-admission.js';
import { getSandboxControlStub, isSandboxControlId } from './stub.js';

export const STARTUP_FAILURES = {
  artifact_unavailable: { exitCode: 70, reason: null },
  artifact_unauthorized: { exitCode: 71, reason: 'runtime_artifact_unauthorized' },
  base_incompatible: { exitCode: 72, reason: null },
  artifact_invalid: { exitCode: 73, reason: 'runtime_artifact_invalid' },
  install_interrupted: { exitCode: 74, reason: null },
  deadline_exceeded: { exitCode: 75, reason: null },
  cli_probe_failed: { exitCode: 76, reason: 'runtime_cli_probe_failed' },
  supervisor_missing: { exitCode: 77, reason: 'runtime_supervisor_missing' },
  environment_restore_failed: { exitCode: 78, reason: 'environment_restore_failed' },
  environment_restore_unavailable: { exitCode: 79, reason: 'environment_restore_unavailable' },
  workspace_restore_failed: { exitCode: 80, reason: null },
  workspace_restore_unavailable: { exitCode: 81, reason: null },
} as const;

export type StartupFailureCode = keyof typeof STARTUP_FAILURES;

/**
 * The only process labels a startup-failure report may name as the setup lock's
 * holder. `/proc/<pid>/comm` is customer-controlled text, so only an exact match
 * against the platform's own process names becomes a label; anything else
 * travels as `unknown`. `MainThread` is the thread name Node and Bun give their
 * main process on Linux.
 */
export const STARTUP_FAILURE_LOCK_HOLDERS = [
  'sh',
  'bun',
  'node',
  'sleep',
  'flock',
  'MainThread',
] as const;

/** Platform process names that may be named as the lock holder, and their label. */
export const STARTUP_FAILURE_LOCK_PROCESS_NAMES: Readonly<
  Record<string, (typeof STARTUP_FAILURE_LOCK_HOLDERS)[number]>
> = {
  sh: 'sh',
  dash: 'sh',
  bash: 'sh',
  node: 'node',
  bun: 'bun',
  flock: 'flock',
  sleep: 'sleep',
  MainThread: 'MainThread',
};

/** The bounded installer and shell steps a failure can name. */
export const STARTUP_FAILURE_STAGES = [
  'prepare',
  'compatible',
  'collect',
  'archive',
  'extract',
  'release',
  'link',
  'preflight',
  'lock',
  'install',
  'supervisor',
  'probe',
] as const;

/** The filesystem and process errors the installer can report. */
export const STARTUP_FAILURE_CAUSE_CODES = [
  'EACCES',
  'EBUSY',
  'EEXIST',
  'EIO',
  'EISDIR',
  'ELOOP',
  'EMFILE',
  'ENAMETOOLONG',
  'ENFILE',
  'ENOENT',
  'ENOMEM',
  'ENOSPC',
  'ENOTDIR',
  'EPERM',
  'EROFS',
  'EXDEV',
] as const;

const UNKNOWN = 'unknown';

/**
 * Bounded facts the bootstrap observed about the failure. `lock` is the setup
 * lock's state at the moment the bootstrap needed it; the holder is named only
 * by pid and one known platform label, never by raw process text, arguments or
 * environment. Values outside the fixed vocabularies become `unknown` so a
 * report is never rejected for the diagnostic it carries.
 */
export const startupFailureDiagnosticSchema = z
  .object({
    lock: z.enum(['acquired', 'held', 'free', 'probe_failed']).optional(),
    lockHolderPid: z.number().int().positive().max(4_194_304).optional(),
    lockHolderCommand: z
      .enum([...STARTUP_FAILURE_LOCK_HOLDERS, UNKNOWN])
      .catch(UNKNOWN)
      .optional(),
    stage: z
      .enum([...STARTUP_FAILURE_STAGES, UNKNOWN])
      .catch(UNKNOWN)
      .optional(),
    causeCode: z
      .enum([...STARTUP_FAILURE_CAUSE_CODES, UNKNOWN])
      .catch(UNKNOWN)
      .optional(),
  })
  .strict();

export type StartupFailureDiagnostic = z.infer<typeof startupFailureDiagnosticSchema>;

export const startupFailureReportSchema = z
  .object({
    allocationId: z.uuid(),
    code: z.enum(Object.keys(STARTUP_FAILURES) as [StartupFailureCode, ...StartupFailureCode[]]),
    ...startupFailureDiagnosticSchema.shape,
  })
  .strict();

/** Check the signed launch binding before looking up a Durable Object. */
export function registerStartupFailureRoute(app: Hono<HonoContext>): void {
  app.post('/sandbox-control/:sandboxId/startup-failure', async c => {
    const sandboxId = c.req.param('sandboxId');
    if (!isSandboxControlId(sandboxId)) return c.text('Invalid sandboxId', 400);
    const token = parseSandboxLaunchBearer(c.req.header('Authorization') ?? null);
    if (token === null) return c.text('Unauthorized', 401);
    let secret: string;
    try {
      secret = await readCloudAgentNextSecret(c.env, 'NEXTAUTH_SECRET', requestContext(c));
    } catch (error) {
      reportSandboxControlSecretReadFailure('startup_failure', error);
      return c.text('Authentication unavailable', 503);
    }
    if (!secret) return c.text('Authentication unavailable', 503);
    const launch = verifySandboxLaunchCredential(token, secret);
    if (launch === null || launch.sandboxId !== sandboxId) return c.text('Unauthorized', 401);
    // Streaming limit also applies when Content-Length is absent or incorrect.
    let bytes: Uint8Array | undefined;
    try {
      bytes = await readBoundedBytes(c.req.raw, 1024);
    } catch (error) {
      return boundedBodyReadFailureResponse(c, error, 'Invalid startup report');
    }
    if (bytes === undefined) return c.text('Body too large', 413);
    const reportSchema = (() => {
      try {
        return startupFailureReportSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)));
      } catch {
        return undefined;
      }
    })();
    if (!reportSchema || !reportSchema.success) return c.text('Invalid startup report', 400);
    if (reportSchema.data.allocationId !== launch.allocationId) {
      return c.text('Invalid startup report', 400);
    }
    const report: z.infer<typeof startupFailureReportSchema> = reportSchema.data;
    const accepted = await getSandboxControlStub(c.env, sandboxId).reportStartupFailure({
      ...report,
      credential: launch.credential,
    });
    return c.body(null, accepted ? 204 : 409);
  });
}
