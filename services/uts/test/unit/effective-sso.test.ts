import { alias, PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import { workflowGrants, workSources } from '../../src/db/schema';
import { effectiveSsoBinding } from '../../src/workflow-grants/effective-sso';

const dialect = new PgDialect();
const sqlText = (sql: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(sql).sql;

describe('effectiveSsoBinding', () => {
  it('resolves the default work source against the grant table', () => {
    const binding = effectiveSsoBinding(workflowGrants);
    expect(sqlText(binding.ssoConnectionId)).toBe(
      'COALESCE("uts"."work_sources"."sso_connection_id", "uts"."workflow_grants"."sso_connection_id")'
    );
    expect(sqlText(binding.ssoOrganizationId)).toBe(
      'COALESCE("uts"."work_sources"."sso_organization_id", "uts"."workflow_grants"."sso_organization_id")'
    );
  });

  it('resolves aliased parent work source and grant tables', () => {
    const parentGrant = alias(workflowGrants, 'parent_grant');
    const parentWorkSource = alias(workSources, 'parent_work_source');
    const binding = effectiveSsoBinding(parentGrant, parentWorkSource);
    expect(sqlText(binding.ssoConnectionId)).toBe(
      'COALESCE("parent_work_source"."sso_connection_id", "parent_grant"."sso_connection_id")'
    );
    expect(sqlText(binding.ssoOrganizationId)).toBe(
      'COALESCE("parent_work_source"."sso_organization_id", "parent_grant"."sso_organization_id")'
    );
  });
});
