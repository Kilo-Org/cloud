import { z } from 'zod';
import { egressModeSchema } from './cloud-agent-task-contracts';
import { MAX_GIT_BRANCH_LENGTH } from './git-branch';

/** Canonical public sandbox DTO contracts shared by the Cloud Agent worker and the `/v1` server. */
export const SANDBOX_REPOSITORY_PLATFORMS = ['github', 'gitlab', 'bitbucket'] as const;
export type SandboxRepositoryPlatform = (typeof SANDBOX_REPOSITORY_PLATFORMS)[number];

export function createSandboxRepositorySchema(maxBranchLength = MAX_GIT_BRANCH_LENGTH) {
  return z.strictObject({
    platform: z.enum(SANDBOX_REPOSITORY_PLATFORMS),
    fullName: z
      .string()
      .min(3)
      .max(500)
      .regex(
        /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/,
        'expected a repository path with at least owner/name'
      )
      .refine(
        value =>
          value
            .split('/')
            .filter(segment => segment !== '')
            .every(
              segment =>
                segment !== '.' &&
                segment !== '..' &&
                !segment.includes('/') &&
                !segment.includes('\0')
            ),
        'repository path segments must not be . or ..'
      ),
    branch: z.string().min(1).max(maxBranchLength).optional(),
  });
}

export const sandboxRepositorySchema = createSandboxRepositorySchema();

export const sandboxEgressModeSchema = egressModeSchema;
export type SandboxEgressMode = z.infer<typeof sandboxEgressModeSchema>;

export const sandboxPatchSchema = z.strictObject({
  label: z.string().min(1).max(200).nullable().optional(),
  egressMode: sandboxEgressModeSchema.optional(),
  egressAllowlist: z.array(z.string().min(1).max(512)).max(100).optional(),
});

export const SANDBOX_WORKSPACE_MODES = ['blank', 'repository', 'environment'] as const;
export type SandboxWorkspaceMode = (typeof SANDBOX_WORKSPACE_MODES)[number];

export const SANDBOX_PROCESS_RECORD_STATES = ['starting', 'running', 'exited', 'lost'] as const;
export type SandboxProcessRecordState = (typeof SANDBOX_PROCESS_RECORD_STATES)[number];

export const SANDBOX_PROCESS_TERMINAL_STATES = ['exited', 'lost'] as const;
export type SandboxProcessTerminalState = (typeof SANDBOX_PROCESS_TERMINAL_STATES)[number];

export const SANDBOX_PROCESS_SIGNALS = ['TERM', 'KILL', 'INT'] as const;
export type SandboxProcessSignal = (typeof SANDBOX_PROCESS_SIGNALS)[number];
