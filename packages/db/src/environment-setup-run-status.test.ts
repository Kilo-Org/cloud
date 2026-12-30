import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { EGRESS_MODES } from '@kilocode/session-ingest-contracts';
import { environmentSetupRunDataSchema } from './environment-setup-run-data';
import {
  AGENT_ACTIVE_SETUP_RUN_STATUSES,
  ENVIRONMENT_SETUP_RUN_STATUSES,
  ENVIRONMENT_SETUP_RUN_STATUS_METADATA,
  cloud_agent_environment_setup_runs,
  cloud_agent_environments,
  isAgentActiveSetupRunStatus,
  isAgentWritableSetupRunStatus,
  isOpenSetupRunStatus,
  isResumableSetupRunStatus,
  isStaleDraftSetupRunStatus,
  isTerminalSetupRunStatus,
  setupRunStatusInSql,
  setupRunStatusNotInSql,
  type EnvironmentSetupRunStatus,
} from './schema';

describe('environment setup run status helpers', () => {
  it('classifies agent-active setup run statuses from the canonical metadata', () => {
    const expectedAgentActive = ['starting', 'running', 'needs_input', 'verifying'];
    expect([...AGENT_ACTIVE_SETUP_RUN_STATUSES]).toEqual(expectedAgentActive);
    for (const status of ENVIRONMENT_SETUP_RUN_STATUSES) {
      expect(isAgentActiveSetupRunStatus(status)).toBe(
        ENVIRONMENT_SETUP_RUN_STATUS_METADATA[status].agentActive
      );
      expect(isAgentActiveSetupRunStatus(status)).toBe(expectedAgentActive.includes(status));
    }
  });

  it('treats unrecognized runtime statuses as non-matching', () => {
    const unknown = 'future_status' as unknown as EnvironmentSetupRunStatus;
    expect(isOpenSetupRunStatus(unknown)).toBe(false);
    expect(isTerminalSetupRunStatus(unknown)).toBe(false);
    expect(isAgentWritableSetupRunStatus(unknown)).toBe(false);
    expect(isAgentActiveSetupRunStatus(unknown)).toBe(false);
    expect(isResumableSetupRunStatus(unknown)).toBe(false);
    expect(isStaleDraftSetupRunStatus(unknown)).toBe(false);
  });

  it('derives the egress mode check constraint and setup run schema from canonical modes', () => {
    const config = getTableConfig(cloud_agent_environments);
    const constraint = config.checks.find(
      check => check.name === 'cloud_agent_environments_egress_policy_check'
    );
    expect(constraint).toBeDefined();
    const rendered = new PgDialect().sqlToQuery(constraint!.value as SQL).sql;
    const expectedModes = EGRESS_MODES.map(mode => `'${mode}'`).join(', ');
    expect(rendered).toContain(`"cloud_agent_environments"."egress_mode" IN (${expectedModes})`);

    const runData = (egressMode: string) => ({
      requirements: '',
      model: '',
      launch_repo_full_name: '',
      target_settings_at_fork: {
        sandboxAllocation: null,
        egressMode,
        egressAllowlist: null,
        egressRequiredHosts: null,
      },
    });
    for (const mode of EGRESS_MODES) {
      const parsed = environmentSetupRunDataSchema.parse(runData(mode));
      expect(parsed.target_settings_at_fork?.egressMode).toBe(mode);
    }
    expect(environmentSetupRunDataSchema.safeParse(runData('deny-all')).success).toBe(false);
  });

  it('rejects empty status lists instead of emitting invalid SQL', () => {
    const dialect = new PgDialect();
    const column = cloud_agent_environment_setup_runs.status;
    expect(() => setupRunStatusInSql(column, [])).toThrow(/must not be empty/);
    expect(() => setupRunStatusNotInSql(column, [])).toThrow(/must not be empty/);
    expect(dialect.sqlToQuery(setupRunStatusInSql(column, ['running', 'failed'])).sql).toContain(
      `"status" IN ('running', 'failed')`
    );
  });
});
