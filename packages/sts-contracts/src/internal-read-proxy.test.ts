import { describe, expect, it } from 'vitest';
import type { AuditEvent } from './audit';
import { OCSF_API_ACTIVITY, OCSF_CLASS } from './audit';
import {
  INTERNAL_READ_PROXY_AUDIT_STREAMS,
  INTERNAL_READ_PROXY_DB_MAX_ROWS,
  INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS,
  INTERNAL_READ_PROXY_TOKEN_PATTERN,
  InternalReadProxyDbQueryRequestSchema,
  InternalReadProxyDbQueryResultSchema,
  InternalReadProxyMintRequestSchema,
  isInternalReadProxyAuditEvent,
  isValidInternalReadProxyStreamRest,
} from './internal-read-proxy';

function sampleEvent(overrides: Partial<AuditEvent> = {}): AuditEvent {
  return {
    specversion: '1.0',
    id: '11111111-1111-4111-8111-111111111111',
    source: 'kilo:internal-read-proxy:production',
    type: 'ai.kilo.internal_read_proxy.query.executed',
    time: '2026-12-10T00:00:00.000Z',
    datacontenttype: 'application/json',
    data: {
      classUid: OCSF_CLASS.apiActivity,
      activityId: OCSF_API_ACTIVITY.read,
      outcome: 'success',
      actor: { kind: 'user', id: 'user-1' },
      attributes: {
        service: 'db',
        tokenId: '22222222-2222-4222-8222-222222222222',
        sqlSha256: 'a'.repeat(64),
        sqlLength: 42,
        sqlPreview: 'SELECT id FROM organizations LIMIT $1',
        durationMs: 12,
        rowCount: 1,
        truncated: false,
        bytesOut: 120,
      },
    },
    ...overrides,
  };
}

describe('internal-read-proxy contracts', () => {
  it('validates token format and mint defaults', () => {
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(`kilo_irp_db_${'A'.repeat(43)}`)).toBe(true);
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(`kilo_irp_db_${'A'.repeat(42)}`)).toBe(false);
    expect(INTERNAL_READ_PROXY_TOKEN_PATTERN.test(`kilo_pat_${'A'.repeat(43)}`)).toBe(false);

    const parsed = InternalReadProxyMintRequestSchema.parse({
      service: 'db',
      name: 'Debug laptop',
      permissionGeneration: 1,
    });
    expect(parsed.ttlDays).toBe(7);

    expect(
      InternalReadProxyMintRequestSchema.safeParse({
        service: 'db',
        name: 'Too long',
        ttlDays: 90,
        permissionGeneration: 1,
      }).success
    ).toBe(false);
  });

  it('bounds DB query timeout and row limits', () => {
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        timeoutMs: INTERNAL_READ_PROXY_DB_MAX_TIMEOUT_MS + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        maxRows: INTERNAL_READ_PROXY_DB_MAX_ROWS + 1,
      }).success
    ).toBe(false);
    expect(
      InternalReadProxyDbQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        params: ['ok', 42, true, null],
      }).success
    ).toBe(true);
    expect(
      InternalReadProxyDbQueryResultSchema.safeParse({
        status: 'ok',
        columns: [{ name: 'n', dataTypeId: 23 }],
        rows: [[1]],
        rowCount: 2,
        truncated: false,
        durationMs: 5,
      }).success
    ).toBe(false);
  });

  it('validates proxy streams and rejects forbidden audit attributes', () => {
    expect(isValidInternalReadProxyStreamRest('ledger:db')).toBe(true);
    expect(isValidInternalReadProxyStreamRest('query:0')).toBe(true);
    expect(isValidInternalReadProxyStreamRest('query:3')).toBe(true);
    expect(isValidInternalReadProxyStreamRest('query:4')).toBe(false);
    expect(isValidInternalReadProxyStreamRest('ledger:axiom')).toBe(false);
    expect(INTERNAL_READ_PROXY_AUDIT_STREAMS.ledger('production', 'db')).toBe(
      'internal-read-proxy:production:ledger:db'
    );
    expect(INTERNAL_READ_PROXY_AUDIT_STREAMS.query('development', 2)).toBe(
      'internal-read-proxy:development:query:2'
    );
    expect(isInternalReadProxyAuditEvent(sampleEvent())).toBe(true);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: { ...sampleEvent().data, outcomeDetail: 'kilo_irp_db_leaked' },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            actor: { kind: 'user', id: 'kilo_irp_db_leaked_in_actor' },
          },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: {
              ...sampleEvent().data.attributes,
              sqlPreview: 'SELECT kilo_irp_db_secret',
            },
          },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: {
              ...sampleEvent().data.attributes,
              extraKey: 'not-allowed',
            },
          },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(sampleEvent({ type: 'ai.kilo.sts.bundle.delivered' }))
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: { service: 'db', token: 'kilo_irp_db_secret' },
          },
        })
      )
    ).toBe(false);
    expect(
      isInternalReadProxyAuditEvent(
        sampleEvent({
          data: {
            ...sampleEvent().data,
            attributes: { service: 'db', sql: 'SELECT email FROM kilocode_users' },
          },
        })
      )
    ).toBe(false);
  });
});
