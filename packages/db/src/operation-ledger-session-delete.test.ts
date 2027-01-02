import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  type LedgerDatabase,
  HOSTED_DELETE_INTENT,
  MANAGED_PERSONAL_SESSION_DELETE_INTENT,
  admitOperation,
  classifyExistingOperationRow,
  getOperation,
  isGenerationPinnedSessionDeleteRow,
  OPERATION_STATUS_ADMITTED,
  OPERATION_STATUS_COMPLETED,
  OPERATION_STATUS_FAILED,
  OPERATION_STATUS_RECONCILE_PENDING,
  SESSION_DELETE_CANONICAL_KEYS,
  SESSION_DELETE_LEASE_SECONDS,
  SESSION_DELETE_RETENTION_DAYS,
  WORKSPACE_SESSION_DELETE_INTENT,
  canonicalResultKeySql,
  mergeHostedDeleteCanonicalResult,
  parseHostedDeleteBindings,
  readSessionDeleteProgress,
  type HostedDeleteBinding,
} from './operation-ledger';

const KILO_SESSION_ID = 'ses_12345678901234567890123456';
const OTHER_KILO_SESSION_ID = 'ses_abcdefabcdefabcdefabcdefab';
const CLOUD_AGENT_SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const OTHER_CLOUD_AGENT_SESSION_ID = 'workspace_22222222-2222-4222-8222-222222222222';
const ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333';
const GENERATION = '44444444-4444-4444-8444-444444444444';

describe('session-delete operation ledger contracts', () => {
  it('keeps the persisted intent, status, lease, retention, and canonical key values', () => {
    expect(WORKSPACE_SESSION_DELETE_INTENT).toBe('delete_workspace_session');
    expect(MANAGED_PERSONAL_SESSION_DELETE_INTENT).toBe('delete_managed_personal_session');
    expect(HOSTED_DELETE_INTENT).toBe('delete_hosted_session');
    expect(OPERATION_STATUS_ADMITTED).toBe('admitted');
    expect(OPERATION_STATUS_RECONCILE_PENDING).toBe('reconcile_pending');
    expect(OPERATION_STATUS_COMPLETED).toBe('completed');
    expect(OPERATION_STATUS_FAILED).toBe('failed');
    expect(SESSION_DELETE_LEASE_SECONDS).toBe(120);
    expect(SESSION_DELETE_RETENTION_DAYS).toBe(30);
    expect(SESSION_DELETE_CANONICAL_KEYS).toEqual({
      kiloSessionId: 'kiloSessionId',
      cloudAgentSessionId: 'cloudAgentSessionId',
      generation: 'generation',
      runtimeAcknowledged: 'runtimeAcknowledged',
      eraseCommitted: 'eraseCommitted',
      hostedBindings: 'hostedBindings',
    });
  });

  it('emits canonical_result key literals unchanged for jsonb operators', () => {
    const dialect = new PgDialect();

    expect(
      dialect.sqlToQuery(canonicalResultKeySql(SESSION_DELETE_CANONICAL_KEYS.generation))
    ).toEqual({ sql: "'generation'", params: [] });
  });

  it('merges committed hosted bindings over existing canonical_result fields', () => {
    const existing = {
      kiloSessionId: KILO_SESSION_ID,
      generation: GENERATION,
      runtimeAcknowledged: true,
      custom: { preserved: 'value' },
    };
    const bindings: HostedDeleteBinding[] = [
      {
        kiloSessionId: KILO_SESSION_ID,
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
      },
    ];

    expect(mergeHostedDeleteCanonicalResult(existing, bindings)).toEqual({
      ...existing,
      eraseCommitted: true,
      hostedBindings: bindings,
    });
  });

  it('rejects malformed hosted bindings before they are persisted', () => {
    const malformed = [
      {
        kiloSessionId: KILO_SESSION_ID,
        organizationId: undefined,
        cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
      },
    ] as unknown as HostedDeleteBinding[];

    expect(() => mergeHostedDeleteCanonicalResult({}, malformed)).toThrow();
  });

  it('reads valid hosted bindings and drops malformed entries individually', () => {
    const valid: HostedDeleteBinding = {
      kiloSessionId: OTHER_KILO_SESSION_ID,
      organizationId: null,
      cloudAgentSessionId: OTHER_CLOUD_AGENT_SESSION_ID,
    };
    const canonical = {
      hostedBindings: [
        {
          kiloSessionId: KILO_SESSION_ID,
          organizationId: ORGANIZATION_ID,
          cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
        },
        { kiloSessionId: KILO_SESSION_ID, cloudAgentSessionId: CLOUD_AGENT_SESSION_ID },
        { kiloSessionId: KILO_SESSION_ID, organizationId: 42, cloudAgentSessionId: 'bad' },
        null,
        { ...valid, extra: 'stripped' },
      ],
    };

    expect(parseHostedDeleteBindings(canonical)).toEqual([
      {
        kiloSessionId: KILO_SESSION_ID,
        organizationId: ORGANIZATION_ID,
        cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
      },
      valid,
    ]);
    expect(parseHostedDeleteBindings(null)).toEqual([]);
    expect(parseHostedDeleteBindings({ hostedBindings: 'not-an-array' })).toEqual([]);
  });

  it('shares the generation-pinned predicate across intents and read/admission paths', async () => {
    const now = Date.now();
    const baseRow = {
      id: '55555555-5555-4555-8555-555555555555',
      kilo_user_id: 'user_1',
      organization_id: null,
      domain: 'session',
      operation_key: 'delete:session',
      intent: MANAGED_PERSONAL_SESSION_DELETE_INTENT,
      resource_key: null,
      taxonomy: 'reconcile-first',
      status: OPERATION_STATUS_ADMITTED,
      canonical_result: { generation: null },
      admitted_at: new Date(now - 120_000).toISOString(),
      lease_expires_at: new Date(now + 60_000).toISOString(),
      expires_at: new Date(now - 60_000).toISOString(),
    };

    expect(isGenerationPinnedSessionDeleteRow(baseRow)).toBe(true);
    expect(
      isGenerationPinnedSessionDeleteRow({
        ...baseRow,
        intent: WORKSPACE_SESSION_DELETE_INTENT,
        canonical_result: {},
      })
    ).toBe(false);
    expect(
      isGenerationPinnedSessionDeleteRow({ ...baseRow, organization_id: ORGANIZATION_ID })
    ).toBe(false);

    const dialect = new PgDialect();
    let readCondition: SQL | undefined;
    const readDb = {
      select: () => ({
        from: () => ({
          where: (condition: SQL) => {
            readCondition = condition;
            return { limit: async () => [] };
          },
        }),
      }),
    } as unknown as LedgerDatabase;
    await getOperation(readDb, {
      userId: baseRow.kilo_user_id,
      domain: baseRow.domain,
      operationKey: baseRow.operation_key,
    });
    if (!readCondition) throw new Error('expected getOperation to build a predicate');
    const readQuery = dialect.sqlToQuery(readCondition);
    expect(readQuery.params).toContain(WORKSPACE_SESSION_DELETE_INTENT);
    expect(readQuery.params).toContain(MANAGED_PERSONAL_SESSION_DELETE_INTENT);
    expect(readQuery.sql).toContain('coalesce(');
    expect(readQuery.sql).toContain(`'generation'`);
    expect(readQuery.params).toContain('sandbox_v1');
    expect(readQuery.params).toContain(OPERATION_STATUS_ADMITTED);
    expect(readQuery.params).toContain(OPERATION_STATUS_RECONCILE_PENDING);

    const admitDb = {
      insert: () => ({
        values: () => ({
          onConflictDoNothing: () => ({ returning: async () => [] }),
        }),
      }),
      select: () => ({
        from: () => ({
          where: () => ({
            for: () => ({ limit: async () => [baseRow] }),
          }),
        }),
      }),
    } as unknown as LedgerDatabase;
    const result = await admitOperation(admitDb, {
      userId: baseRow.kilo_user_id,
      domain: 'session',
      intent: baseRow.intent,
      operationKey: baseRow.operation_key,
      taxonomy: 'reconcile-first',
      leaseSeconds: 120,
    });
    expect(result.admission).toBe('duplicate_in_flight');
  });

  it('classifies live sandbox claims past retention as in progress', () => {
    const now = new Date();
    const nowMs = now.getTime();
    const sandboxRow = {
      id: '66666666-6666-4666-8666-666666666666',
      kilo_user_id: 'user_1',
      organization_id: null,
      domain: 'sandbox_v1',
      operation_key: 'exec:key-1',
      intent: 'exec',
      resource_key: null,
      provider_ref: null,
      taxonomy: 'reconcile-first',
      status: OPERATION_STATUS_ADMITTED,
      outcome_code: null,
      canonical_result: { requestSha256: 'hash' },
      settled_at: null,
      admitted_at: new Date(nowMs - 120_000).toISOString(),
      lease_expires_at: new Date(nowMs + 60_000).toISOString(),
      expires_at: new Date(nowMs - 60_000).toISOString(),
    } as Parameters<typeof classifyExistingOperationRow>[0];
    const options = {
      orgId: null,
      expectedCanonicalField: { key: 'requestSha256', value: 'hash' },
      retryFailed: true,
      now,
    };

    expect(classifyExistingOperationRow(sandboxRow, options)).toBe('duplicate_in_flight');
    expect(
      classifyExistingOperationRow(
        { ...sandboxRow, status: OPERATION_STATUS_RECONCILE_PENDING },
        options
      )
    ).toBe('duplicate_reconcile_in_progress');
    expect(
      classifyExistingOperationRow(
        {
          ...sandboxRow,
          status: OPERATION_STATUS_COMPLETED,
        },
        options
      )
    ).toBe('expired');
    expect(
      classifyExistingOperationRow(
        {
          ...sandboxRow,
          expires_at: new Date(nowMs + 60_000).toISOString(),
          lease_expires_at: new Date(nowMs - 1).toISOString(),
        },
        options
      )
    ).toBe('takeover_admitted');
  });

  it('parses only valid session-delete progress rows', () => {
    expect(
      readSessionDeleteProgress({
        canonical_result: {
          cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
          kiloSessionId: KILO_SESSION_ID,
          generation: GENERATION,
        },
      })
    ).toEqual({
      cloudAgentSessionId: CLOUD_AGENT_SESSION_ID,
      kiloSessionId: KILO_SESSION_ID,
      generation: GENERATION,
    });
    expect(
      readSessionDeleteProgress({
        canonical_result: { cloudAgentSessionId: 'not-a-session', kiloSessionId: KILO_SESSION_ID },
      })
    ).toBeUndefined();
  });
});
