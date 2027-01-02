import * as z from 'zod';
import { WORKSPACE_SESSION_ID_PREFIX } from './kilo-session-id';
import { SESSION_ID_RE } from './protocol';
import { PROVIDER_DESCRIPTORS, parseAgentSandboxProvider } from './sandbox-provider';

/**
 * The AWS instance types the sandbox status may carry. This module goes into the
 * wrapper bundle, which cannot resolve worker-utils values, so the list lives
 * here; sandbox-status.test.ts checks it equals the worker-utils list.
 */
export const SANDBOX_RUNTIME_AWS_INSTANCE_TYPES = [
  'm7i.large',
  'c7i.large',
  'c7i.xlarge',
  'm7i.xlarge',
] as const;

export const SandboxRuntimeAwsInstanceTypeSchema = z.enum(SANDBOX_RUNTIME_AWS_INSTANCE_TYPES);

export const SandboxStatusSessionIdSchema = z
  .string()
  .regex(SESSION_ID_RE, 'Invalid session ID format')
  .startsWith(WORKSPACE_SESSION_ID_PREFIX, 'Sandbox status requires a control-plane session');

export const SandboxLifecycleStatusSchema = z.enum([
  'active',
  'sleeping',
  'starting',
  'stopping',
  'error',
  'unreachable',
  'unknown',
]);

export type SandboxLifecycleStatus = z.infer<typeof SandboxLifecycleStatusSchema>;

/** Legacy flat allocation label; retained until the public projection is canonical. */
export type PhysicalState = 'stopped' | 'creating' | 'running' | 'stopping' | 'failed' | 'unknown';

export type ConnectionState = 'disconnected' | 'connected' | 'ready';

const SANDBOX_PROVIDER_LABELS = [
  PROVIDER_DESCRIPTORS.cloudflare.label,
  PROVIDER_DESCRIPTORS['cloudflare-containers'].label,
  PROVIDER_DESCRIPTORS.vercel.label,
  PROVIDER_DESCRIPTORS['aws-ec2'].label,
  'Unknown',
] as const;

export const SandboxProviderLabelSchema = z.enum(SANDBOX_PROVIDER_LABELS);

export type SandboxProviderLabel = z.infer<typeof SandboxProviderLabelSchema>;

export function getSandboxProviderLabel(provider: unknown): SandboxProviderLabel {
  const known = typeof provider === 'string' ? parseAgentSandboxProvider(provider) : undefined;
  return known === undefined ? 'Unknown' : PROVIDER_DESCRIPTORS[known].label;
}

/**
 * Whether a snapshot describes an allocated sandbox. No provider descriptor uses the
 * `Unknown` label, so the projection reports it exactly when there is no allocation.
 */
export function sandboxStatusHasAllocation(
  snapshot: Pick<SandboxStatusSnapshot, 'provider'>
): boolean {
  return snapshot.provider !== 'Unknown';
}

export const SandboxStatusDetailCodeSchema = z.enum([
  'sandbox_ready',
  'sandbox_stopped',
  'sandbox_starting',
  'sandbox_stopping',
  'sandbox_failed',
  'connection_unavailable',
  'status_unavailable',
  'insufficient_evidence',
  'check_needed',
]);

export type SandboxStatusDetailCode = z.infer<typeof SandboxStatusDetailCodeSchema>;

const STATUS_FOR_DETAIL_CODE = {
  sandbox_ready: 'active',
  sandbox_stopped: 'sleeping',
  sandbox_starting: 'starting',
  sandbox_stopping: 'stopping',
  sandbox_failed: 'error',
  connection_unavailable: 'unreachable',
  status_unavailable: 'unknown',
  insufficient_evidence: 'unknown',
  check_needed: 'unreachable',
} as const satisfies Record<SandboxStatusDetailCode, SandboxLifecycleStatus>;

export const SANDBOX_STATUS_DETAIL_MESSAGES = {
  sandbox_ready: 'The sandbox is active.',
  sandbox_stopped: 'The sandbox is sleeping. Send a message to resume.',
  sandbox_starting: 'The sandbox is starting.',
  sandbox_stopping: 'The sandbox is stopping.',
  sandbox_failed: 'The sandbox encountered an error. Send a message to try again.',
  connection_unavailable:
    'The sandbox connection is unavailable. Its current state cannot be confirmed.',
  status_unavailable:
    'Sandbox status is temporarily unavailable. This does not mean the sandbox failed.',
  insufficient_evidence: "There is not enough information to confirm the sandbox's current state.",
  check_needed:
    'The sandbox has not confirmed its health recently. Its current state is being checked.',
} as const satisfies Record<SandboxStatusDetailCode, string>;

const timestampSchema = z.number().finite().int().nonnegative().max(8_640_000_000_000_000);

export const SandboxRuntimeVersionSchema = z
  .string()
  .max(64)
  .regex(
    /^\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:(?:alpha|beta|rc|canary|dev)(?:[.-]\d{1,14})?|v2-\d{1,14}))?(?![\s\S])/
  );

export function safeSandboxRuntimeVersion(value: unknown): string | null {
  const parsed = SandboxRuntimeVersionSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export const SandboxRuntimeMetadataSchema = z.object({
  sandboxType: z
    .enum([
      'shared',
      'isolated-small',
      'isolated-standard',
      'code-review',
      'devcontainer',
      'containers-standard-3',
      'containers-standard-4',
      'unknown',
    ])
    .nullable(),
  /** The fixed instance type, for a provider that runs one. */
  instanceType: SandboxRuntimeAwsInstanceTypeSchema.optional(),
  kiloCliVersion: SandboxRuntimeVersionSchema.nullable(),
  wrapperVersion: SandboxRuntimeVersionSchema.nullable(),
  startedAt: timestampSchema.nullable(),
  stoppedAt: timestampSchema.nullable(),
});

export type SandboxRuntimeMetadata = z.infer<typeof SandboxRuntimeMetadataSchema>;

export const SandboxWorkspaceSnapshotSchema = z.object({ capturedAt: timestampSchema });

export const SandboxStatusSnapshotSchema = z
  .object({
    status: SandboxLifecycleStatusSchema,
    provider: SandboxProviderLabelSchema,
    observedAt: timestampSchema.describe(
      'Snapshot creation time in Unix epoch milliseconds, not a fresh sandbox probe'
    ),
    detailCode: SandboxStatusDetailCodeSchema,
    runtime: SandboxRuntimeMetadataSchema.optional(),
    workspaceSnapshot: SandboxWorkspaceSnapshotSchema.optional(),
    inactivityTimeoutMs: z
      .number()
      .finite()
      .int()
      .positive()
      .nullable()
      .describe('Applicable inactivity timeout in milliseconds, or null when unknown'),
    estimatedSleepAt: timestampSchema
      .nullable()
      .describe(
        'Approximate sleep time supported by authoritative sandbox-wide idle evidence, in Unix epoch milliseconds'
      ),
  })
  .refine(snapshot => STATUS_FOR_DETAIL_CODE[snapshot.detailCode] === snapshot.status, {
    message: 'Sandbox status and detail code must agree',
    path: ['detailCode'],
  })
  .refine(
    snapshot =>
      snapshot.estimatedSleepAt === null ||
      (snapshot.status === 'active' &&
        snapshot.inactivityTimeoutMs !== null &&
        snapshot.estimatedSleepAt > snapshot.observedAt),
    {
      message: 'Sleep estimates require an active sandbox, a known timeout, and a future timestamp',
      path: ['estimatedSleepAt'],
    }
  );

export type SandboxStatusSnapshot = z.infer<typeof SandboxStatusSnapshotSchema>;
