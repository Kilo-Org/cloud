import { WorkloadNameSchema } from '@kilocode/sts-contracts';
import { z } from 'zod';
import { GithubRunSchema } from '../identity/verify';

/** The error's class name, for logs; a thrown non-Error is `unknown`. */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** A `Retry-After` hint in whole seconds, between 1 and an hour. */
export function retryAfterSeconds(ms: number): number {
  return Math.min(3600, Math.max(1, Math.ceil(ms / 1000)));
}

/**
 * One GitHub run attempt, for `maxPerRun` counting; a request without an attempt is attempt 1. A
 * row that names no run (a Vercel mint) keys as the empty string, which no run id equals.
 */
export function runKey(runId: string | null, runAttempt?: string | null): string {
  return runId === null ? '' : `${runId}:${runAttempt ?? '1'}`;
}

/**
 * The verified GitHub job a policy admits over HTTP: the caller stored with a mint or lease row
 * and echoed in its audit events.
 */
export const GithubHttpCallerSchema = z.strictObject({
  workload: WorkloadNameSchema,
  identity: z.literal('github'),
  channel: z.literal('http'),
  run: GithubRunSchema,
});

export type GithubHttpCaller = z.infer<typeof GithubHttpCallerSchema>;

export async function ensureSchemaVersion(
  storage: DurableObjectStorage,
  version: number | string,
  runMigrate: () => Promise<void> | void
): Promise<void> {
  const stored: unknown = await storage.kv.get<unknown>('schema-version');
  if (
    typeof version === 'number' &&
    typeof stored === 'number' &&
    Number.isInteger(stored) &&
    stored >= version
  ) {
    return;
  }
  if (typeof version === 'string' && stored === version) return;
  await runMigrate();
  storage.kv.put('schema-version', version);
}

/**
 * The verified caller a GitHub App installation-token mint may belong to: a GitHub job, with the
 * run its limits count, or a Vercel deployment, which names no run and holds read-only grants
 * counted against its hourly limit alone.
 */
export const GithubAppTokenCallerSchema = z
  .strictObject({
    workload: WorkloadNameSchema,
    identity: z.enum(['github', 'vercel']),
    channel: z.literal('http'),
    run: GithubRunSchema.nullable(),
  })
  .refine(caller => (caller.identity === 'github') === (caller.run !== null), {
    message: 'only a github caller names a run',
  });

export type GithubAppTokenCaller = z.infer<typeof GithubAppTokenCallerSchema>;
