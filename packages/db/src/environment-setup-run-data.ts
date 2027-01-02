import { egressModeSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

export const ENVIRONMENT_SETUP_RUN_STATUSES = [
  'starting',
  'running',
  'needs_input',
  'verifying',
  'publish_conflict',
  'failed',
  'published',
  'reverted',
  'cancelled',
] as const;

export type EnvironmentSetupRunStatus = (typeof ENVIRONMENT_SETUP_RUN_STATUSES)[number];

export interface EnvironmentSetupRunStatusMetadata {
  lifecycle: 'open' | 'terminal';
  abandonable: boolean;
  agentWritable: boolean;
  agentActive: boolean;
  resumable: boolean;
  staleDraftEligible: boolean;
  /** Explicit ordering for the stale-draft partial-index predicate, kept stable for SQL parity. */
  staleDraftOrder: number | null;
  /** Minimum publish gate requirement for this status, or null when it cannot be published. */
  publishRequirement: 'owner' | 'force' | null;
}

function setupRunStatusMetadata(
  lifecycle: 'open' | 'terminal',
  abandonable: boolean,
  agentWritable: boolean,
  agentActive: boolean,
  resumable: boolean,
  staleDraftEligible: boolean,
  staleDraftOrder: number | null,
  publishRequirement: 'owner' | 'force' | null
): EnvironmentSetupRunStatusMetadata {
  return {
    lifecycle,
    abandonable,
    agentWritable,
    agentActive,
    resumable,
    staleDraftEligible,
    staleDraftOrder,
    publishRequirement,
  };
}

/**
 * The single source of truth for how each setup-run status is classified. The
 * exhaustive `satisfies` check makes adding or removing a status in
 * `ENVIRONMENT_SETUP_RUN_STATUSES` a compile error until it is classified here.
 * Columns: lifecycle, abandonable, agentWritable, agentActive, resumable,
 * staleDraftEligible, staleDraftOrder, publishRequirement.
 */
export const ENVIRONMENT_SETUP_RUN_STATUS_METADATA = {
  starting: setupRunStatusMetadata('open', true, false, true, false, false, null, null),
  running: setupRunStatusMetadata('open', true, true, true, true, false, null, 'owner'),
  needs_input: setupRunStatusMetadata('open', true, true, true, false, false, null, null),
  verifying: setupRunStatusMetadata('open', true, true, true, false, false, null, 'owner'),
  publish_conflict: setupRunStatusMetadata('open', true, false, false, false, false, null, 'force'),
  failed: setupRunStatusMetadata('open', false, false, false, true, true, 2, 'force'),
  published: setupRunStatusMetadata('terminal', false, false, false, false, false, null, null),
  reverted: setupRunStatusMetadata('terminal', false, false, false, false, true, 3, null),
  cancelled: setupRunStatusMetadata('terminal', false, false, false, false, true, 1, null),
} as const satisfies Record<EnvironmentSetupRunStatus, EnvironmentSetupRunStatusMetadata>;

function statusesWhere(
  predicate: (metadata: EnvironmentSetupRunStatusMetadata) => boolean
): EnvironmentSetupRunStatus[] {
  return ENVIRONMENT_SETUP_RUN_STATUSES.filter(status =>
    predicate(ENVIRONMENT_SETUP_RUN_STATUS_METADATA[status])
  );
}

export const OPEN_SETUP_RUN_STATUSES: readonly EnvironmentSetupRunStatus[] = statusesWhere(
  metadata => metadata.lifecycle === 'open'
);

export const TERMINAL_SETUP_RUN_STATUSES: readonly EnvironmentSetupRunStatus[] = statusesWhere(
  metadata => metadata.lifecycle === 'terminal'
);

export const ABANDONABLE_SETUP_RUN_STATUSES: readonly EnvironmentSetupRunStatus[] = statusesWhere(
  metadata => metadata.abandonable
);

export const AGENT_WRITABLE_SETUP_RUN_STATUSES: readonly EnvironmentSetupRunStatus[] =
  statusesWhere(metadata => metadata.agentWritable);

export const AGENT_ACTIVE_SETUP_RUN_STATUSES: readonly EnvironmentSetupRunStatus[] = statusesWhere(
  metadata => metadata.agentActive
);

export const RESUMABLE_SETUP_RUN_STATUSES: readonly EnvironmentSetupRunStatus[] = statusesWhere(
  metadata => metadata.resumable
);

export const STALE_DRAFT_SETUP_RUN_STATUSES: readonly EnvironmentSetupRunStatus[] = statusesWhere(
  metadata => metadata.staleDraftEligible
).sort((left, right) => {
  const leftOrder =
    ENVIRONMENT_SETUP_RUN_STATUS_METADATA[left].staleDraftOrder ?? Number.MAX_SAFE_INTEGER;
  const rightOrder =
    ENVIRONMENT_SETUP_RUN_STATUS_METADATA[right].staleDraftOrder ?? Number.MAX_SAFE_INTEGER;
  return leftOrder - rightOrder;
});

export function isOpenSetupRunStatus(status: EnvironmentSetupRunStatus): boolean {
  return ENVIRONMENT_SETUP_RUN_STATUS_METADATA[status]?.lifecycle === 'open';
}

export function isTerminalSetupRunStatus(status: EnvironmentSetupRunStatus): boolean {
  return ENVIRONMENT_SETUP_RUN_STATUS_METADATA[status]?.lifecycle === 'terminal';
}

export function isAgentWritableSetupRunStatus(status: EnvironmentSetupRunStatus): boolean {
  return ENVIRONMENT_SETUP_RUN_STATUS_METADATA[status]?.agentWritable === true;
}

export function isAgentActiveSetupRunStatus(status: EnvironmentSetupRunStatus): boolean {
  return ENVIRONMENT_SETUP_RUN_STATUS_METADATA[status]?.agentActive === true;
}

export function isResumableSetupRunStatus(status: EnvironmentSetupRunStatus): boolean {
  return ENVIRONMENT_SETUP_RUN_STATUS_METADATA[status]?.resumable === true;
}

export function isStaleDraftSetupRunStatus(status: EnvironmentSetupRunStatus): boolean {
  return ENVIRONMENT_SETUP_RUN_STATUS_METADATA[status]?.staleDraftEligible === true;
}

const targetSettingsSchema = z.object({
  sandboxAllocation: z.string().nullable(),
  egressMode: egressModeSchema.nullable(),
  egressAllowlist: z.array(z.string()).nullable(),
  egressRequiredHosts: z.array(z.string()).nullable(),
});

const secretRequestSchema = z.object({
  key: z.string(),
  reason: z.string(),
  references: z.array(
    z.object({
      repoFullName: z.string(),
      path: z.string(),
      line: z.number().int(),
      verified: z.boolean().optional(),
    })
  ),
  highPrivilege: z.boolean(),
  state: z.enum(['pending', 'provided', 'skipped']),
  requestedAt: z.string(),
});

const networkRequestSchema = z.object({
  host: z.string(),
  reason: z.string(),
  evidence: z.union([
    z.object({ sessionId: z.string(), requestCount: z.number().int() }),
    z.object({ childSessionId: z.string(), deniedCount: z.number().int() }),
  ]),
  state: z.enum(['pending', 'approved', 'declined']),
  requestedAt: z.string(),
});

const checkSchema = z.object({ name: z.string(), command: z.string(), expect: z.string() });

const pendingVerificationSchema = z.object({
  operationKey: z.string(),
  childSessionId: z.string().nullable(),
  childKiloSessionId: z.string().nullable(),
  configurationRevision: z.number().int(),
  checks: z.array(checkSchema),
  startedAt: z.string(),
  sandboxAllocation: z.string().nullable(),
  egressAllowlist: z.array(z.string()).nullable(),
});

const verificationSchema = z.object({
  childSessionId: z.string(),
  childKiloSessionId: z.string().nullable(),
  configurationRevision: z.number().int().nullable(),
  preparation: z.enum(['completed', 'failed', 'running', 'missing']),
  preparationError: z.string().nullable(),
  setupDurationMs: z.number().nullable(),
  egressMode: egressModeSchema.nullable(),
  sandboxAllocation: z.string().nullable().optional(),
  egressAllowlist: z.array(z.string()).nullable().optional(),
  checks: z.array(checkSchema),
  results: z.array(z.object({ name: z.string(), passed: z.boolean(), evidence: z.string() })),
  resultsAttested: z.boolean().optional(),
  recordedAt: z.string(),
});

const previousConfigurationSchema = z.object({
  environmentId: z.string(),
  revision: z.number().int(),
  commands: z.array(z.string()),
  repositories: z.unknown(),
  sandboxAllocation: z.string().nullable(),
  egressMode: z.string().nullable(),
  egressAllowlist: z.array(z.string()).nullable(),
  egressRequiredHosts: z.array(z.string()).nullable(),
  vars: z.array(
    z.object({
      key: z.string(),
      value: z.string(),
      isSecret: z.boolean(),
      delivery: z.enum(['env', 'network']).default('env'),
      allowedHosts: z.array(z.string()).nullable().default(null),
      injectionLocations: z.array(z.string()).nullable().default(null),
    })
  ),
});

export const environmentSetupRunDataSchema = z.object({
  requirements: z.string(),
  model: z.string(),
  variant: z.string().nullable().default(null),
  launch_repo_full_name: z.string(),
  sandbox_options: z.array(z.string()).default([]),
  kilo_session_id: z.string().nullable().default(null),
  target_revision_at_fork: z.number().int().nullable().default(null),
  target_settings_at_fork: targetSettingsSchema.nullable().default(null),
  status_reason: z.string().nullable().default(null),
  status_detail: z.string().nullable().default(null),
  summary: z.string().nullable().default(null),
  secret_requests: z.array(secretRequestSchema).default([]),
  network_requests: z.array(networkRequestSchema).default([]),
  generated_secret_keys: z.array(z.string()).default([]),
  pending_verification: pendingVerificationSchema.nullable().default(null),
  last_verification: verificationSchema.nullable().default(null),
  previous_configuration: previousConfigurationSchema.nullable().default(null),
  published_revision: z.number().int().nullable().default(null),
  published_settings: targetSettingsSchema.nullable().default(null),
});

export type EnvironmentSetupRunData = z.infer<typeof environmentSetupRunDataSchema>;
export type EnvironmentSetupTargetSettings = z.infer<typeof targetSettingsSchema>;
export type EnvironmentSetupSecretRequest = z.infer<typeof secretRequestSchema>;
export type EnvironmentSetupNetworkRequest = z.infer<typeof networkRequestSchema>;
export type EnvironmentSetupCheck = z.infer<typeof checkSchema>;
export type EnvironmentSetupPendingVerification = z.infer<typeof pendingVerificationSchema>;
export type EnvironmentSetupVerification = z.infer<typeof verificationSchema>;
export type EnvironmentSetupPreviousConfiguration = z.infer<typeof previousConfigurationSchema>;
