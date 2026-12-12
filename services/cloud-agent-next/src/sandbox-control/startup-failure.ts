import { z } from 'zod';
import type { Hono } from 'hono';
import type { HonoContext } from '../hono-context.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import { requestContext } from '../request-context.js';
import { parseSandboxLaunchBearer, verifySandboxLaunchCredential } from './credential.js';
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
 * Bounded facts the bootstrap observed about the failure. `lock` is the setup
 * lock's state at the moment the bootstrap needed it; the holder is named only
 * by pid and process name, never by arguments or environment.
 */
export const startupFailureDiagnosticSchema = z
  .object({
    lock: z.enum(['acquired', 'held', 'free', 'probe_failed']).optional(),
    lockHolderPid: z.number().int().positive().max(4_194_304).optional(),
    lockHolderCommand: z
      .string()
      .max(32)
      .regex(/^[A-Za-z0-9._-]+$/)
      .optional(),
    stage: z
      .string()
      .max(24)
      .regex(/^[a-z][a-z0-9_]*$/)
      .optional(),
    causeCode: z
      .string()
      .max(32)
      .regex(/^[A-Z][A-Z0-9_]*$/)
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
    const secret = await readCloudAgentNextSecret(
      c.env,
      'NEXTAUTH_SECRET',
      requestContext(c)
    ).catch(() => null);
    if (!secret) return c.text('Authentication unavailable', 503);
    const launch = verifySandboxLaunchCredential(token, secret);
    if (launch === null || launch.sandboxId !== sandboxId) return c.text('Unauthorized', 401);
    // Streaming limit also applies when Content-Length is absent or incorrect.
    const stream: ReadableStream<Uint8Array> | null = c.req.raw.body;
    const reader = stream?.getReader();
    if (!reader) return c.text('Invalid startup report', 400);
    let text = '';
    const decoder = new TextDecoder();
    let bytes = 0;
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > 1024) return c.text('Body too large', 413);
        text += decoder.decode(part.value, { stream: true });
      }
      const report = startupFailureReportSchema.safeParse(JSON.parse(text + decoder.decode()));
      if (!report.success || report.data.allocationId !== launch.allocationId)
        return c.text('Invalid startup report', 400);
      const accepted = await getSandboxControlStub(c.env, sandboxId).reportStartupFailure({
        ...report.data,
        credential: launch.credential,
      });
      return c.body(null, accepted ? 204 : 409);
    } catch {
      return c.text('Invalid startup report', 400);
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  });
}
