import { describe, expect, it } from '@jest/globals';
import { CLOUD_AGENT_FAILURE_NULL_DEFAULTS } from '@kilocode/worker-utils/cloud-agent-failure';
import {
  HEALTH_ERROR_NULL_DEFAULTS,
  HealthErrorSessionsFilterSchema,
  HealthIntervalFilterSchema,
  HealthOverviewFilterSchema,
  healthErrorSessionsInput,
} from './health-query-input';

describe('HEALTH_ERROR_NULL_DEFAULTS', () => {
  it('references the canonical shared defaults and normalizes setup stage to unknown', () => {
    expect(HEALTH_ERROR_NULL_DEFAULTS).toBe(CLOUD_AGENT_FAILURE_NULL_DEFAULTS);
    expect(HEALTH_ERROR_NULL_DEFAULTS.setup.stage).toBe('unknown');
    expect(HEALTH_ERROR_NULL_DEFAULTS.run.stage).toBe('unknown');
  });
});

describe('healthErrorSessionsInput', () => {
  it('keeps the exact aggregated responsibility and reason in drill-down input', () => {
    expect(
      healthErrorSessionsInput(
        { startDate: '2026-07-20T00:00:00.000Z', endDate: '2026-07-21T00:00:00.000Z' },
        {
          source: 'run',
          stage: 'agent_activity',
          code: 'assistant_error',
          responsibility: 'platform',
          reason: 'managed_provider_unavailable',
        }
      )
    ).toEqual({
      startDate: '2026-07-20T00:00:00.000Z',
      endDate: '2026-07-21T00:00:00.000Z',
      source: 'run',
      stage: 'agent_activity',
      code: 'assistant_error',
      responsibility: 'platform',
      reason: 'managed_provider_unavailable',
    });
  });

  it('uses the canonical run null-column defaults when no error is selected', () => {
    const interval = {
      startDate: '2026-07-20T00:00:00.000Z',
      endDate: '2026-07-21T00:00:00.000Z',
    };
    const input = healthErrorSessionsInput(interval, null);

    expect(input).toEqual({
      ...interval,
      ...HEALTH_ERROR_NULL_DEFAULTS.run,
      source: 'run',
    });
    expect(HealthErrorSessionsFilterSchema.parse(input)).toEqual(input);
  });
});

describe('health interval filter schemas', () => {
  const interval = {
    startDate: '2026-07-20T00:00:00.000Z',
    endDate: '2026-07-21T00:00:00.000Z',
  };

  it('accepts bounded ascending intervals for summary queries', () => {
    expect(HealthIntervalFilterSchema.parse(interval)).toEqual(interval);
  });

  it('rejects non-ascending or over-90-day summary intervals', () => {
    for (const invalidInterval of [
      { startDate: interval.endDate, endDate: interval.startDate },
      { startDate: interval.startDate, endDate: '2026-10-19T00:00:00.000Z' },
    ]) {
      expect(HealthIntervalFilterSchema.safeParse(invalidInterval).success).toBe(false);
    }
  });

  it('defaults the overview responsibility filter to all', () => {
    expect(HealthOverviewFilterSchema.parse(interval)).toEqual({
      ...interval,
      responsibility: 'all',
    });
  });
});
