import { z } from 'zod';

/**
 * Runtime-neutral Sandbox v1 public contracts shared by the SDK, the Worker, the Durable Object
 * store and the wrapper. This module depends only on `zod` so the standalone SDK stays free of
 * workspace imports; services import it through relative paths, matching
 * `environment-build-status.ts`.
 */

export const SANDBOX_SIZES = ['small', 'medium', 'large'] as const;
export type SandboxSize = (typeof SANDBOX_SIZES)[number];

export const SANDBOX_STATUSES = [
  'starting',
  'running',
  'stopping',
  'stopped',
  'unreachable',
  'unknown',
  'failed',
  'deleted',
] as const;
export type SandboxStatus = (typeof SANDBOX_STATUSES)[number];

export const SANDBOX_PERSISTENCE_MODES = ['durable', 'ephemeral'] as const;
export type SandboxPersistenceMode = (typeof SANDBOX_PERSISTENCE_MODES)[number];

export const SANDBOX_DELETION_STATES = ['active', 'deleting', 'deleted'] as const;
export type SandboxDeletionState = (typeof SANDBOX_DELETION_STATES)[number];

export const SANDBOX_WORKSPACE_MODES = ['blank', 'repository', 'environment'] as const;
export type SandboxWorkspaceMode = (typeof SANDBOX_WORKSPACE_MODES)[number];

export const SANDBOX_LIVE_PROCESS_STATES = ['starting', 'running'] as const;
export type SandboxLiveProcessState = (typeof SANDBOX_LIVE_PROCESS_STATES)[number];

export const SANDBOX_PROCESS_RECORD_STATES = [
  ...SANDBOX_LIVE_PROCESS_STATES,
  'exited',
  'lost',
] as const;
export type SandboxProcessRecordState = (typeof SANDBOX_PROCESS_RECORD_STATES)[number];

export const SANDBOX_PROCESS_SIGNALS = ['TERM', 'KILL', 'INT'] as const;
export type SandboxProcessSignal = (typeof SANDBOX_PROCESS_SIGNALS)[number];

export const SANDBOX_REPOSITORY_PLATFORMS = ['github', 'gitlab'] as const;
export type SandboxRepositoryPlatform = (typeof SANDBOX_REPOSITORY_PLATFORMS)[number];

/** A single repository path component is forbidden when it can escape or truncate a path. */
function isForbiddenRepositoryPathComponent(component: string): boolean {
  return (
    component.length === 0 ||
    component === '.' ||
    component === '..' ||
    component.includes('/') ||
    component.includes('\0')
  );
}

export const sandboxRepositorySchema = z
  .strictObject({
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
        value => value.split('/').every(segment => !isForbiddenRepositoryPathComponent(segment)),
        'repository path segments must not be . or ..'
      ),
    branch: z.string().min(1).max(256).optional(),
  })
  .describe('One repository to clone into the workspace');

export const sandboxUpdateSchema = z
  .strictObject({ label: z.string().min(1).max(200).nullable() })
  .describe('Update the sandbox label');
