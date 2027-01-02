import { describe, expect, it } from '@jest/globals';
import { sql, SQL } from 'drizzle-orm';
import { PgDialect, getTableConfig, type PgTable } from 'drizzle-orm/pg-core';
import * as fs from 'fs';
import * as path from 'path';

import {
  BOT_IDENTITY_PURGE_MALFORMED_ERROR,
  claimDueBotIdentityLinkPurges,
  claimDueInviteEmails,
  claimDueKFactoryOrganizationErasures,
  claimDueWebhookTriggerErasures,
  EXTERNAL_SIDE_EFFECT_OUTBOX_PURGE_LIMIT,
  INVITE_EMAIL_OUTBOX_STALE_SENDING_WINDOW_MS,
  KFACTORY_ORGANIZATION_ERASURE_MALFORMED_ERROR,
  purgeExpiredExternalSideEffectOutbox,
  rearmFailedBotIdentityLinkPurges,
  rearmFailedKFactoryOrganizationErasures,
  rearmFailedWebhookTriggerErasures,
  reclaimStaleBotIdentityLinkPurges,
  reclaimStaleInviteEmails,
  reclaimStaleKFactoryOrganizationErasures,
  reclaimStaleWebhookTriggerErasures,
  releaseKFactoryOrganizationErasureClaim,
  saveKFactoryOrganizationErasureCursor,
  WEBHOOK_TRIGGER_ERASURE_MALFORMED_ERROR,
  type SideEffectOutboxDatabase,
} from './external-side-effect-outbox';
import * as schema from './schema';

type ReclaimCase = {
  name: string;
  operation: schema.ExternalSideEffectOutboxOperation;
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
    expect(recorded.table).toBe(schema.external_side_effect_outbox);
    expect(recorded.setValues).toMatchObject({ status: 'sending' });

    const whereSql = recorded.whereSql;
    const whereParams = recorded.whereParams;
    if (!whereSql || !whereParams) throw new Error('expected claim update predicate');

    expect(whereSql).toContain(`"external_side_effect_outbox"."status" = 'pending'`);
    expect(whereSql).toContain(
      `"external_side_effect_outbox"."operation" = 'send_org_invite_email'`
    );
    expect(whereSql).toContain(
      `coalesce("external_side_effect_outbox"."next_attempt_at", '-infinity'::timestamptz) <= now()`
    );
    expect(whereSql).toContain(
      `ORDER BY coalesce("external_side_effect_outbox"."next_attempt_at", '-infinity'::timestamptz) ASC, "external_side_effect_outbox"."created_at" ASC, "external_side_effect_outbox"."id" ASC`
    );
    expect(whereSql).toContain('LIMIT $1');
    expect(whereSql).toContain('FOR UPDATE SKIP LOCKED');
    expect(whereParams).toEqual([25]);

    expect(recorded.subqueryTable).toBe(schema.organization_invitations);
    const subquerySql = recorded.subquerySql;
    if (!subquerySql) throw new Error('expected live invitation fence');
    expect(subquerySql).toContain(`"organization_invitations"."accepted_at" is null`);
    expect(subquerySql).toContain(`"organization_invitations"."expires_at" > now()`);
    expect(recorded.subqueryParams).toEqual([]);
  });
});

describe('claim due erasure rows', () => {
  const erasureCases = [
    ['bot identity link purge', 'purge_bot_identity_links', claimDueBotIdentityLinkPurges],
    ['webhook trigger erasure', 'purge_webhook_triggers', claimDueWebhookTriggerErasures],
    [
      'KFactory organization erasure',
      'purge_kfactory_organization',
      claimDueKFactoryOrganizationErasures,
    ],
  ] as const;

  for (const [name, operation, claim] of erasureCases) {
    it(`uses the pending-due predicate and order for ${name}`, async () => {
      const { db, recorded } = recordingClaimDatabase([]);

      await claim(db, 10);

      const whereSql = recorded.whereSql;
      const whereParams = recorded.whereParams;
      if (!whereSql || !whereParams) throw new Error('expected erasure claim predicate');

      expect(whereSql).toContain(`"external_side_effect_outbox"."status" = 'pending'`);
      expect(whereSql).toContain(`"external_side_effect_outbox"."operation" = $1`);
      expect(whereSql).toContain(
        `coalesce("external_side_effect_outbox"."next_attempt_at", '-infinity'::timestamptz) <= now()`
      );
      expect(whereSql).toContain(
        `ORDER BY coalesce("external_side_effect_outbox"."next_attempt_at", '-infinity'::timestamptz) ASC, "external_side_effect_outbox"."created_at" ASC, "external_side_effect_outbox"."id" ASC`
      );
      expect(whereSql).toContain('LIMIT $2');
      expect(whereSql).toContain('FOR UPDATE SKIP LOCKED');
      expect(whereParams).toEqual([operation, 10]);
    });
  }
});

describe('KFactory organization erasure cursor persistence', () => {
  it('saves the cursor atomically under the operation and claim fence', async () => {
    const returned = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        status: 'sending',
      },
    ];
    const { db, recorded } = recordingReclaimDatabase(returned);
    const dialect = new PgDialect();
    const cursor = 'content|2026-01-01T00:00:00.000001Z|row-1';

    const result = await saveKFactoryOrganizationErasureCursor(db, {
      id: '00000000-0000-4000-8000-000000000001',
      claimedAt: '2026-12-27T17:00:00.000Z',
      cursor,
    });

    expect(result).toEqual(returned[0]);
    expect(recorded.returningCalls).toBe(1);
    expect(recorded.table).toBe(schema.external_side_effect_outbox);
    const payload = recorded.setValues?.payload;
    if (!(payload instanceof SQL)) throw new Error('expected compiled payload update');
    const payloadQuery = dialect.sqlToQuery(payload);
    expect(payloadQuery.sql).toContain(
      `jsonb_build_object('organizationId', "external_side_effect_outbox"."payload"->>'organizationId', 'cursor', $1::text)`
    );
    expect(payloadQuery.params).toEqual([cursor]);

    const whereSql = recorded.whereSql;
    const whereParams = recorded.whereParams;
    if (!whereSql || !whereParams) throw new Error('expected cursor save predicate');
    expect(whereSql).toContain(`"external_side_effect_outbox"."operation" = $1`);
    expect(whereSql).toContain(`"external_side_effect_outbox"."id" = $2`);
    expect(whereSql).toContain(`"external_side_effect_outbox"."status" = $3`);
    expect(whereSql).toContain(`"external_side_effect_outbox"."claimed_at" = $4`);
    expect(whereParams).toEqual([
      'purge_kfactory_organization',
      '00000000-0000-4000-8000-000000000001',
      'sending',
      '2026-12-27T17:00:00.000Z',
    ]);
  });

  it('clears the cursor with JSONB key removal when saving null', async () => {
    const { db, recorded } = recordingReclaimDatabase([]);
    const dialect = new PgDialect();

    await saveKFactoryOrganizationErasureCursor(db, {
      id: '00000000-0000-4000-8000-000000000001',
      claimedAt: '2026-12-27T17:00:00.000Z',
      cursor: null,
    });

    const payload = recorded.setValues?.payload;
    if (!(payload instanceof SQL)) throw new Error('expected compiled payload update');
    const payloadQuery = dialect.sqlToQuery(payload);
    expect(payloadQuery.sql).toBe(`"external_side_effect_outbox"."payload" - 'cursor'`);
    expect(payloadQuery.params).toEqual([]);
  });

  it('releases with a cursor atomically and keeps the cursorless release unchanged', async () => {
    for (const cursor of ['content|2026-01-01T00:00:00.000001Z|row-1', null] as const) {
      const { db, recorded } = recordingReclaimDatabase([]);
      const dialect = new PgDialect();

      await releaseKFactoryOrganizationErasureClaim(db, {
        id: '00000000-0000-4000-8000-000000000001',
        claimedAt: '2026-12-27T17:00:00.000Z',
        cursor,
      });

      expect(recorded.setValues).toMatchObject({
        status: 'pending',
        claimed_at: null,
      });
      const payload = recorded.setValues?.payload;
      if (!(payload instanceof SQL)) throw new Error('expected compiled payload update');
      const payloadQuery = dialect.sqlToQuery(payload);
      if (cursor === null) {
        expect(payloadQuery.sql).toBe(`"external_side_effect_outbox"."payload" - 'cursor'`);
        expect(payloadQuery.params).toEqual([]);
      } else {
        expect(payloadQuery.sql).toContain(`'cursor', $1::text`);
        expect(payloadQuery.params).toEqual([cursor]);
      }
      const whereSql = recorded.whereSql;
      const whereParams = recorded.whereParams;
      if (!whereSql || !whereParams) throw new Error('expected release predicate');
      expect(whereSql).toContain(`"external_side_effect_outbox"."operation" = $1`);
      expect(whereSql).toContain(`"external_side_effect_outbox"."id" = $2`);
      expect(whereSql).toContain(`"external_side_effect_outbox"."status" = $3`);
      expect(whereSql).toContain(`"external_side_effect_outbox"."claimed_at" = $4`);
      expect(whereParams).toEqual([
        'purge_kfactory_organization',
        '00000000-0000-4000-8000-000000000001',
        'sending',
        '2026-12-27T17:00:00.000Z',
      ]);
    }

    const { db, recorded } = recordingReclaimDatabase([]);
    await releaseKFactoryOrganizationErasureClaim(db, {
      id: '00000000-0000-4000-8000-000000000001',
      claimedAt: '2026-12-27T17:00:00.000Z',
    });
    expect(recorded.setValues).toEqual({
      status: 'pending',
      next_attempt_at: expect.anything(),
      claimed_at: null,
    });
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
      expect(recorded.table).toBe(schema.external_side_effect_outbox);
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

type WhereQuery = { sql: string; params: unknown[] };

function indexDefinitions(table: PgTable) {
  const config = getTableConfig(table);
  const dialect = new PgDialect();
  return new Map(
    config.indexes.map(index => {
      const where = index.config.where;
      return [
        index.config.name,
        {
          columns: index.config.columns.map(column => {
            const name = (column as { name?: unknown }).name;
            return typeof name === 'string' ? name : dialect.sqlToQuery(column as SQL).sql;
          }),
          unique: index.config.unique,
          concurrently: index.config.concurrently,
          where: where ? (dialect.sqlToQuery(where) as WhereQuery) : null,
        },
      ];
    })
  );
}

function recordingPurgeDatabase(counts: { delivered: number; failed: number; pending: number }) {
  const dialect = new PgDialect();
  const deletes: { table?: unknown; where: WhereQuery }[] = [];
  const queue = [counts.delivered, counts.failed, counts.pending];
  let rowIndex = 0;

  const db = {
    delete: (table: unknown) => {
      const record: { table?: unknown; where: WhereQuery } = {
        table,
        where: { sql: '', params: [] },
      };
      deletes.push(record);
      return {
        where: (condition: SQL) => {
          record.where = dialect.sqlToQuery(condition);
          return {
            returning: () => {
              const count = queue[rowIndex++] ?? 0;
              return Promise.resolve(
                Array.from({ length: count }, (_, index) => ({
                  id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
                }))
              );
            },
          };
        },
      };
    },
  } as unknown as SideEffectOutboxDatabase;

  return { db, deletes };
}

function normalizedSql(query: WhereQuery): string {
  return query.sql.replace(/\s+/g, ' ').trim();
}

describe('external side-effect outbox partial indexes and retention', () => {
  it('declares the concurrent partial claim and retention indexes in the schema', () => {
    const indexes = indexDefinitions(schema.external_side_effect_outbox);

    expect(indexes.get('IDX_external_side_effect_outbox_pending_claim')).toEqual({
      columns: ['operation', 'created_at', 'id'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"external_side_effect_outbox"."status" = 'pending'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_external_side_effect_outbox_pending_due')).toEqual({
      columns: [
        'operation',
        `coalesce("external_side_effect_outbox"."next_attempt_at", '-infinity'::timestamptz)`,
        'created_at',
        'id',
      ],
      unique: false,
      concurrently: true,
      where: {
        sql: `"external_side_effect_outbox"."status" = 'pending'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_external_side_effect_outbox_delivered_purge')).toEqual({
      columns: ['delivered_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"external_side_effect_outbox"."status" = 'delivered'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_external_side_effect_outbox_failed_purge')).toEqual({
      columns: ['created_at'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"external_side_effect_outbox"."status" = 'failed'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_external_side_effect_outbox_failed_operation')).toEqual({
      columns: ['operation'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"external_side_effect_outbox"."status" = 'failed'`,
        params: [],
      },
    });
    expect(indexes.get('IDX_external_side_effect_outbox_invite_terminal_cleanup')).toEqual({
      columns: ['created_at', 'id'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"external_side_effect_outbox"."operation" = 'send_org_invite_email' AND "external_side_effect_outbox"."status" IN ('delivered', 'failed')`,
        params: [],
      },
    });
    expect(indexes.get('IDX_external_side_effect_outbox_invite_terminal_redact')).toEqual({
      columns: ['created_at', 'id'],
      unique: false,
      concurrently: true,
      where: {
        sql: `"external_side_effect_outbox"."operation" = 'send_org_invite_email' AND "external_side_effect_outbox"."status" IN ('delivered', 'failed') AND (coalesce("external_side_effect_outbox"."payload"->>'redacted', 'false') <> 'true' OR "external_side_effect_outbox"."last_error" IS NOT NULL)`,
        params: [],
      },
    });
  });

  it('covers every failed re-arm predicate with the operation-scoped partial index', async () => {
    const rearmCases = [
      [
        'bot identity link purge',
        rearmFailedBotIdentityLinkPurges,
        BOT_IDENTITY_PURGE_MALFORMED_ERROR,
      ],
      [
        'webhook trigger erasure',
        rearmFailedWebhookTriggerErasures,
        WEBHOOK_TRIGGER_ERASURE_MALFORMED_ERROR,
      ],
      [
        'KFactory organization erasure',
        rearmFailedKFactoryOrganizationErasures,
        KFACTORY_ORGANIZATION_ERASURE_MALFORMED_ERROR,
      ],
    ] as const;
    const index = indexDefinitions(schema.external_side_effect_outbox).get(
      'IDX_external_side_effect_outbox_failed_operation'
    );
    if (!index) throw new Error('missing failed-operation partial index');
    expect(index.columns).toEqual(['operation']);
    expect(index.where).toEqual({
      sql: `"external_side_effect_outbox"."status" = 'failed'`,
      params: [],
    });

    for (const [name, rearm, malformedError] of rearmCases) {
      const { db, recorded } = recordingReclaimDatabase([]);
      await rearm(db);
      const whereSql = recorded.whereSql;
      const whereParams = recorded.whereParams;
      if (!whereSql || !whereParams) throw new Error(`expected re-arm predicate for ${name}`);
      expect(whereSql).toMatch(/"external_side_effect_outbox"\."status" = \$\d+/);
      expect(whereSql).toMatch(/"external_side_effect_outbox"\."operation" = \$\d+/);
      expect(whereParams.slice(0, 2)).toEqual(['failed', expect.stringMatching(/^purge_/)]);
      expect(whereParams.slice(2)).toContain(malformedError);
    }
  });

  it('keeps the existing outbox indexes unchanged', () => {
    const indexes = indexDefinitions(schema.external_side_effect_outbox);

    expect(indexes.get('UQ_external_side_effect_outbox_invitation_id')).toEqual({
      columns: ['invitation_id'],
      unique: true,
      concurrently: undefined,
      where: null,
    });
    expect(indexes.get('IDX_external_side_effect_outbox_status_next_attempt_at')).toEqual({
      columns: ['status', 'next_attempt_at'],
      unique: false,
      concurrently: undefined,
      where: null,
    });
  });

  it('records the outbox indexes in the latest migration snapshot', () => {
    const migrationsDir = path.join(__dirname, 'migrations');
    const journal = JSON.parse(
      fs.readFileSync(path.join(migrationsDir, 'meta', '_journal.json'), 'utf-8')
    ) as {
      entries: { idx: number; tag: string }[];
    };
    const latest = journal.entries.at(-1);
    if (!latest) throw new Error('journal is empty');
    const snapshot = JSON.parse(
      fs.readFileSync(
        path.join(migrationsDir, 'meta', `${latest.tag.split('_')[0]}_snapshot.json`),
        'utf-8'
      )
    ) as {
      id: string;
      prevId: string;
      tables: Record<string, { indexes: Record<string, unknown> }>;
    };

    expect(snapshot.prevId).not.toBe(snapshot.id);
    expect(
      Object.keys(snapshot.tables['public.external_side_effect_outbox']?.indexes ?? {})
    ).toEqual(
      expect.arrayContaining([
        'UQ_external_side_effect_outbox_invitation_id',
        'IDX_external_side_effect_outbox_status_next_attempt_at',
        'IDX_external_side_effect_outbox_pending_claim',
        'IDX_external_side_effect_outbox_pending_due',
        'IDX_external_side_effect_outbox_delivered_purge',
        'IDX_external_side_effect_outbox_failed_purge',
        'IDX_external_side_effect_outbox_failed_operation',
        'IDX_external_side_effect_outbox_invite_terminal_cleanup',
        'IDX_external_side_effect_outbox_invite_terminal_redact',
      ])
    );
  });

  it('purges bounded delivered, failed, and stale pending rows with skip-locked scans', async () => {
    const { db, deletes } = recordingPurgeDatabase({ delivered: 4, failed: 3, pending: 2 });

    await expect(purgeExpiredExternalSideEffectOutbox(db, 75)).resolves.toEqual({
      delivered: 4,
      failed: 3,
      pending: 2,
    });

    expect(deletes).toHaveLength(3);
    for (const entry of deletes) {
      expect(entry.table).toBe(schema.external_side_effect_outbox);
      expect(entry.where.sql).toContain('FOR UPDATE SKIP LOCKED');
      expect(entry.where.sql).toMatch(/LIMIT \$\d+/);
      expect(entry.where.params).toContain(75);
      expect(entry.where.sql).toContain('"organization_invitations"."expires_at" > now()');
      expect(entry.where.sql).toContain('"organization_invitations"."accepted_at" IS NULL');
    }

    const [delivered, failed, pending] = deletes;
    if (!delivered || !failed || !pending) throw new Error('expected three purge statements');

    const liveInvitationFence =
      'EXISTS ( SELECT 1 FROM "organization_invitations" WHERE "organization_invitations"."id" = "external_side_effect_outbox"."invitation_id" AND "organization_invitations"."accepted_at" IS NULL AND "organization_invitations"."expires_at" > now() )';

    const deliveredSql = normalizedSql(delivered.where);
    expect(deliveredSql).toContain(`"external_side_effect_outbox"."status" = 'delivered'`);
    expect(deliveredSql).toContain(
      `"external_side_effect_outbox"."operation" <> 'send_org_invite_email' OR NOT ${liveInvitationFence}`
    );
    expect(deliveredSql).toContain(
      `"external_side_effect_outbox"."delivered_at" < now() - make_interval(days => $`
    );
    expect(deliveredSql).toContain(
      `ORDER BY "external_side_effect_outbox"."delivered_at" ASC, "external_side_effect_outbox"."id" ASC`
    );
    expect(delivered.where.params).toEqual([7, 75]);

    const failedSql = normalizedSql(failed.where);
    expect(failedSql).toContain(`"external_side_effect_outbox"."status" = 'failed'`);
    expect(failedSql).toContain(
      `"external_side_effect_outbox"."created_at" < now() - make_interval(days => $`
    );
    expect(failedSql).toContain(
      `"external_side_effect_outbox"."operation" = 'send_org_invite_email' AND NOT ${liveInvitationFence}`
    );
    expect(failedSql).toContain(
      `"external_side_effect_outbox"."operation" = 'purge_bot_identity_links' AND "external_side_effect_outbox"."last_error" = '${BOT_IDENTITY_PURGE_MALFORMED_ERROR}'`
    );
    expect(failedSql).toContain(
      `"external_side_effect_outbox"."operation" = 'purge_webhook_triggers' AND "external_side_effect_outbox"."last_error" = '${WEBHOOK_TRIGGER_ERASURE_MALFORMED_ERROR}'`
    );
    expect(failedSql).toContain(
      `"external_side_effect_outbox"."operation" = 'purge_kfactory_organization' AND "external_side_effect_outbox"."last_error" = '${KFACTORY_ORGANIZATION_ERASURE_MALFORMED_ERROR}'`
    );
    expect(failedSql).toContain(
      `ORDER BY "external_side_effect_outbox"."created_at" ASC, "external_side_effect_outbox"."id" ASC`
    );
    expect(failed.where.params).toEqual([30, 75]);

    const pendingSql = normalizedSql(pending.where);
    expect(pendingSql).toContain(`"external_side_effect_outbox"."status" = 'pending'`);
    expect(pendingSql).toContain(
      `"external_side_effect_outbox"."operation" = 'send_org_invite_email' AND "external_side_effect_outbox"."created_at" < now() - make_interval(days => $1) AND NOT ${liveInvitationFence}`
    );
    expect(pendingSql).toContain(
      `ORDER BY "external_side_effect_outbox"."created_at" ASC, "external_side_effect_outbox"."id" ASC`
    );
    expect(pending.where.params).toEqual([30, 75]);
  });

  it('purges with the configured default limit when no limit is provided', async () => {
    const { db, deletes } = recordingPurgeDatabase({ delivered: 2, failed: 1, pending: 3 });

    await expect(purgeExpiredExternalSideEffectOutbox(db)).resolves.toEqual({
      delivered: 2,
      failed: 1,
      pending: 3,
    });

    expect(deletes).toHaveLength(3);
    for (const entry of deletes) {
      expect(entry.table).toBe(schema.external_side_effect_outbox);
      expect(entry.where.params).toContain(EXTERNAL_SIDE_EFFECT_OUTBOX_PURGE_LIMIT);
    }
  });

  it('clamps the purge limit to the configured maximum and skips non-positive or invalid limits', async () => {
    const high = recordingPurgeDatabase({ delivered: 1, failed: 1, pending: 1 });
    await purgeExpiredExternalSideEffectOutbox(
      high.db,
      EXTERNAL_SIDE_EFFECT_OUTBOX_PURGE_LIMIT * 10
    );
    expect(high.deletes).toHaveLength(3);
    for (const entry of high.deletes) {
      expect(entry.where.params).toContain(EXTERNAL_SIDE_EFFECT_OUTBOX_PURGE_LIMIT);
    }

    for (const invalidLimit of [0, -5, Number.NaN]) {
      const idle = recordingPurgeDatabase({ delivered: 0, failed: 0, pending: 0 });
      await expect(purgeExpiredExternalSideEffectOutbox(idle.db, invalidLimit)).resolves.toEqual({
        delivered: 0,
        failed: 0,
        pending: 0,
      });
      expect(idle.deletes).toHaveLength(0);
    }
  });
});
