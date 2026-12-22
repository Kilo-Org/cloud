import { z } from 'zod';

/**
 * The one sandbox identifier rule. Sandbox ids are 1..256 characters over
 * `[A-Za-z0-9._:-]`, excluding the path-like `.` and `..` segments.
 */
export function isSafeSandboxId(sandboxId: string): boolean {
  return (
    sandboxId.length > 0 &&
    sandboxId.length <= 256 &&
    !/[^A-Za-z0-9._:-]/.test(sandboxId) &&
    sandboxId !== '.' &&
    sandboxId !== '..'
  );
}

export const cloudAgentSandboxIdSchema = z
  .string()
  .refine(isSafeSandboxId, { message: 'Invalid sandbox id' });
