import { describe, expect, it } from '@jest/globals';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  coalesceCloudAgentFailureDefaultSql,
  eqNormalizedCloudAgentFailureResponsibilitySql,
  eqOrCloudAgentFailureDefaultSql,
  normalizedCloudAgentFailureResponsibilitySql,
  unknownCloudAgentFailureResponsibilitySql,
} from './cloud-agent-failure-sql';
import { cloud_agent_session_runs, cloud_agent_sessions } from './schema';

const dialect = new PgDialect();

const SETUP_STAGE = '"cloud_agent_sessions"."failure_stage"';
const RUN_RESPONSIBILITY = '"cloud_agent_session_runs"."failure_responsibility"';
const KNOWN_LIST = "'platform', 'provider', 'user'";

describe('cloud-agent failure SQL builders', () => {
  it('coalesces nullable failure columns to their literal fallback', () => {
    const query = dialect.sqlToQuery(
      coalesceCloudAgentFailureDefaultSql(cloud_agent_sessions.failure_stage, 'unclassified')
    );

    expect(query.sql).toBe(`coalesce(${SETUP_STAGE}, 'unclassified')`);
    expect(query.params).toEqual([]);
  });

  it('includes null rows only when filtering on the fallback value', () => {
    const fallback = dialect.sqlToQuery(
      eqOrCloudAgentFailureDefaultSql(
        cloud_agent_sessions.failure_stage,
        'unclassified',
        'unclassified'
      )
    );
    expect(fallback.sql).toBe(`(${SETUP_STAGE} = $1 or ${SETUP_STAGE} is null)`);
    expect(fallback.params).toEqual(['unclassified']);

    const explicit = dialect.sqlToQuery(
      eqOrCloudAgentFailureDefaultSql(cloud_agent_sessions.failure_stage, 'unknown', 'unclassified')
    );
    expect(explicit.sql).toBe(`${SETUP_STAGE} = $1`);
    expect(explicit.params).toEqual(['unknown']);
  });

  it('normalizes unknown and missing responsibilities into the unknown bucket', () => {
    const query = dialect.sqlToQuery(
      normalizedCloudAgentFailureResponsibilitySql(cloud_agent_session_runs.failure_responsibility)
    );

    expect(query.sql).toBe(
      `case when (${RUN_RESPONSIBILITY} is null or ${RUN_RESPONSIBILITY} not in (${KNOWN_LIST})) then 'unknown' else ${RUN_RESPONSIBILITY} end`
    );
    expect(query.params).toEqual([]);

    const unknownCondition = dialect.sqlToQuery(
      unknownCloudAgentFailureResponsibilitySql(cloud_agent_session_runs.failure_responsibility)
    );
    expect(unknownCondition.sql).toBe(
      `(${RUN_RESPONSIBILITY} is null or ${RUN_RESPONSIBILITY} not in (${KNOWN_LIST}))`
    );
    expect(unknownCondition.params).toEqual([]);
  });

  it('filters by normalized responsibility for unknown and known buckets', () => {
    const unknown = dialect.sqlToQuery(
      eqNormalizedCloudAgentFailureResponsibilitySql(
        cloud_agent_session_runs.failure_responsibility,
        'unknown'
      )
    );
    expect(unknown.sql).toBe(
      `(${RUN_RESPONSIBILITY} is null or ${RUN_RESPONSIBILITY} not in (${KNOWN_LIST}))`
    );
    expect(unknown.params).toEqual([]);

    const platform = dialect.sqlToQuery(
      eqNormalizedCloudAgentFailureResponsibilitySql(
        cloud_agent_session_runs.failure_responsibility,
        'platform'
      )
    );
    expect(platform.sql).toBe(`${RUN_RESPONSIBILITY} = $1`);
    expect(platform.params).toEqual(['platform']);
  });
});
