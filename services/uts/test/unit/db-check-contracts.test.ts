import type * as StsServiceNames from '@kilocode/sts-contracts/service-names';
import type * as UtsContracts from '@kilocode/uts-contracts';
import type { PgTable } from 'drizzle-orm/pg-core';
import { PgDialect, getTableConfig } from 'drizzle-orm/pg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  deviceCodes,
  gatePasses,
  runtimeDelegations,
  secretCrudConfirmations,
  sessionIngestRuntimeParents,
  stepUps,
  thirdPartyConsents,
} from '../../src/db/tables';

const dialect = new PgDialect();

function checkSql(table: PgTable, name: string): string {
  const check = getTableConfig(table).checks.find(entry => entry.name === name);
  if (!check) throw new Error(`missing check ${name}`);
  return dialect.sqlToQuery(check.value).sql;
}

const PERSISTED_CHECKS: ReadonlyArray<readonly [PgTable, string, string]> = [
  [
    deviceCodes,
    'device_codes_lifetime',
    "((expires_at > created_at) AND (expires_at <= (created_at + '00:10:00'::interval)))",
  ],
  [
    gatePasses,
    'gate_passes_lifetime',
    "((expires_at > passed_at) AND (expires_at <= (passed_at + '00:10:00'::interval)))",
  ],
  [
    stepUps,
    'step_ups_lifetime',
    "((expires_at > completed_at) AND (expires_at <= (completed_at + '00:10:00'::interval)))",
  ],
  [
    thirdPartyConsents,
    'third_party_consent_selected_sso_shape',
    `CASE
    WHEN ('kilo-mcp:cloud-agent.pending-interactions.read'::text = ANY ((scopes)::text[])) THEN ((org_id IS NOT NULL) AND (selected_sso_activation IS NOT NULL) AND ((scopes)::text[] = ARRAY['kilo-mcp:cloud-agent.pending-interactions.read'::text]))
    ELSE (selected_sso_activation IS NULL)
END`,
  ],
  [
    sessionIngestRuntimeParents,
    'session_ingest_runtime_parents_kind_check',
    "(kind = ANY (ARRAY['worktree_runtime'::text, 'bot_lease'::text, 'runtime_delegation'::text]))",
  ],
  [
    sessionIngestRuntimeParents,
    'session_ingest_runtime_parents_root_session_id_check',
    "(root_session_id ~ '^ses_[A-Za-z0-9]{26}$'::text)",
  ],
  [
    runtimeDelegations,
    'runtime_delegations_scope_check',
    "(scope = 'kilo-gateway:inference'::text)",
  ],
  [runtimeDelegations, 'runtime_delegations_actor_check', "(actor = 'cloud-agent-next'::text)"],
  [
    secretCrudConfirmations,
    'secret_crud_confirmations_action_shape',
    "(action = ANY (ARRAY['secret_crud_approve'::text, 'secret_crud_reject'::text]))",
  ],
];

describe('database CHECK constraints match persisted SQL', () => {
  it.each(PERSISTED_CHECKS)(
    'keeps the constraint SQL identical to the persisted schema',
    (table, name, persisted) => {
      expect(checkSql(table, name)).toBe(persisted);
    }
  );
});

describe('database CHECK constraints derive from shared contracts', () => {
  afterEach(() => {
    vi.doUnmock('@kilocode/uts-contracts');
    vi.doUnmock('@kilocode/sts-contracts/service-names');
    vi.resetModules();
  });

  it('reflects sentinel contract values in every derived constraint', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts/service-names', async () => {
      const actual = await vi.importActual<typeof StsServiceNames>(
        '@kilocode/sts-contracts/service-names'
      );
      return {
        ...actual,
        SECRET_CRUD_APPROVAL_ACTIONS: ['sentinel_approve', "sentinel'action"],
      };
    });
    vi.doMock('@kilocode/uts-contracts', async () => {
      const actual = await vi.importActual<typeof UtsContracts>('@kilocode/uts-contracts');
      return {
        ...actual,
        UTS_BROWSER_REAUTH_MAX_AGE_SECONDS: 3661,
        UTS_DEVICE_CODE_LIFETIME_SECONDS: 1833,
        KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE: "sentinel's-scope",
        SESSION_INGEST_RUNTIME_PARENT_KINDS: ['sentinel_parent', "quote'kind"],
        SessionIngestRootSessionIdSchema: z.string().regex(/^sentinel_root_[a-z]+$/),
        UTS_RUNTIME_DELEGATION_SCOPES: {
          subjectScope: 'sentinel:subject',
          targetScope: "sentinel's-target",
        },
        UTS_RUNTIME_DELEGATION_ACTOR: "sentinel'actor",
      };
    });
    const { PgDialect: MockDialect, getTableConfig: getMockTableConfig } =
      await import('drizzle-orm/pg-core');
    const mockTables = await import('../../src/db/tables');
    const mockDialect = new MockDialect();
    const mockCheckSql = (table: PgTable, name: string): string => {
      const check = getMockTableConfig(table).checks.find(entry => entry.name === name);
      if (!check) throw new Error(`missing check ${name}`);
      return mockDialect.sqlToQuery(check.value).sql;
    };

    const gateCheck = mockCheckSql(mockTables.gatePasses, 'gate_passes_lifetime');
    expect(gateCheck).toContain("'01:01:01'::interval");
    expect(mockCheckSql(mockTables.stepUps, 'step_ups_lifetime')).toContain("'01:01:01'::interval");
    expect(mockCheckSql(mockTables.deviceCodes, 'device_codes_lifetime')).toContain(
      "'00:30:33'::interval"
    );

    const consentCheck = mockCheckSql(
      mockTables.thirdPartyConsents,
      'third_party_consent_selected_sso_shape'
    );
    expect(consentCheck).toContain("'sentinel''s-scope'::text");
    expect(consentCheck).not.toContain('kilo-mcp:cloud-agent.pending-interactions.read');

    expect(
      mockCheckSql(
        mockTables.sessionIngestRuntimeParents,
        'session_ingest_runtime_parents_kind_check'
      )
    ).toContain("ARRAY['sentinel_parent'::text, 'quote''kind'::text]");
    expect(
      mockCheckSql(
        mockTables.sessionIngestRuntimeParents,
        'session_ingest_runtime_parents_root_session_id_check'
      )
    ).toBe("(root_session_id ~ '^sentinel_root_[a-z]+$'::text)");

    expect(mockCheckSql(mockTables.runtimeDelegations, 'runtime_delegations_scope_check')).toBe(
      "(scope = 'sentinel''s-target'::text)"
    );
    expect(mockCheckSql(mockTables.runtimeDelegations, 'runtime_delegations_actor_check')).toBe(
      "(actor = 'sentinel''actor'::text)"
    );
    expect(
      mockCheckSql(mockTables.secretCrudConfirmations, 'secret_crud_confirmations_action_shape')
    ).toBe("(action = ANY (ARRAY['sentinel_approve'::text, 'sentinel''action'::text]))");
  });
});
