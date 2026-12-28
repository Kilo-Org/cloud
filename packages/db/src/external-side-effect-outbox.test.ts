import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

import {
  INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS,
  reclaimStaleBotIdentityLinkPurges,
  reclaimStaleInviteEmails,
  reclaimStaleKFactoryOrganizationErasures,
  reclaimStaleWebhookTriggerErasures,
  type SideEffectOutboxDatabase,
} from './external-side-effect-outbox';
import { external_side_effect_outbox, type ExternalSideEffectOutboxOperation } from './schema';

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
