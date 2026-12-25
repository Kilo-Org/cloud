jest.mock('@kilocode/web-shared/lib/organizations/organization-usage', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/organizations/organization-usage'
  ),
  scheduleOrganizationLowBalanceAlert: jest.fn(),
  scheduleOrganizationUsageAutoTopUp: jest.fn(),
}));

import { describe, expect, it } from '@jest/globals';
import { randomUUID } from 'crypto';
import { and, eq, sql } from 'drizzle-orm';
import {
  enkrypt_usage_decision,
  enkrypt_usage_detector,
  enkrypt_usage_guardrail,
  enkrypt_usage_v2,
  kilocode_users,
  organization_memberships,
  organization_user_usage,
  organizations,
  usage_model,
  usage_project,
  usage_session,
} from '@kilocode/db/schema';
import type { EnkryptDetectorId } from '@kilocode/db/schema-types';
import type { EnkryptUsageWrite } from '@kilocode/usage-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import * as organizationUsageScheduling from '@kilocode/web-shared/lib/organizations/organization-usage';
import {
  enkryptLedgerRows,
  enkryptUsageRecordForNewOrganization,
  organizationMicrodollarsUsed,
} from '@kilocode/web-shared/tests/helpers/enkrypt-usage.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  enkryptCreditsToMicrodollars,
  MICRODOLLARS_PER_ENKRYPT_CREDIT,
  recordEnkryptUsage,
  recordEnkryptUsageBatch,
  recordEnkryptUsageBatchLocally,
  recordEnkryptUsageLocally,
  type EnkryptUsageRecord,
} from './usage';

async function organizationBalance(organizationId: string) {
  const [row] = await db
    .select({
      microdollarsUsed: organizations.microdollars_used,
      microdollarsBalance: organizations.microdollars_balance,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  return row;
}

/** The ledger rows of an organization, with the lookups they reference resolved. */
async function ledger(organizationId: string) {
  return db
    .select({
      kilo_user_id: kilocode_users.id,
      session_numeric_id: enkrypt_usage_v2.session_numeric_id,
      session_id: usage_session.session_id,
      microdollar_usage_id: enkrypt_usage_v2.microdollar_usage_id,
      requested_model_id: enkrypt_usage_v2.requested_model_id,
      requested_model: usage_model.usage_model,
      project_id: enkrypt_usage_v2.project_id,
      project: usage_project.usage_project,
      decision: enkrypt_usage_decision.decision,
      guardrail: enkrypt_usage_guardrail.guardrail,
      enkrypt_credits_cost: enkrypt_usage_v2.enkrypt_credits_cost,
      charged_microdollars: enkrypt_usage_v2.charged_microdollars,
      latency_ms: enkrypt_usage_v2.latency_ms,
      scanned_characters: enkrypt_usage_v2.scanned_characters,
      fired_detector_ids: enkrypt_usage_v2.fired_detector_ids,
    })
    .from(enkrypt_usage_v2)
    .innerJoin(
      organizations,
      eq(organizations.organization_numeric_id, enkrypt_usage_v2.organization_numeric_id)
    )
    .innerJoin(kilocode_users, eq(kilocode_users.user_numeric_id, enkrypt_usage_v2.user_numeric_id))
    .innerJoin(
      enkrypt_usage_decision,
      eq(enkrypt_usage_decision.decision_id, enkrypt_usage_v2.decision_id)
    )
    .innerJoin(
      enkrypt_usage_guardrail,
      eq(enkrypt_usage_guardrail.guardrail_id, enkrypt_usage_v2.guardrail_id)
    )
    .leftJoin(usage_model, eq(usage_model.usage_model_id, enkrypt_usage_v2.requested_model_id))
    .leftJoin(usage_project, eq(usage_project.usage_project_id, enkrypt_usage_v2.project_id))
    .leftJoin(
      usage_session,
      eq(usage_session.session_numeric_id, enkrypt_usage_v2.session_numeric_id)
    )
    .where(eq(organizations.id, organizationId));
}

async function firedDetectors(organizationId: string) {
  const rows = await ledger(organizationId);
  const lookup = await db.select().from(enkrypt_usage_detector);
  const detectorById = new Map(lookup.map(row => [row.detector_id, row.detector]));
  return rows.map(row => row.fired_detector_ids?.map(id => detectorById.get(id)) ?? null);
}

function writeFor(
  usageRecord: Omit<EnkryptUsageRecord, 'requestedModel'> & { requestedModel?: string }
): EnkryptUsageWrite {
  return {
    ...usageRecord,
    guardrail: 'input',
    id: randomUUID(),
    occurredAt: new Date().toISOString(),
  };
}

describe('enkryptCreditsToMicrodollars', () => {
  it.each([
    [null, 0],
    [0, 0],
    [-1, 0],
    [Number.NaN, 0],
    [7, 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT],
  ])('converts %p credits to %p microdollars', (credits, microdollars) => {
    expect(enkryptCreditsToMicrodollars(credits)).toBe(microdollars);
  });
});

describe('recordEnkryptUsage', () => {
  it('writes a ledger row and debits the organization and member usage', async () => {
    const microdollarUsageId = randomUUID();
    const usageRecord = await enkryptUsageRecordForNewOrganization({ microdollarUsageId });
    const { organizationId } = usageRecord;
    await recordEnkryptUsage(usageRecord);

    const rows = await ledger(organizationId);
    expect(rows).toEqual([
      {
        kilo_user_id: usageRecord.kiloUserId,
        session_numeric_id: expect.any(Number),
        session_id: 'ses_guardrail',
        microdollar_usage_id: microdollarUsageId,
        requested_model_id: expect.any(Number),
        requested_model: 'anthropic/claude-sonnet-4.5',
        project_id: expect.any(Number),
        project: 'https://github.com/Kilo-Org/guardrail-test.git',
        decision: 'blocked',
        guardrail: 'input',
        enkrypt_credits_cost: 7,
        charged_microdollars: 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
        latency_ms: 212,
        scanned_characters: 2_400,
        fired_detector_ids: null,
      },
    ]);
    expect(rows[0].session_numeric_id).toBeGreaterThan(0);
    expect(rows[0].requested_model_id).toBeGreaterThan(0);
    expect(rows[0].project_id).toBeGreaterThan(0);
    expect(await organizationBalance(organizationId)).toEqual({
      microdollarsUsed: 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
      microdollarsBalance: 10_000_000 - 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
    });
    const [memberUsage] = await db
      .select({ microdollarUsage: organization_user_usage.microdollar_usage })
      .from(organization_user_usage)
      .where(eq(organization_user_usage.organization_id, organizationId));
    expect(memberUsage?.microdollarUsage).toBe(7 * MICRODOLLARS_PER_ENKRYPT_CREDIT);
  });

  it('records an output guardrail call as such and debits it like an input call', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({ guardrail: 'output' });
    const { organizationId } = usageRecord;
    await recordEnkryptUsage(usageRecord);

    const rows = await ledger(organizationId);
    expect(rows.map(row => row.guardrail)).toEqual(['output']);
    expect(await organizationBalance(organizationId)).toEqual({
      microdollarsUsed: 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
      microdollarsBalance: 10_000_000 - 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
    });
  });

  it.each<[string, EnkryptUsageRecord['detectorsFired'], string[] | null]>([
    ['a log-only detection', ['pii', 'toxicity'], ['pii', 'toxicity']],
    ['detectors in any order', ['toxicity', 'pii'], ['toxicity', 'pii']],
    ['no detection', [], null],
    ['an omitted detection', undefined, null],
  ])('records the detectors that fired for %s', async (_name, detectorsFired, stored) => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      decision: 'allowed',
      detectorsFired,
    });
    await recordEnkryptUsage(usageRecord);

    expect(await firedDetectors(usageRecord.organizationId)).toEqual([stored]);
  });

  it('creates and reuses lookup values for concurrent usage records without losing a debit', async () => {
    const microdollarUsageId = randomUUID();
    const requestedModel = `test-model-${randomUUID()}`;
    const projectId = `test-project-${randomUUID()}`;
    const sessionId = `test-session-${randomUUID()}`;
    const decision = `test-decision-${randomUUID()}` as EnkryptUsageRecord['decision'];
    const detector = `test-detector-${randomUUID()}` as EnkryptDetectorId;
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      requestedModel,
      projectId,
      sessionId,
      decision,
      microdollarUsageId,
      detectorsFired: [detector, 'pii'],
    });
    const { organizationId } = usageRecord;

    await Promise.all(Array.from({ length: 5 }, () => recordEnkryptUsage(usageRecord)));

    const models = await db
      .select()
      .from(usage_model)
      .where(eq(usage_model.usage_model, requestedModel));
    const projects = await db
      .select()
      .from(usage_project)
      .where(eq(usage_project.usage_project, projectId));
    const sessions = await db
      .select()
      .from(usage_session)
      .where(eq(usage_session.session_id, sessionId));
    const decisions = await db
      .select()
      .from(enkrypt_usage_decision)
      .where(eq(enkrypt_usage_decision.decision, decision));
    expect(models).toHaveLength(1);
    expect(projects).toHaveLength(1);
    expect(sessions).toHaveLength(1);
    expect(decisions).toHaveLength(1);
    expect(
      await db
        .select()
        .from(enkrypt_usage_detector)
        .where(eq(enkrypt_usage_detector.detector, detector))
    ).toHaveLength(1);
    expect(await firedDetectors(organizationId)).toEqual(
      Array.from({ length: 5 }, () => [detector, 'pii'])
    );
    const rows = await ledger(organizationId);
    expect(rows).toHaveLength(5);
    expect(rows).toEqual(
      Array.from({ length: 5 }, () =>
        expect.objectContaining({
          requested_model_id: models[0].usage_model_id,
          project_id: projects[0].usage_project_id,
          session_numeric_id: sessions[0].session_numeric_id,
          decision,
          microdollar_usage_id: microdollarUsageId,
        })
      )
    );
    expect(await organizationBalance(organizationId)).toEqual({
      microdollarsUsed: 5 * 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
      microdollarsBalance: 10_000_000 - 5 * 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
    });
  });

  it('resolves the warm numeric ids and dictionary lookups in one database statement', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    const write = writeFor(usageRecord);
    // The first write populates the dictionaries, so the counted write is warm.
    await recordEnkryptUsageLocally(write);

    const transaction = db.transaction.bind(db);
    const dictionaryReads: string[] = [];
    const countingTransaction = jest.spyOn(db, 'transaction').mockImplementationOnce(callback =>
      transaction(async tx => {
        const session = (
          tx as unknown as {
            session: { prepareQuery: (query: { sql: string }) => unknown };
          }
        ).session;
        const prepareQuery = session.prepareQuery.bind(session);
        const countingPrepare = jest
          .spyOn(session, 'prepareQuery')
          .mockImplementation((query: { sql: string }, ...rest: unknown[]) => {
            const statement = query.sql.replace(/\s+/g, ' ');
            if (
              statement.includes('from "organizations"') ||
              statement.includes('from "kilocode_users"') ||
              statement.includes('from "enkrypt_usage_decision"') ||
              statement.includes('from "enkrypt_usage_guardrail"') ||
              statement.includes('from "usage_model"') ||
              statement.includes('from "usage_project"') ||
              statement.includes('from "usage_session"')
            ) {
              dictionaryReads.push(statement);
            }
            return (prepareQuery as (...args: unknown[]) => unknown)(query, ...rest);
          });
        try {
          return await callback(tx);
        } finally {
          countingPrepare.mockRestore();
        }
      })
    );

    try {
      await recordEnkryptUsageLocally({
        ...write,
        id: randomUUID(),
        occurredAt: new Date().toISOString(),
      });
    } finally {
      countingTransaction.mockRestore();
    }

    expect(dictionaryReads).toHaveLength(1);
    for (const table of [
      'organizations',
      'kilocode_users',
      'enkrypt_usage_decision',
      'enkrypt_usage_guardrail',
      'usage_model',
      'usage_project',
      'usage_session',
    ]) {
      expect(dictionaryReads[0]).toContain(`"${table}"`);
    }

    // Both writes resolve the same dictionary ids.
    const [model] = await db
      .select()
      .from(usage_model)
      .where(eq(usage_model.usage_model, usageRecord.requestedModel));
    const [project] = await db
      .select()
      .from(usage_project)
      .where(eq(usage_project.usage_project, usageRecord.projectId ?? ''));
    const [session] = await db
      .select()
      .from(usage_session)
      .where(eq(usage_session.session_id, usageRecord.sessionId ?? ''));
    const [decision] = await db
      .select()
      .from(enkrypt_usage_decision)
      .where(eq(enkrypt_usage_decision.decision, usageRecord.decision));
    const [guardrail] = await db
      .select()
      .from(enkrypt_usage_guardrail)
      .where(eq(enkrypt_usage_guardrail.guardrail, 'input'));
    const rows = await ledger(usageRecord.organizationId);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.requested_model_id).toBe(model.usage_model_id);
      expect(row.project_id).toBe(project.usage_project_id);
      expect(row.session_numeric_id).toBe(session.session_numeric_id);
      expect(row.decision).toBe(decision.decision);
      expect(row.guardrail).toBe(guardrail.guardrail);
    }
  });

  it('resolves newly seen dictionary values with inserts and no extra dictionary selects', async () => {
    const requestedModel = `test-model-${randomUUID()}`;
    const projectId = `test-project-${randomUUID()}`;
    const sessionId = `test-session-${randomUUID()}`;
    const decision = `test-decision-${randomUUID()}` as EnkryptUsageRecord['decision'];
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      requestedModel,
      projectId,
      sessionId,
      decision,
    });
    const statements: string[] = [];
    const transaction = db.transaction.bind(db);
    const countingTransaction = jest.spyOn(db, 'transaction').mockImplementationOnce(callback =>
      transaction(async tx => {
        const session = (
          tx as unknown as {
            session: { prepareQuery: (query: { sql: string }) => unknown };
          }
        ).session;
        const prepareQuery = session.prepareQuery.bind(session);
        const countingPrepare = jest
          .spyOn(session, 'prepareQuery')
          .mockImplementation((query: { sql: string }, ...rest: unknown[]) => {
            statements.push(query.sql.replace(/\s+/g, ' ').trim());
            return (prepareQuery as (...args: unknown[]) => unknown)(query, ...rest);
          });
        try {
          return await callback(tx);
        } finally {
          countingPrepare.mockRestore();
        }
      })
    );

    try {
      await recordEnkryptUsageLocally(writeFor(usageRecord));
    } finally {
      countingTransaction.mockRestore();
    }

    const selectsFor = (table: string) =>
      statements.filter(
        statement => statement.startsWith('select ') && statement.includes(`from "${table}"`)
      );
    for (const table of [
      'enkrypt_usage_decision',
      'usage_model',
      'usage_project',
      'usage_session',
    ]) {
      expect(selectsFor(table)).toHaveLength(1);
      const inserts = statements.filter(
        statement => statement.startsWith('insert into') && statement.includes(`"${table}"`)
      );
      expect(inserts).toHaveLength(1);
      expect(inserts[0]).toContain('returning');
    }
  });

  it('resolves newly seen batch dictionary values with inserts and no extra dictionary selects', async () => {
    const requestedModel = `test-model-${randomUUID()}`;
    const projectId = `test-project-${randomUUID()}`;
    const sessionId = `test-session-${randomUUID()}`;
    const decision = `test-decision-${randomUUID()}` as EnkryptUsageRecord['decision'];
    const detector = `test-detector-${randomUUID()}` as EnkryptDetectorId;
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      requestedModel,
      projectId,
      sessionId,
      decision,
      detectorsFired: [detector],
    });
    const statements: string[] = [];
    const transaction = db.transaction.bind(db);
    const countingTransaction = jest.spyOn(db, 'transaction').mockImplementationOnce(callback =>
      transaction(async tx => {
        const session = (
          tx as unknown as {
            session: { prepareQuery: (query: { sql: string }) => unknown };
          }
        ).session;
        const prepareQuery = session.prepareQuery.bind(session);
        const countingPrepare = jest
          .spyOn(session, 'prepareQuery')
          .mockImplementation((query: { sql: string }, ...rest: unknown[]) => {
            statements.push(query.sql.replace(/\s+/g, ' ').trim());
            return (prepareQuery as (...args: unknown[]) => unknown)(query, ...rest);
          });
        try {
          return await callback(tx);
        } finally {
          countingPrepare.mockRestore();
        }
      })
    );

    try {
      expect(await recordEnkryptUsageBatchLocally([writeFor(usageRecord)])).toEqual(['recorded']);
    } finally {
      countingTransaction.mockRestore();
    }

    const selectsFor = (table: string) =>
      statements.filter(
        statement => statement.startsWith('select ') && statement.includes(`from "${table}"`)
      );
    for (const table of [
      'enkrypt_usage_decision',
      'usage_model',
      'usage_project',
      'usage_session',
      'enkrypt_usage_detector',
    ]) {
      expect(selectsFor(table)).toHaveLength(1);
      const inserts = statements.filter(
        statement => statement.startsWith('insert into') && statement.includes(`"${table}"`)
      );
      expect(inserts).toHaveLength(1);
      expect(inserts[0]).toContain('returning');
    }
  });

  it('resolves a warm batch dictionary lookup in one combined statement', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({ detectorsFired: ['pii'] });
    // The first batch populates every dictionary value the counted batch reuses.
    await recordEnkryptUsageBatchLocally([writeFor(usageRecord)]);

    const transaction = db.transaction.bind(db);
    const dictionaryReads: string[] = [];
    const countingTransaction = jest.spyOn(db, 'transaction').mockImplementationOnce(callback =>
      transaction(async tx => {
        const session = (
          tx as unknown as {
            session: { prepareQuery: (query: { sql: string }) => unknown };
          }
        ).session;
        const prepareQuery = session.prepareQuery.bind(session);
        const countingPrepare = jest
          .spyOn(session, 'prepareQuery')
          .mockImplementation((query: { sql: string }, ...rest: unknown[]) => {
            const statement = query.sql.replace(/\s+/g, ' ');
            if (
              [
                'organizations',
                'kilocode_users',
                'enkrypt_usage_decision',
                'enkrypt_usage_guardrail',
                'usage_model',
                'usage_project',
                'usage_session',
                'enkrypt_usage_detector',
              ].some(table => statement.includes(`from "${table}"`))
            ) {
              dictionaryReads.push(statement);
            }
            return (prepareQuery as (...args: unknown[]) => unknown)(query, ...rest);
          });
        try {
          return await callback(tx);
        } finally {
          countingPrepare.mockRestore();
        }
      })
    );

    try {
      expect(
        await recordEnkryptUsageBatchLocally([
          writeFor({ ...usageRecord, microdollarUsageId: randomUUID() }),
        ])
      ).toEqual(['recorded']);
    } finally {
      countingTransaction.mockRestore();
    }

    expect(dictionaryReads).toHaveLength(1);
    expect(dictionaryReads[0]).toContain('union all');
    for (const table of [
      'organizations',
      'kilocode_users',
      'enkrypt_usage_decision',
      'enkrypt_usage_guardrail',
      'usage_model',
      'usage_project',
      'usage_session',
      'enkrypt_usage_detector',
    ]) {
      expect(dictionaryReads[0]).toContain(`"${table}"`);
    }
  });

  it('records one ledger row and one debit for a replayed write', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    const write = writeFor(usageRecord);

    const first = await recordEnkryptUsageLocally(write);
    const second = await recordEnkryptUsageLocally(write);

    expect(first).toBe('recorded');
    expect(second).toBe('duplicate');
    expect(await enkryptLedgerRows(usageRecord.organizationId)).toHaveLength(1);
    expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(
      7 * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  it('normalizes an uppercase organization id for a single write debit and alert', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    const scheduleAlert = jest.mocked(
      organizationUsageScheduling.scheduleOrganizationLowBalanceAlert
    );
    scheduleAlert.mockClear();

    expect(
      await recordEnkryptUsageLocally(
        writeFor({ ...usageRecord, organizationId: usageRecord.organizationId.toUpperCase() })
      )
    ).toBe('recorded');

    expect(scheduleAlert).toHaveBeenCalledTimes(1);
    expect(scheduleAlert).toHaveBeenCalledWith(usageRecord.organizationId, expect.any(Object));
    expect(await enkryptLedgerRows(usageRecord.organizationId)).toHaveLength(1);
    expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(
      7 * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  it('does not block another organization sharing lookups while a debit transaction is held open', async () => {
    const first = await enkryptUsageRecordForNewOrganization();
    const second = await enkryptUsageRecordForNewOrganization();
    await db.insert(enkrypt_usage_decision).values({ decision: 'blocked' }).onConflictDoNothing();

    const debitHeld = Promise.withResolvers<void>();
    const releaseDebit = Promise.withResolvers<void>();
    const deadline = Promise.withResolvers<never>();
    const timeout = setTimeout(
      () => deadline.reject(new Error('Another organization was blocked by the held debit')),
      5_000
    );
    const transaction = db.transaction.bind(db);
    const holdDebit = jest.spyOn(db, 'transaction').mockImplementationOnce(callback =>
      transaction(async tx => {
        const result = await callback(tx);
        debitHeld.resolve();
        await releaseDebit.promise;
        return result;
      })
    );
    const firstUsageRecord = recordEnkryptUsage(first);
    let secondUsageRecord: Promise<void> | undefined;

    try {
      await Promise.race([debitHeld.promise, firstUsageRecord, deadline.promise]);
      secondUsageRecord = recordEnkryptUsage(second);
      await Promise.race([secondUsageRecord, deadline.promise]);

      expect(await organizationBalance(second.organizationId)).toEqual({
        microdollarsUsed: 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
        microdollarsBalance: 10_000_000 - 7 * MICRODOLLARS_PER_ENKRYPT_CREDIT,
      });
      expect(await enkryptLedgerRows(second.organizationId)).toHaveLength(1);
    } finally {
      releaseDebit.resolve();
      clearTimeout(timeout);
      holdDebit.mockRestore();
      await Promise.allSettled([firstUsageRecord, secondUsageRecord]);
    }
    await firstUsageRecord;
  }, 15_000);

  it('records a failed call without debiting the organization', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      decision: 'error',
      creditsCost: null,
    });
    const { organizationId } = usageRecord;

    await recordEnkryptUsage(usageRecord);

    const rows = await ledger(organizationId);
    expect(rows).toEqual([
      expect.objectContaining({
        decision: 'error',
        enkrypt_credits_cost: null,
        charged_microdollars: 0,
        latency_ms: 212,
        fired_detector_ids: null,
      }),
    ]);
    expect(await organizationBalance(organizationId)).toEqual({
      microdollarsUsed: 0,
      microdollarsBalance: 10_000_000,
    });
  });

  it('rolls back lookup values, usage, and financial changes when the transaction fails', async () => {
    const requestedModel = `test-model-${randomUUID()}`;
    const projectId = `test-project-${randomUUID()}`;
    const sessionId = `test-session-${randomUUID()}`;
    const decision = `test-decision-${randomUUID()}` as EnkryptUsageRecord['decision'];
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      requestedModel,
      projectId,
      sessionId,
      decision,
    });
    const { organizationId } = usageRecord;
    const transaction = db.transaction.bind(db);
    const failure = jest.spyOn(db, 'transaction').mockImplementationOnce(callback =>
      transaction(async tx => {
        await callback(tx);
        throw new Error('transaction failed after debit');
      })
    );

    try {
      await expect(recordEnkryptUsage(usageRecord)).rejects.toThrow(
        'transaction failed after debit'
      );
    } finally {
      failure.mockRestore();
    }

    expect(await enkryptLedgerRows(organizationId)).toEqual([]);
    expect(
      await db.select().from(usage_model).where(eq(usage_model.usage_model, requestedModel))
    ).toEqual([]);
    expect(
      await db.select().from(usage_project).where(eq(usage_project.usage_project, projectId))
    ).toEqual([]);
    expect(
      await db.select().from(usage_session).where(eq(usage_session.session_id, sessionId))
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(enkrypt_usage_decision)
        .where(eq(enkrypt_usage_decision.decision, decision))
    ).toEqual([]);
    expect(await organizationBalance(organizationId)).toEqual({
      microdollarsUsed: 0,
      microdollarsBalance: 10_000_000,
    });
    expect(
      await db
        .select()
        .from(organization_user_usage)
        .where(eq(organization_user_usage.organization_id, organizationId))
    ).toEqual([]);
  });

  it('stores null detectors for a write with an empty detector list', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();

    await recordEnkryptUsageLocally({ ...writeFor(usageRecord), detectorsFired: [] });

    expect(await firedDetectors(usageRecord.organizationId)).toEqual([null]);
  });

  it('stores null sizes, latency and credits for a write that has none', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      decision: 'error',
      creditsCost: null,
    });

    await recordEnkryptUsageLocally({
      ...writeFor(usageRecord),
      addedLatencyMs: null,
      scannedCharacters: undefined,
    });

    expect(await ledger(usageRecord.organizationId)).toEqual([
      expect.objectContaining({
        scanned_characters: null,
        latency_ms: null,
        enkrypt_credits_cost: null,
        charged_microdollars: 0,
      }),
    ]);
  });

  it('ignores the obsolete api kind and total characters of a write from an older gateway', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();

    await recordEnkryptUsageLocally({
      ...writeFor(usageRecord),
      apiKind: 'messages',
      totalCharacters: 10_000,
    });

    expect(await ledger(usageRecord.organizationId)).toEqual([
      expect.objectContaining({ scanned_characters: 2_400, latency_ms: 212 }),
    ]);
  });

  it('stores a missing requested model, project and session as null dimensions', async () => {
    const { requestedModel: _requestedModel, ...withoutModel } =
      await enkryptUsageRecordForNewOrganization({ projectId: null, sessionId: null });

    await recordEnkryptUsageLocally(writeFor(withoutModel));

    expect(await ledger(withoutModel.organizationId)).toEqual([
      expect.objectContaining({
        requested_model_id: null,
        requested_model: null,
        project_id: null,
        project: null,
        session_numeric_id: null,
        session_id: null,
      }),
    ]);
  });

  it('stores an empty requested model, project and session as null dimensions', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      requestedModel: '',
      projectId: '',
      sessionId: '',
    });

    await recordEnkryptUsageLocally(writeFor(usageRecord));

    expect(await ledger(usageRecord.organizationId)).toEqual([
      expect.objectContaining({
        requested_model_id: null,
        project_id: null,
        session_numeric_id: null,
      }),
    ]);
  });

  it('stores and reuses the requested model, project and session lookups across writes', async () => {
    const requestedModel = `test-model-${randomUUID()}`;
    const projectId = `test-project-${randomUUID()}`;
    const sessionId = `test-session-${randomUUID()}`;
    const first = await enkryptUsageRecordForNewOrganization({
      requestedModel,
      projectId,
      sessionId,
    });
    const second = await enkryptUsageRecordForNewOrganization({
      requestedModel,
      projectId,
      sessionId,
    });

    await recordEnkryptUsageLocally(writeFor(first));
    await recordEnkryptUsageLocally(writeFor(second));
    await recordEnkryptUsageLocally(writeFor(second));

    const [firstRow] = await ledger(first.organizationId);
    const secondRows = await ledger(second.organizationId);
    expect(firstRow).toEqual(
      expect.objectContaining({
        requested_model: requestedModel,
        project: projectId,
        session_id: sessionId,
      })
    );
    expect(secondRows).toHaveLength(2);
    for (const row of secondRows) {
      expect(row.requested_model_id).toBe(firstRow.requested_model_id);
      expect(row.project_id).toBe(firstRow.project_id);
      expect(row.session_numeric_id).toBe(firstRow.session_numeric_id);
    }
    expect(
      await db.select().from(usage_model).where(eq(usage_model.usage_model, requestedModel))
    ).toHaveLength(1);
    expect(
      await db.select().from(usage_project).where(eq(usage_project.usage_project, projectId))
    ).toHaveLength(1);
    expect(
      await db.select().from(usage_session).where(eq(usage_session.session_id, sessionId))
    ).toHaveLength(1);
  });

  it('keeps distinct session ids apart', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    const otherSessionId = `test-session-${randomUUID()}`;

    await recordEnkryptUsageLocally(writeFor(usageRecord));
    await recordEnkryptUsageLocally(writeFor({ ...usageRecord, sessionId: otherSessionId }));

    const rows = await ledger(usageRecord.organizationId);
    expect(rows.map(row => row.session_id).sort()).toEqual(
      ['ses_guardrail', otherSessionId].sort()
    );
    expect(new Set(rows.map(row => row.session_numeric_id)).size).toBe(2);
  });

  it('truncates an over-long requested model, project and session to the dictionary limits', async () => {
    const suffix = randomUUID();
    const usageRecord = await enkryptUsageRecordForNewOrganization({
      requestedModel: `${'m'.repeat(256)}${suffix}`,
      projectId: `${'p'.repeat(256)}${suffix}`,
      sessionId: `${'s'.repeat(500)}${suffix}`,
    });

    await recordEnkryptUsageLocally(writeFor(usageRecord));

    expect(await ledger(usageRecord.organizationId)).toEqual([
      expect.objectContaining({
        requested_model: 'm'.repeat(256),
        project: 'p'.repeat(256),
        session_id: 's'.repeat(500),
      }),
    ]);
  });

  it('fails the write, with nothing recorded, when the user does not exist', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    const requestedModel = `test-model-${randomUUID()}`;

    await expect(
      recordEnkryptUsageLocally(
        writeFor({ ...usageRecord, kiloUserId: `missing-${randomUUID()}`, requestedModel })
      )
    ).rejects.toThrow('Enkrypt usage organization or user not found');

    expect(await enkryptLedgerRows(usageRecord.organizationId)).toEqual([]);
    expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(0);
    expect(
      await db.select().from(usage_model).where(eq(usage_model.usage_model, requestedModel))
    ).toEqual([]);
  });

  it('fails the write, with nothing recorded, when the organization does not exist', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    const requestedModel = `test-model-${randomUUID()}`;

    await expect(
      recordEnkryptUsageLocally(
        writeFor({ ...usageRecord, organizationId: randomUUID(), requestedModel })
      )
    ).rejects.toThrow('Enkrypt usage organization or user not found');

    expect(await enkryptLedgerRows(usageRecord.organizationId)).toEqual([]);
    expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(0);
    expect(
      await db.select().from(usage_model).where(eq(usage_model.usage_model, requestedModel))
    ).toEqual([]);
  });

  it('records a multi-record request in one local transaction without a publisher', async () => {
    const first = await enkryptUsageRecordForNewOrganization();
    const second = { ...first, microdollarUsageId: randomUUID(), creditsCost: 5 };
    const transaction = jest.spyOn(db, 'transaction');
    try {
      await recordEnkryptUsageBatch([first, second]);

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(await enkryptLedgerRows(first.organizationId)).toHaveLength(2);
      expect(await organizationMicrodollarsUsed(first.organizationId)).toBe(
        (7 + 5) * MICRODOLLARS_PER_ENKRYPT_CREDIT
      );
    } finally {
      transaction.mockRestore();
    }
  });

  it('writes a batch in one transaction and aggregates the debit per organization user', async () => {
    const first = await enkryptUsageRecordForNewOrganization();
    const second = { ...first, microdollarUsageId: randomUUID(), creditsCost: 5 };
    const transaction = jest.spyOn(db, 'transaction');
    try {
      const statuses = await recordEnkryptUsageBatchLocally([writeFor(first), writeFor(second)]);

      expect(statuses).toEqual(['recorded', 'recorded']);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(await enkryptLedgerRows(first.organizationId)).toHaveLength(2);
      expect(await organizationMicrodollarsUsed(first.organizationId)).toBe(
        (7 + 5) * MICRODOLLARS_PER_ENKRYPT_CREDIT
      );
    } finally {
      transaction.mockRestore();
    }
  });

  it('aggregates a batch debit when one write spells the organization id in uppercase', async () => {
    const first = await enkryptUsageRecordForNewOrganization();
    const second = { ...first, microdollarUsageId: randomUUID(), creditsCost: 5 };
    const scheduleAlert = jest.mocked(
      organizationUsageScheduling.scheduleOrganizationLowBalanceAlert
    );
    scheduleAlert.mockClear();

    const statuses = await recordEnkryptUsageBatchLocally([
      writeFor(first),
      writeFor({ ...second, organizationId: first.organizationId.toUpperCase() }),
    ]);

    expect(statuses).toEqual(['recorded', 'recorded']);
    expect(scheduleAlert).toHaveBeenCalledTimes(1);
    expect(scheduleAlert).toHaveBeenCalledWith(first.organizationId, expect.any(Object));
    expect(await enkryptLedgerRows(first.organizationId)).toHaveLength(2);
    expect(await organizationMicrodollarsUsed(first.organizationId)).toBe(
      (7 + 5) * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  it('keeps a partially replayed batch idempotent without double-debiting duplicate rows', async () => {
    const first = await enkryptUsageRecordForNewOrganization();
    const second = { ...first, microdollarUsageId: randomUUID(), creditsCost: 5 };
    const third = { ...first, microdollarUsageId: randomUUID(), creditsCost: 3 };
    const writes = [writeFor(first), writeFor(second), writeFor(third)];

    expect(await recordEnkryptUsageBatchLocally(writes.slice(0, 2))).toEqual([
      'recorded',
      'recorded',
    ]);
    expect(await recordEnkryptUsageBatchLocally(writes)).toEqual([
      'duplicate',
      'duplicate',
      'recorded',
    ]);

    expect(await enkryptLedgerRows(first.organizationId)).toHaveLength(3);
    expect(await organizationMicrodollarsUsed(first.organizationId)).toBe(
      (7 + 5 + 3) * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  it('matches an uppercase usage id from RETURNING and still debits the inserted row', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    const write = writeFor(usageRecord);
    write.id = write.id.toUpperCase();

    expect(await recordEnkryptUsageBatchLocally([write])).toEqual(['recorded']);

    expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(
      7 * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  it('matches the full id and timestamp conflict key within one batch', async () => {
    const usageRecord = await enkryptUsageRecordForNewOrganization();
    const now = Date.now();
    const existing = writeFor(usageRecord);
    existing.occurredAt = new Date(now).toISOString();
    const later = {
      ...writeFor({ ...usageRecord, microdollarUsageId: randomUUID(), creditsCost: 5 }),
      id: existing.id,
      occurredAt: new Date(now + 1_000).toISOString(),
    };
    expect(await recordEnkryptUsageBatchLocally([existing])).toEqual(['recorded']);

    expect(await recordEnkryptUsageBatchLocally([existing, later])).toEqual([
      'duplicate',
      'recorded',
    ]);
    expect(await enkryptLedgerRows(usageRecord.organizationId)).toHaveLength(2);
    expect(await organizationMicrodollarsUsed(usageRecord.organizationId)).toBe(
      (7 + 5) * MICRODOLLARS_PER_ENKRYPT_CREDIT
    );
  });

  it('keeps a low-balance alert when another user in the same organization debits next', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization(
      `enkrypt-alert-${randomUUID()}`,
      owner.id,
      10_000,
      {
        minimum_balance: 0.008,
        minimum_balance_alert_email: ['billing@example.com'],
      }
    );
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    const scheduleAlert = jest.mocked(
      organizationUsageScheduling.scheduleOrganizationLowBalanceAlert
    );
    scheduleAlert.mockClear();
    const base = {
      organizationId: organization.id,
      sessionId: null,
      microdollarUsageId: randomUUID(),
      requestedModel: 'anthropic/claude-sonnet-4.5',
      projectId: null,
      decision: 'blocked' as const,
      scannedCharacters: 100,
      addedLatencyMs: 1,
    };

    const statuses = await recordEnkryptUsageBatchLocally([
      writeFor({ ...base, kiloUserId: owner.id, creditsCost: 30 }),
      writeFor({
        ...base,
        kiloUserId: member.id,
        microdollarUsageId: randomUUID(),
        creditsCost: 10,
      }),
    ]);

    expect(statuses).toEqual(['recorded', 'recorded']);
    expect(scheduleAlert).toHaveBeenCalledTimes(1);
    expect(scheduleAlert).toHaveBeenCalledWith(
      organization.id,
      expect.objectContaining({
        crossedMinimumBalance: true,
        recipients: ['billing@example.com'],
        minimumBalanceMicrodollars: 8_000,
      })
    );
  });

  it('does not deadlock when a holder locks one member row then the organization row', async () => {
    const owner = await insertTestUser({ id: `test-user-a-${randomUUID()}` });
    const member = await insertTestUser({ id: `test-user-z-${randomUUID()}` });
    const organization = await createTestOrganization(
      `enkrypt-deadlock-${randomUUID()}`,
      owner.id,
      10_000_000
    );
    const organizationId = organization.id;
    await db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: member.id,
      role: 'member',
    });
    const occurredAt = new Date().toISOString();
    await db.insert(organization_user_usage).values({
      organization_id: organizationId,
      kilo_user_id: member.id,
      usage_date: occurredAt.slice(0, 10),
      limit_type: 'daily',
      microdollar_usage: 100,
    });
    const base = {
      organizationId,
      sessionId: null,
      microdollarUsageId: randomUUID(),
      requestedModel: 'anthropic/claude-sonnet-4.5',
      projectId: null,
      decision: 'blocked' as const,
      scannedCharacters: 100,
      addedLatencyMs: 1,
    };
    const firstWrite = {
      ...writeFor({ ...base, kiloUserId: owner.id, creditsCost: 7 }),
      occurredAt,
    };
    const secondWrite = {
      ...writeFor({
        ...base,
        kiloUserId: member.id,
        microdollarUsageId: randomUUID(),
        creditsCost: 5,
      }),
      occurredAt,
    };

    const { promise: lockHeld, resolve: signalLockHeld } = Promise.withResolvers<number>();
    const { promise: holderMayProceed, resolve: releaseHolder } = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx.execute(sql`
        SELECT 1 FROM organization_user_usage
        WHERE organization_id = ${organizationId} AND kilo_user_id = ${member.id}
        FOR UPDATE
      `);
      const backend = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid()::int AS pid`);
      const pid = backend.rows[0]?.pid;
      if (pid === undefined) throw new Error('PostgreSQL backend pid unavailable');
      signalLockHeld(pid);
      await holderMayProceed;
      await tx.execute(sql`
        SELECT 1 FROM organizations WHERE id = ${organizationId} FOR UPDATE NOWAIT
      `);
      await tx.execute(sql`
        UPDATE organizations SET updated_at = now() WHERE id = ${organizationId}
      `);
    });

    const holderPid = await lockHeld;
    const batch = recordEnkryptUsageBatchLocally([firstWrite, secondWrite]);
    let waiterFound = false;
    try {
      for (let attempt = 0; attempt < 2000 && !waiterFound; attempt += 1) {
        const waiting = await db.execute(sql`
          SELECT 1
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock'
            AND ${holderPid} = ANY(pg_blocking_pids(pid))
        `);
        waiterFound = waiting.rows.length > 0;
      }
      expect(waiterFound).toBe(true);
    } finally {
      releaseHolder();
    }

    await expect(holder).resolves.toBeUndefined();
    await expect(batch).resolves.toEqual(['recorded', 'recorded']);
    expect(await organizationMicrodollarsUsed(organizationId)).toBe(1200);
    expect(await enkryptLedgerRows(organizationId)).toHaveLength(2);
    const dailyUsage = async (kiloUserId: string) =>
      await db
        .select({ microdollarUsage: organization_user_usage.microdollar_usage })
        .from(organization_user_usage)
        .where(
          and(
            eq(organization_user_usage.organization_id, organizationId),
            eq(organization_user_usage.kilo_user_id, kiloUserId)
          )
        )
        .then(rows => rows[0]?.microdollarUsage);
    expect(await dailyUsage(owner.id)).toBe(700);
    expect(await dailyUsage(member.id)).toBe(600);
  }, 20000);

  it('records two uppercase-organization writes in one transaction with one scheduling pass', async () => {
    const first = await enkryptUsageRecordForNewOrganization();
    const second = { ...first, microdollarUsageId: randomUUID(), creditsCost: 5 };
    const scheduleAlert = jest.mocked(
      organizationUsageScheduling.scheduleOrganizationLowBalanceAlert
    );
    const scheduleAutoTopUp = jest.mocked(
      organizationUsageScheduling.scheduleOrganizationUsageAutoTopUp
    );
    scheduleAlert.mockClear();
    scheduleAutoTopUp.mockClear();
    const transaction = jest.spyOn(db, 'transaction');
    try {
      const statuses = await recordEnkryptUsageBatchLocally([
        writeFor({ ...first, organizationId: first.organizationId.toUpperCase() }),
        writeFor({ ...second, organizationId: first.organizationId.toUpperCase() }),
      ]);

      expect(statuses).toEqual(['recorded', 'recorded']);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(scheduleAlert).toHaveBeenCalledTimes(1);
      expect(scheduleAlert).toHaveBeenCalledWith(first.organizationId, expect.any(Object));
      expect(scheduleAutoTopUp).toHaveBeenCalledTimes(1);
      expect(scheduleAutoTopUp).toHaveBeenCalledWith(expect.any(Object));
      expect(await organizationMicrodollarsUsed(first.organizationId)).toBe((7 + 5) * 100);
    } finally {
      transaction.mockRestore();
    }
  });

  it('redelivers exactly once after a later pair in the batch fails', async () => {
    const first = await enkryptUsageRecordForNewOrganization();
    const organizationId = first.organizationId;
    await db
      .update(organizations)
      .set({ auto_top_up_enabled: true })
      .where(eq(organizations.id, organizationId));
    const laterUserId = `missing-${randomUUID()}`;
    const writes = [
      writeFor(first),
      writeFor({
        ...first,
        kiloUserId: laterUserId,
        microdollarUsageId: randomUUID(),
        creditsCost: 5,
      }),
    ];

    const scheduleAutoTopUp = jest.mocked(
      organizationUsageScheduling.scheduleOrganizationUsageAutoTopUp
    );
    scheduleAutoTopUp.mockClear();

    await expect(recordEnkryptUsageBatchLocally(writes)).rejects.toThrow(
      'Enkrypt usage organization or user not found'
    );
    expect(await organizationMicrodollarsUsed(organizationId)).toBe(700);
    expect(scheduleAutoTopUp).toHaveBeenCalledTimes(1);
    expect(scheduleAutoTopUp).toHaveBeenCalledWith(
      expect.objectContaining({
        autoTopUpOrganization: expect.objectContaining({ microdollars_used: 700 }),
      })
    );

    await insertTestUser({ id: laterUserId });
    await db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: laterUserId,
      role: 'member',
    });
    scheduleAutoTopUp.mockClear();

    await expect(recordEnkryptUsageBatchLocally(writes)).resolves.toEqual([
      'duplicate',
      'recorded',
    ]);

    expect(await organizationMicrodollarsUsed(organizationId)).toBe(1200);
    expect(await enkryptLedgerRows(organizationId)).toHaveLength(2);
    const [daily] = await db
      .select({ microdollarUsage: organization_user_usage.microdollar_usage })
      .from(organization_user_usage)
      .where(
        and(
          eq(organization_user_usage.organization_id, organizationId),
          eq(organization_user_usage.kilo_user_id, first.kiloUserId)
        )
      );
    expect(daily?.microdollarUsage).toBe(700);
    expect(scheduleAutoTopUp).toHaveBeenCalledTimes(1);
    expect(scheduleAutoTopUp).toHaveBeenCalledWith(
      expect.objectContaining({
        autoTopUpOrganization: expect.objectContaining({ microdollars_used: 1200 }),
      })
    );
  });
});
