import { randomUUID } from 'node:crypto';
import { KILO_API_HOME_WIDGET_SCOPE } from '@kilocode/uts-contracts';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { exchangeWidget } from '../../src/grants/widget';
import type { HomeWidgetExchangeInput } from '../../src/grants/store';
import type * as RefreshQueries from '../../src/grants/refresh-queries';
import type * as AuthorityLocks from '../../src/subjects/authority-locks';

const mocks = vi.hoisted(() => ({
  readFirstPartyRefresh: vi.fn(),
  consumeProof: vi.fn(),
  lockAccount: vi.fn(),
}));

vi.mock('../../src/grants/refresh-queries', async importOriginal => {
  const actual = await importOriginal<typeof RefreshQueries>();
  return {
    ...actual,
    readFirstPartyRefresh: mocks.readFirstPartyRefresh,
    consumeProof: mocks.consumeProof,
  };
});

vi.mock('../../src/subjects/authority-locks', async importOriginal => {
  const actual = await importOriginal<typeof AuthorityLocks>();
  return {
    ...actual,
    lockAccount: mocks.lockAccount,
  };
});

const ACCOUNT_ID = randomUUID();
const SESSION_ID = randomUUID();
const PARENT_GRANT_ID = randomUUID();
const REPLACED_GRANT_ID = randomUUID();
const WIDGET_GRANT_ID = randomUUID();
const JKT = Buffer.alloc(32, 5);
const dialect = new PgDialect();

type Statement = { text: string; params: readonly unknown[] };

type FakeOptions = {
  replacedRows: { id: string; feed_eligible: boolean }[];
  feedRows?: Record<string, unknown>[];
};

function fakeExchangeDatabase(options: FakeOptions) {
  const selects: { keys: string[]; text: string }[] = [];
  const statements: Statement[] = [];

  const db = {
    select(fields?: Record<string, unknown>) {
      const keys = fields === undefined ? [] : Object.keys(fields);
      const builder = {
        from() {
          return builder;
        },
        where() {
          return builder;
        },
        for() {
          return builder;
        },
        then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          let rows: unknown[];
          if (keys.includes('accountId') && keys.includes('scopes')) {
            rows = [{ accountId: ACCOUNT_ID, orgId: null, scopes: [KILO_API_HOME_WIDGET_SCOPE] }];
          } else if (keys.includes('count')) {
            rows = [{ count: 0, retryAfterSeconds: 1 }];
          } else {
            throw new Error(`Unexpected select: ${keys.join(',')}`);
          }
          selects.push({ keys, text: `select(${keys.join(',')})` });
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
    async execute(query: unknown) {
      const { sql: text, params } = dialect.sqlToQuery(query as never);
      statements.push({ text, params });
      if (/^\s*update\s+"uts"\."refresh_grants"/i.test(text)) {
        return { rows: options.replacedRows };
      }
      if (/^\s*insert\s+into\s+"uts"\."refresh_grants"/i.test(text)) {
        return { rows: [{ revision: '7' }] };
      }
      if (/^\s*insert\s+into\s+"uts"\."audit_events"/i.test(text)) {
        return { rows: [] };
      }
      if (/^\s*insert\s+into\s+"uts"\."revocations"/i.test(text)) {
        return { rows: options.feedRows ?? [] };
      }
      throw new Error(`Unexpected execute: ${text}`);
    },
  };

  return { db: db as unknown as UtsDb, selects, statements };
}

const parentRow = () => ({
  id: PARENT_GRANT_ID,
  accountId: ACCOUNT_ID,
  deviceSessionId: SESSION_ID,
  clientId: 'kilo-mobile',
  clientClass: 'mobile',
  parentId: null,
  idleExpiresAt: '2030-01-01T00:00:00.000Z',
  jkt: JKT,
  scopes: [KILO_API_HOME_WIDGET_SCOPE, 'notifications:badges.read'],
  orgId: null,
  selectedSsoConnection: null,
  selectedSsoOrganization: null,
  selectedSsoActivation: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  expiresAt: '2031-01-01T00:00:00.000Z',
  authTime: '2026-01-01T00:00:00.000Z',
  amr: ['passkey'],
  ssoOrganizationId: null,
  grantLive: true,
  accountActive: true,
  accountHeld: false,
});

const input = (): HomeWidgetExchangeInput => ({
  environment: 'development',
  parentTokenHash: new Uint8Array(32).fill(1),
  parentGrantId: PARENT_GRANT_ID,
  clientId: 'kilo-mobile',
  proof: { jkt: JKT, jti: 'jti-1', iat: 1_700_000_000 },
  widgetGrantId: WIDGET_GRANT_ID,
  widgetTokenHash: new Uint8Array(32).fill(2),
  scope: KILO_API_HOME_WIDGET_SCOPE,
  orgId: null,
});

const kindOf = (statement: Statement): string => {
  const text = statement.text.toLowerCase();
  if (/^\s*update\s+"uts"\."refresh_grants"/.test(text)) return 'revoke-widget';
  if (/^\s*insert\s+into\s+"uts"\."refresh_grants"/.test(text)) return 'insert-widget';
  if (/^\s*insert\s+into\s+"uts"\."audit_events"/.test(text)) return 'audit';
  if (/^\s*insert\s+into\s+"uts"\."revocations"/.test(text)) return 'revocation-feed';
  return 'other';
};

const auditEvents = (statement: Statement) =>
  statement.params
    .filter(
      (param): param is string => typeof param === 'string' && param.startsWith('{"specversion"')
    )
    .map(
      param => JSON.parse(param) as { type: string; data: { attributes: Record<string, unknown> } }
    );

beforeEach(() => {
  mocks.readFirstPartyRefresh.mockReset().mockResolvedValue(parentRow());
  mocks.consumeProof.mockReset().mockResolvedValue(true);
  mocks.lockAccount.mockReset().mockResolvedValue([]);
});

describe('home-widget exchange statement consolidation', () => {
  it('revokes the active widget directly, batches audits, and inserts the feed entry last', async () => {
    const { db, selects, statements } = fakeExchangeDatabase({
      replacedRows: [{ id: REPLACED_GRANT_ID, feed_eligible: true }],
      feedRows: [
        {
          kind: 'grant',
          id: REPLACED_GRANT_ID,
          revoked_before: null,
          revoked_at: 1_700_000_000_000,
          expires_at: 1_700_000_001_000,
        },
      ],
    });

    const result = await exchangeWidget(db, input(), null);

    expect(result).toMatchObject({
      outcome: 'issued',
      subjectId: ACCOUNT_ID,
      grantRevision: 7,
      feedEntries: [
        {
          kind: 'grant',
          id: REPLACED_GRANT_ID,
          revokedBefore: null,
          revokedAt: 1_700_000_000_000,
          expiresAt: 1_700_000_001_000,
        },
      ],
    });
    expect(mocks.readFirstPartyRefresh).toHaveBeenCalledWith(db, expect.any(Uint8Array), 'update');
    // Only the located parent and hourly quota reads remain; no replaced-grant SELECT or feed SELECT.
    expect(selects).toHaveLength(2);
    expect(statements).toHaveLength(4);
    expect(statements.map(kindOf)).toEqual([
      'revoke-widget',
      'insert-widget',
      'audit',
      'revocation-feed',
    ]);

    const revocation = statements[0];
    const revocationText = revocation.text.toLowerCase();
    expect(revocationText).toContain("set status = 'revoked'");
    expect(revocationText).toContain("revoke_reason = 'replaced'");
    expect(revocationText).toContain('idle_expires_at >');
    expect(revocationText).toContain('as feed_eligible');
    expect(revocationText).toContain('where parent_grant_id =');
    expect(revocationText).toContain("and status = 'active'");
    expect(revocationText).not.toContain('device_sessions');
    expect(revocationText).not.toContain('with recursive');
    expect(revocation.params).toContain(PARENT_GRANT_ID);

    const events = auditEvents(statements[2]);
    expect(events.map(event => event.type)).toEqual([
      'ai.kilo.uts.grant.revoked',
      'ai.kilo.uts.grant.created',
    ]);
    expect(events[0].data.attributes).toMatchObject({
      grantId: REPLACED_GRANT_ID,
      parentGrantId: PARENT_GRANT_ID,
      reason: 'replaced',
    });
    expect(events[1].data.attributes).toMatchObject({
      grantId: WIDGET_GRANT_ID,
      parentGrantId: PARENT_GRANT_ID,
    });

    const feedText = statements[3].text.toLowerCase();
    expect(feedText).toContain('on conflict (kind, subject_id) do nothing');
    expect(feedText).toContain('returning');
    expect(statements[3].params).toContain(REPLACED_GRANT_ID);
    expect(
      statements.some(statement => statement.text.toLowerCase().includes('device_sessions'))
    ).toBe(false);
  });

  it('skips the revocation feed write when the replaced widget grant is not feed-eligible', async () => {
    const { db, statements } = fakeExchangeDatabase({
      replacedRows: [{ id: REPLACED_GRANT_ID, feed_eligible: false }],
    });

    const result = await exchangeWidget(db, input(), null);

    expect(result).toMatchObject({ outcome: 'issued', feedEntries: [] });
    expect(statements).toHaveLength(3);
    expect(statements.map(kindOf)).toEqual(['revoke-widget', 'insert-widget', 'audit']);
    expect(auditEvents(statements[2]).map(event => event.type)).toEqual([
      'ai.kilo.uts.grant.revoked',
      'ai.kilo.uts.grant.created',
    ]);
  });

  it('writes no revocation feed entry and only the created audit when no widget is active', async () => {
    const { db, statements } = fakeExchangeDatabase({ replacedRows: [] });

    const result = await exchangeWidget(db, input(), null);

    expect(result).toMatchObject({ outcome: 'issued', feedEntries: [] });
    expect(statements).toHaveLength(3);
    expect(statements.map(kindOf)).toEqual(['revoke-widget', 'insert-widget', 'audit']);
    expect(auditEvents(statements[2]).map(event => event.type)).toEqual([
      'ai.kilo.uts.grant.created',
    ]);
  });
});
