import * as z from 'zod';
import {
  CLOUD_AGENT_FAILURE_RESPONSIBILITIES,
  CloudAgentFailureReasonSchema,
  CloudAgentFailureResponsibilitySchema,
  type CloudAgentFailureReason,
  type CloudAgentFailureResponsibility,
} from '@kilocode/worker-utils/cloud-agent-failure';
import { CLOUD_AGENT_RUN_RETENTION_DAYS } from '@kilocode/worker-utils/cloud-agent-queue-report';

const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_HEALTH_INTERVAL_MS = CLOUD_AGENT_RUN_RETENTION_DAYS * DAY_MS;

export const HEALTH_ERROR_NULL_DEFAULTS = {
  setup: {
    stage: 'unclassified',
    code: 'unclassified',
    responsibility: 'unknown',
    reason: 'unclassified',
  },
  run: {
    stage: 'unknown',
    code: 'unclassified',
    responsibility: 'unknown',
    reason: 'unclassified',
  },
} as const satisfies Record<
  'setup' | 'run',
  {
    stage: string;
    code: string;
    responsibility: CloudAgentFailureResponsibility;
    reason: CloudAgentFailureReason;
  }
>;

const intervalShape = { startDate: z.string().datetime(), endDate: z.string().datetime() };

function hasAscendingInterval(input: { startDate: string; endDate: string }) {
  return new Date(input.startDate).getTime() < new Date(input.endDate).getTime();
}

function hasBoundedInterval(input: { startDate: string; endDate: string }) {
  const durationMs = new Date(input.endDate).getTime() - new Date(input.startDate).getTime();
  return durationMs <= MAX_HEALTH_INTERVAL_MS;
}

export const HealthErrorSourceSchema = z.enum(['setup', 'run']);
export const HealthResponsibilityFilterSchema = z.enum([
  'all',
  ...CLOUD_AGENT_FAILURE_RESPONSIBILITIES,
]);
export type CloudAgentFailureResponsibilityFilter = z.infer<
  typeof HealthResponsibilityFilterSchema
>;

const HealthIntervalBaseSchema = z.object(intervalShape);

export const HealthIntervalFilterSchema = HealthIntervalBaseSchema.refine(
  input => hasAscendingInterval(input),
  {
    message: 'Start date must be before end date',
    path: ['endDate'],
  }
).refine(input => hasBoundedInterval(input), {
  message: `Date interval cannot exceed ${CLOUD_AGENT_RUN_RETENTION_DAYS} days`,
  path: ['endDate'],
});

export const HealthOverviewFilterSchema = HealthIntervalBaseSchema.extend({
  responsibility: HealthResponsibilityFilterSchema.default('all'),
})
  .refine(input => hasAscendingInterval(input), {
    message: 'Start date must be before end date',
    path: ['endDate'],
  })
  .refine(input => hasBoundedInterval(input), {
    message: `Date interval cannot exceed ${CLOUD_AGENT_RUN_RETENTION_DAYS} days`,
    path: ['endDate'],
  });

export const HealthErrorSessionsFilterSchema = z
  .object({
    ...intervalShape,
    source: HealthErrorSourceSchema,
    stage: z.string().trim().min(1).max(100),
    code: z.string().trim().min(1).max(100),
    responsibility: CloudAgentFailureResponsibilitySchema,
    reason: CloudAgentFailureReasonSchema,
  })
  .refine(input => hasAscendingInterval(input), {
    message: 'Start date must be before end date',
    path: ['endDate'],
  })
  .refine(input => hasBoundedInterval(input), {
    message: `Date interval cannot exceed ${CLOUD_AGENT_RUN_RETENTION_DAYS} days`,
    path: ['endDate'],
  });

export type CloudAgentHealthInterval = {
  /** Inclusive ISO datetime lower bound for observed-outcome reporting. */
  startDate: string;
  /** Exclusive ISO datetime upper bound for observed-outcome reporting. */
  endDate: string;
};

export type CloudAgentHealthError = {
  source: z.infer<typeof HealthErrorSourceSchema>;
  stage: string;
  code: string;
  responsibility: CloudAgentFailureResponsibility;
  reason: CloudAgentFailureReason;
};

export function healthErrorSessionsInput(
  interval: CloudAgentHealthInterval,
  error: CloudAgentHealthError | null
) {
  const source = error?.source ?? 'run';
  const defaults = HEALTH_ERROR_NULL_DEFAULTS[source];
  return {
    startDate: interval.startDate,
    endDate: interval.endDate,
    source,
    stage: error?.stage ?? defaults.stage,
    code: error?.code ?? defaults.code,
    responsibility: error?.responsibility ?? defaults.responsibility,
    reason: error?.reason ?? defaults.reason,
  };
}
