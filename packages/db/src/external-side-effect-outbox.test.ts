import { describe, expect, it } from '@jest/globals';
import { sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  claimDueInviteEmails,
  INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS,
  reclaimStaleBotIdentityLinkPurges,
  reclaimStaleInviteEmails,
  reclaimStaleKFactoryOrganizationErasures,
  reclaimStaleWebhookTriggerErasures,
  type SideEffectOutboxDatabase,
} from './external-side-effect-outbox';
import {
  external_side_effect_outbox,
  organization_invitations,
  type ExternalSideEffectOutboxOperation,
} from './schema';

type ReclaimCase = {
  name: string;
  operation: ExternalSideEffectOutboxOperation;
  reclaim: (database: SideEffectOutboxDatabase) => Promise<unknown[]>;
};

const reclaimCases: ReclaimCase[] = [
  {
    name: 'invite email',
    operation: 'send_org_invite_email',
    reclaim: reclaimStaleInviteEmails,
  },
  {
    name: 'bot identity link purge',
    operation: 'purge_bot_identity_links',
    reclaim: reclaimStaleBotIdentityLinkPurges,
  },
  {
    name: 'webhook trigger erasure',
    operation: 'purge_webhook_triggers',
    reclaim: reclaimStaleWebhookTriggerErasures,
  },
  {
    name: 'KFactory organization erasure',
    operation: 'purge_kfactory_organization',
    reclaim: reclaimStaleKFactoryOrganizationErasures,
  },
];

function recordingReclaimDatabase(returnedRows: unknown[]) {
  const dialect = new PgDialect();
  const recorded: {
    table?: unknown;
    setValues?: Record<string, unknown>;
    whereSql?: string;
    whereParams?: unknown[];
    returningCalls: number;
  } = { returningCalls: 0 };

  const db = {
    update: (table: unknown) => {
      recorded.table = table;
      return {
        set: (values: Record<string, unknown>) => {
          recorded.setValues = values;
          return {
            where: (condition: SQL) => {
              const compiled = dialect.sqlToQuery(condition);
              recorded.whereSql = compiled.sql;
              recorded.whereParams = compiled.params;
              return {
                returning: () => {
                  recorded.returningCalls++;
                  return Promise.resolve(returnedRows);
                },
              };
            },
          };
        },
      };
    },
  } as unknown as SideEffectOutboxDatabase;

  return { db, recorded };
}

function recordingClaimDatabase(returnedRows: unknown[]) {
  const dialect = new PgDialect();
  const recorded: {
    table?: unknown;
    setValues?: Record<string, unknown>;
    whereSql?: string;
    whereParams?: unknown[];
    subqueryTable?: unknown;
    subquerySql?: string;
    subqueryParams?: unknown[];
    returningCalls: number;
  } = { returningCalls: 0 };

  const db = {
    update: (table: unknown) => {
      recorded.table = table;
      return {
        set: (values: Record<string, unknown>) => {
          recorded.setValues = values;
          return {
            where: (condition: SQL) => {
              const compiled = dialect.sqlToQuery(condition);
              recorded.whereSql = compiled.sql;
              recorded.whereParams = compiled.params;
              return {
                returning: () => {
                  recorded.returningCalls++;
                  return Promise.resolve(returnedRows);
                },
              };
            },
          };
        },
      };
    },
    select: () => ({
      from: (table: unknown) => {
        recorded.subqueryTable = table;
        return {
          where: (condition: SQL) => {
            const compiled = dialect.sqlToQuery(condition);
            recorded.subquerySql = compiled.sql;
            recorded.subqueryParams = compiled.params;
            return {
              getSQL: () => sql`SELECT 1 FROM "organization_invitations"`,
            };
          },
        };
      },
    }),
  } as unknown as SideEffectOutboxDatabase;

  return { db, recorded };
}

describe('claimDueInviteEmails', () => {
  it('uses a sargable due predicate and preserves drain order and live-invite fence', async () => {
    const returnedRows = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        status: 'sending',
      },
    ];
    const { db, recorded } = recordingClaimDatabase(returnedRows);

    const result = await claimDueInviteEmails(db, 25);

    expect(result).toEqual(returnedRows);
    expect(recorded.returningCalls).toBe(1);
    expect(recorded.table).toBe(external_side_effect_outbox);
    expect(recorded.setValues).toMatchObject({ status: 'sending' });

    const whereSql = recorded.whereSql;
    const whereParams = recorded.whereParams;
    if (!whereSql || !whereParams) throw new Error('expected claim update predicate');

    expect(whereSql).toContain(`"external_side_effect_outbox"."status" = 'pending'`);
    expect(whereSql).toContain(
      `"external_side_effect_outbox"."operation" = 'send_org_invite_email'`
    );
    expect(whereSql).toContain(
      `("external_side_effect_outbox"."next_attempt_at" IS NULL OR "external_side_effect_outbox"."next_attempt_at" <= now())`
    );
    expect(whereSql).not.toMatch(/coalesce/i);
    expect(whereSql).not.toContain('-infinity');
    expect(whereSql).toContain(
      `ORDER BY "external_side_effect_outbox"."created_at" ASC, "external_side_effect_outbox"."id" ASC`
    );
    expect(whereSql).toContain('LIMIT $1');
    expect(whereSql).toContain('FOR UPDATE SKIP LOCKED');
    expect(whereParams).toEqual([25]);

    expect(recorded.subqueryTable).toBe(organization_invitations);
    const subquerySql = recorded.subquerySql;
    if (!subquerySql) throw new Error('expected live invitation fence');
    expect(subquerySql).toContain(`"organization_invitations"."accepted_at" is null`);
    expect(subquerySql).toContain(`"organization_invitations"."expires_at" > now()`);
    expect(recorded.subqueryParams).toEqual([]);
  });
});

describe('external side-effect stale reclaimers', () => {
  for (const reclaimCase of reclaimCases) {
    it(`reclaims stale ${reclaimCase.name} rows on the database-clock window`, async () => {
      const returnedRows = [
        {
          id: '00000000-0000-4000-8000-000000000001',
          status: 'pending',
          claimed_at: null,
        },
      ];
      const { db, recorded } = recordingReclaimDatabase(returnedRows);

      const result = await reclaimCase.reclaim(db);

      expect(result).toEqual(returnedRows);
      expect(recorded.returningCalls).toBe(1);
      expect(recorded.table).toBe(external_side_effect_outbox);
      expect(recorded.setValues).toEqual({ status: 'pending', claimed_at: null });

      const whereSql = recorded.whereSql;
      const whereParams = recorded.whereParams;
      if (!whereSql || !whereParams) throw new Error('expected reclaim update predicate');

      expect(whereSql).toMatch(/"external_side_effect_outbox"\."status" = \$\d+/);
      expect(whereSql).toMatch(/"external_side_effect_outbox"\."operation" = \$\d+/);
      expect(whereSql).toMatch(
        /"external_side_effect_outbox"\."claimed_at" <= now\(\) - \(\$\d+ \* interval '1 millisecond'\)/
      );
      expect(whereParams).toEqual([
        'sending',
        reclaimCase.operation,
        INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS,
      ]);
      expect(whereParams.some(param => param instanceof Date)).toBe(false);
      expect(
        whereParams.some(
          param => typeof param === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(param)
        )
      ).toBe(false);
    });
  }
});
