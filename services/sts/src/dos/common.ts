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

/** One GitHub run attempt, for `maxPerRun` counting; a request without an attempt is attempt 1. */
export function runKey(runId: string, runAttempt?: string | null): string {
  return `${runId}:${runAttempt ?? '1'}`;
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
