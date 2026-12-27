import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  AGENT_ACTIVE_SETUP_RUN_STATUSES,
  ENVIRONMENT_SETUP_RUN_STATUSES,
  ENVIRONMENT_SETUP_RUN_STATUS_METADATA,
  cloud_agent_environment_setup_runs,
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
