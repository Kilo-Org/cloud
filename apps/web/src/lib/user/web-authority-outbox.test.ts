import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { PRODUCT_BOT_TYPES, productBotUserId } from '@kilocode/uts-contracts';
import {
  internal_read_proxy_revocations,
  kilocode_users,
  uts_account_import_outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser as seedUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  advanceUserAuthorityVersion,
  captureDeletedUserAuthority,
  primaryEmailAuthorityEvent,
  enqueueUserAuthority,
  readAuthoritySourceVersion,
  revokeInternalReadProxyForSubjects,
  UnfencedWebAuthorityWriterError,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  createWebAuthoritySender,
  drainWebAuthority,
  WEB_AUTHORITY_BATCH_SIZE,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { blockUser } from './block';

const browserEnv = {
  VERCEL: process.env.VERCEL,
  VERCEL_ENV: process.env.VERCEL_ENV,
  VERCEL_TARGET_ENV: process.env.VERCEL_TARGET_ENV,
};
const hold = process.env.UTS_WEB_AUTHORITY_HOLD;
const actor = 'system:proof';
const fixtureIds: string[] = [];

function enableBrowserSessions() {
  delete process.env.VERCEL;
  process.env.VERCEL_ENV = 'development';
  process.env.VERCEL_TARGET_ENV = 'development';
}

function disableBrowserSessions() {
  process.env.VERCEL = '1';
  process.env.VERCEL_ENV = 'preview';
  process.env.VERCEL_TARGET_ENV = 'preview';
}

async function insertTestUser() {
  const user = await seedUser();
  fixtureIds.push(user.id);
  return user;
}

beforeEach(() => {
  enableBrowserSessions();
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
});

afterEach(async () => {
  if (browserEnv.VERCEL === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = browserEnv.VERCEL;
  if (browserEnv.VERCEL_ENV === undefined) delete process.env.VERCEL_ENV;
  else process.env.VERCEL_ENV = browserEnv.VERCEL_ENV;
  if (browserEnv.VERCEL_TARGET_ENV === undefined) delete process.env.VERCEL_TARGET_ENV;
  else process.env.VERCEL_TARGET_ENV = browserEnv.VERCEL_TARGET_ENV;
  if (hold === undefined) delete process.env.UTS_WEB_AUTHORITY_HOLD;
  else process.env.UTS_WEB_AUTHORITY_HOLD = hold;
  const ids = fixtureIds.splice(0);
  if (ids.length === 0) return;
  await db.delete(uts_account_import_outbox).where(inArray(uts_account_import_outbox.user_id, ids));
  await db.delete(uts_web_authority_intents).where(inArray(uts_web_authority_intents.subject, ids));
  await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, ids));
});

describe('Web lifecycle authority outbox', () => {
  it('logs a dead-lettered operation with its identity and reason', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'access_block' },
      })
    );
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        drainWebAuthority({
          send: async () => ({ state: 'dead', reason: 'invalid_event' }),
        })
      ).resolves.toMatchObject({ dead: 1 });
      const deadLogs = warn.mock.calls
        .map(([line]) => line)
        .filter(
          (line): line is string =>
            typeof line === 'string' && line.includes('web.uts_bff.authority_outbox_dead')
        )
        .map(line => JSON.parse(line) as Record<string, unknown>);
      expect(deadLogs).toEqual([
        expect.objectContaining({
          event: 'web.uts_bff.authority_outbox_dead',
          reason: 'invalid_event',
          kind: 'revoke',
          attempts: 1,
          operationId: expect.any(String),
        }),
      ]);
    } finally {
      warn.mockRestore();
    }
    await expect(
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).resolves.toEqual([expect.objectContaining({ dead_reason: 'invalid_event', lease_id: null })]);
  });

  it('redacts an unknown outbox kind in the dead-letter log', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, user.id));
    await db.insert(uts_web_authority_outbox).values({
      operation_id: randomUUID(),
      stream: 'user',
      subject: user.id,
      source_version: 999_999,
      kind: 'bogus_kind',
      body: {},
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(
        drainWebAuthority({
          send: async () => ({ state: 'dead', reason: 'invalid_event' }),
        })
      ).resolves.toMatchObject({ dead: 1 });
      const deadLogs = warn.mock.calls
        .map(([line]) => line)
        .filter(
          (line): line is string =>
            typeof line === 'string' && line.includes('web.uts_bff.authority_outbox_dead')
        )
        .map(line => JSON.parse(line) as Record<string, unknown>);
      expect(deadLogs).toEqual([
        expect.objectContaining({
          event: 'web.uts_bff.authority_outbox_dead',
          reason: 'invalid_event',
          kind: 'unknown',
          attempts: 1,
          operationId: expect.any(String),
        }),
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('discards a retired organization straggler silently', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, user.id));
    // A previous release can enqueue these while the new one rolls out. Neither reaches UTS,
    // and neither is dead-lettered, because nothing about the row is wrong.
    const stragglers = [
      {
        operation_id: randomUUID(),
        stream: 'organization',
        subject: randomUUID(),
        source_version: 1,
        kind: 'sso-organization',
        body: { actor, domains: ['straggler.example.invalid'], released: false },
      },
      {
        operation_id: randomUUID(),
        stream: 'user',
        subject: user.id,
        source_version: 1,
        kind: 'membership',
        body: { actor, app_organization_id: randomUUID(), role: null },
      },
    ];
    await db.insert(uts_web_authority_outbox).values(stragglers);
    const send = jest.fn(async () => ({ state: 'done' as const }));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await expect(drainWebAuthority({ send })).resolves.toMatchObject({
        enabled: true,
        claimed: 0,
        dead: 0,
      });
      expect(send).not.toHaveBeenCalled();
      expect(
        warn.mock.calls.filter(
          ([line]) => typeof line === 'string' && line.includes('web.uts_bff.authority_outbox_dead')
        )
      ).toEqual([]);
      await expect(
        db
          .select()
          .from(uts_web_authority_outbox)
          .where(
            inArray(
              uts_web_authority_outbox.operation_id,
              stragglers.map(row => row.operation_id)
            )
          )
      ).resolves.toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  it('claims a later event while a straggler the discard cannot reach is still queued', async () => {
    const user = await insertTestUser();
    await db
      .insert(uts_web_authority_versions)
      .values({ stream: 'user', subject: user.id, source_version: 10 });
    await db.insert(uts_web_authority_outbox).values([
      {
        operation_id: randomUUID(),
        stream: 'user',
        subject: user.id,
        source_version: 11,
        kind: 'membership',
        body: { actor, app_organization_id: randomUUID(), role: null },
      },
      {
        operation_id: randomUUID(),
        stream: 'user',
        subject: user.id,
        source_version: 12,
        kind: 'email',
        body: { actor, primary_email: 'claimed@example.invalid' },
      },
    ]);
    // A previous release can commit this row after the discard ran. Leaving it queued is what a
    // real straggler looks like, and it must never fence a later security effect.
    await db.execute(sql`
      CREATE FUNCTION web_uts_authority.keep_fixture_retired() RETURNS trigger
        LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.kind = 'membership' THEN RETURN NULL; END IF;
        RETURN OLD;
      END;
      $$;
      CREATE TRIGGER keep_fixture_retired BEFORE DELETE
        ON web_uts_authority.uts_web_authority_outbox
        FOR EACH ROW EXECUTE FUNCTION web_uts_authority.keep_fixture_retired();
    `);
    try {
      const sent: string[] = [];
      await expect(
        drainWebAuthority({
          send: async row => {
            sent.push(row.kind);
            return { state: 'done' };
          },
        })
      ).resolves.toMatchObject({ claimed: 1, done: 1 });
      expect(sent).toEqual(['email']);
      await expect(
        db
          .select({ kind: uts_web_authority_outbox.kind })
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, user.id))
      ).resolves.toEqual([{ kind: 'membership' }]);
    } finally {
      await db.execute(sql`
        DROP TRIGGER keep_fixture_retired ON web_uts_authority.uts_web_authority_outbox;
        DROP FUNCTION web_uts_authority.keep_fixture_retired();
      `);
    }
  });

  it('reserves a subject lane while a future-due security effect lease is in flight', async () => {
    const user = await insertTestUser();
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: user.id,
      source_version: 10,
    });
    const olderDueOperationId = randomUUID();
    const leasedOperationId = randomUUID();
    await db.insert(uts_web_authority_outbox).values([
      {
        operation_id: olderDueOperationId,
        stream: 'user',
        subject: user.id,
        source_version: 11,
        kind: 'email',
        body: {
          actor,
          primary_email: 'fixture@example.invalid',
          move: { kind: 'unconfirmed' },
        },
        attempts: 1,
        due_at: sql`now() - interval '1 minute'`,
      },
      {
        operation_id: leasedOperationId,
        stream: 'user',
        subject: user.id,
        source_version: 12,
        kind: 'credential-reset',
        body: { actor, primary_email: 'fixture@example.invalid' },
        attempts: 1,
        due_at: sql`now() + interval '1 minute'`,
        lease_id: randomUUID(),
      },
    ]);
    const send = jest.fn(async () => ({ state: 'done' as const }));
    await expect(drainWebAuthority({ send })).resolves.toMatchObject({ claimed: 0 });
    expect(send).not.toHaveBeenCalled();
    await expect(
      db
        .select({
          operation_id: uts_web_authority_outbox.operation_id,
          lease_id: uts_web_authority_outbox.lease_id,
        })
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
        .orderBy(asc(uts_web_authority_outbox.source_version))
    ).resolves.toEqual([
      { operation_id: olderDueOperationId, lease_id: null },
      { operation_id: leasedOperationId, lease_id: expect.any(String) },
    ]);
  });

  it('advances past a full window of blocked subjects to claim a later ready row', async () => {
    const windowSize = WEB_AUTHORITY_BATCH_SIZE * 8;
    const blockedSubjects = Array.from({ length: windowSize }, () => randomUUID());
    const readySubject = randomUUID();
    fixtureIds.push(...blockedSubjects, readySubject);
    const readyOperationId = randomUUID();
    const email = { actor, primary_email: 'fixture@example.invalid' };
    const blockedRows = blockedSubjects.flatMap(subject => [
      {
        operation_id: randomUUID(),
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() + interval '1 hour'`,
      },
      {
        operation_id: randomUUID(),
        stream: 'user',
        subject,
        source_version: 2,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '10 minutes'`,
      },
    ]);
    await db.insert(uts_web_authority_versions).values([
      ...blockedSubjects.map(subject => ({
        stream: 'user',
        subject,
        source_version: 2,
      })),
      { stream: 'user', subject: readySubject, source_version: 1 },
    ]);
    await db.insert(uts_web_authority_outbox).values([
      ...blockedRows,
      {
        operation_id: readyOperationId,
        stream: 'user',
        subject: readySubject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '5 minutes'`,
      },
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ claimed: 1, done: 1 });
    expect(sent).toEqual([readyOperationId]);
  });

  it('claims a due urgent revoke beyond the sampled due window ahead of an older backlog', async () => {
    const windowSize = WEB_AUTHORITY_BATCH_SIZE * 8;
    const backlogSubjects = Array.from({ length: windowSize }, () => randomUUID());
    const urgentSubject = randomUUID();
    fixtureIds.push(...backlogSubjects, urgentSubject);
    const urgentOperationId = randomUUID();
    const email = { actor, primary_email: 'fixture@example.invalid' };
    await db
      .insert(uts_web_authority_versions)
      .values([
        ...backlogSubjects.map(subject => ({ stream: 'user', subject, source_version: 1 })),
        { stream: 'user', subject: urgentSubject, source_version: 1 },
      ]);
    await db.insert(uts_web_authority_outbox).values([
      ...backlogSubjects.map(subject => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '10 minutes'`,
      })),
      {
        operation_id: urgentOperationId,
        stream: 'user',
        subject: urgentSubject,
        source_version: 1,
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
        due_at: sql`now() - interval '1 minute'`,
      },
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(sent).toContain(urgentOperationId);
  });

  it('keeps an urgent revoke eligible when the first due window is full of blocked rows', async () => {
    const windowSize = WEB_AUTHORITY_BATCH_SIZE * 8;
    const blockedSubjects = Array.from({ length: windowSize }, () => randomUUID());
    const urgentSubject = randomUUID();
    const readySubject = randomUUID();
    fixtureIds.push(...blockedSubjects, urgentSubject, readySubject);
    const urgentOperationId = randomUUID();
    const readyOperationId = randomUUID();
    const email = { actor, primary_email: 'fixture@example.invalid' };
    await db
      .insert(uts_web_authority_versions)
      .values([
        ...blockedSubjects.map(subject => ({ stream: 'user', subject, source_version: 2 })),
        { stream: 'user', subject: urgentSubject, source_version: 1 },
        { stream: 'user', subject: readySubject, source_version: 1 },
      ]);
    await db.insert(uts_web_authority_outbox).values([
      ...blockedSubjects.flatMap(subject => [
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 1,
          kind: 'email',
          body: email,
          due_at: sql`now() + interval '1 hour'`,
        },
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 2,
          kind: 'email',
          body: email,
          due_at: sql`now() - interval '10 minutes'`,
        },
      ]),
      {
        operation_id: urgentOperationId,
        stream: 'user',
        subject: urgentSubject,
        source_version: 1,
        kind: 'revoke',
        body: { actor, reason: 'access_block' },
        due_at: sql`now() - interval '5 minutes'`,
      },
      {
        operation_id: readyOperationId,
        stream: 'user',
        subject: readySubject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '2 minutes'`,
      },
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ claimed: 2, done: 2 });
    expect(sent).toEqual(expect.arrayContaining([urgentOperationId, readyOperationId]));
  });

  it('fills the batch from later windows when a sampled window yields few claimable rows', async () => {
    const windowSize = WEB_AUTHORITY_BATCH_SIZE * 8;
    const blockedSubjects = Array.from({ length: windowSize - 1 }, () => randomUUID());
    const earlyReadySubject = randomUUID();
    const laterReadySubjects = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE - 1 }, () =>
      randomUUID()
    );
    fixtureIds.push(...blockedSubjects, earlyReadySubject, ...laterReadySubjects);
    const email = { actor, primary_email: 'fixture@example.invalid' };
    const earlyReadyOperationId = randomUUID();
    const laterReadyOperationIds = laterReadySubjects.map(() => randomUUID());
    await db.insert(uts_web_authority_versions).values([
      ...blockedSubjects.map(subject => ({ stream: 'user', subject, source_version: 2 })),
      { stream: 'user', subject: earlyReadySubject, source_version: 1 },
      ...laterReadySubjects.map(subject => ({
        stream: 'user',
        subject,
        source_version: 1,
      })),
    ]);
    await db.insert(uts_web_authority_outbox).values([
      ...blockedSubjects.flatMap(subject => [
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 1,
          kind: 'email',
          body: email,
          due_at: sql`now() + interval '1 hour'`,
        },
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 2,
          kind: 'email',
          body: email,
          due_at: sql`now() - interval '10 minutes'`,
        },
      ]),
      {
        operation_id: earlyReadyOperationId,
        stream: 'user',
        subject: earlyReadySubject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '20 minutes'`,
      },
      ...laterReadySubjects.map((subject, index) => ({
        operation_id: laterReadyOperationIds[index],
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '5 minutes'`,
      })),
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(sent).toEqual(
      expect.arrayContaining([earlyReadyOperationId, ...laterReadyOperationIds])
    );
  });

  it('caps a later window claim at the remaining batch capacity', async () => {
    const windowSize = WEB_AUTHORITY_BATCH_SIZE * 8;
    const blockedSubjects = Array.from({ length: windowSize - 2 }, () => randomUUID());
    const earlyReadySubjects = [randomUUID(), randomUUID()];
    const windowReadySubjects = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE - 2 }, () =>
      randomUUID()
    );
    const surplusReadySubjects = [randomUUID(), randomUUID()];
    fixtureIds.push(
      ...blockedSubjects,
      ...earlyReadySubjects,
      ...windowReadySubjects,
      ...surplusReadySubjects
    );
    const email = { actor, primary_email: 'fixture@example.invalid' };
    const earlyReadyOperationIds = earlyReadySubjects.map(() => randomUUID());
    const windowReadyOperationIds = windowReadySubjects.map(() => randomUUID());
    const surplusReadyOperationIds = surplusReadySubjects.map(() => randomUUID());
    await db
      .insert(uts_web_authority_versions)
      .values([
        ...blockedSubjects.map(subject => ({ stream: 'user', subject, source_version: 2 })),
        ...earlyReadySubjects.map(subject => ({ stream: 'user', subject, source_version: 1 })),
        ...windowReadySubjects.map(subject => ({ stream: 'user', subject, source_version: 1 })),
        ...surplusReadySubjects.map(subject => ({ stream: 'user', subject, source_version: 1 })),
      ]);
    await db.insert(uts_web_authority_outbox).values([
      ...blockedSubjects.flatMap(subject => [
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 1,
          kind: 'email',
          body: email,
          due_at: sql`now() + interval '1 hour'`,
        },
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 2,
          kind: 'email',
          body: email,
          due_at: sql`now() - interval '10 minutes'`,
        },
      ]),
      ...earlyReadySubjects.map((subject, index) => ({
        operation_id: earlyReadyOperationIds[index],
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '20 minutes'`,
      })),
      ...windowReadySubjects.map((subject, index) => ({
        operation_id: windowReadyOperationIds[index],
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '5 minutes'`,
      })),
      ...surplusReadySubjects.map((subject, index) => ({
        operation_id: surplusReadyOperationIds[index],
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '4 minutes'`,
      })),
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(sent).toHaveLength(WEB_AUTHORITY_BATCH_SIZE);
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent).toEqual(
      expect.arrayContaining([...earlyReadyOperationIds, ...windowReadyOperationIds])
    );
    for (const operationId of surplusReadyOperationIds) {
      expect(sent).not.toContain(operationId);
    }
    const surplusRows = await db
      .select({
        operation_id: uts_web_authority_outbox.operation_id,
        lease_id: uts_web_authority_outbox.lease_id,
        attempts: uts_web_authority_outbox.attempts,
      })
      .from(uts_web_authority_outbox)
      .where(inArray(uts_web_authority_outbox.operation_id, surplusReadyOperationIds))
      .orderBy(asc(uts_web_authority_outbox.operation_id));
    expect(surplusRows).toHaveLength(surplusReadyOperationIds.length);
    for (const row of surplusRows) {
      expect(row).toMatchObject({ lease_id: null, attempts: 0 });
    }
  });

  it('advances past a full due window occupied by one subject to claim another subject', async () => {
    const windowSize = WEB_AUTHORITY_BATCH_SIZE * 8;
    const backlogSubject = randomUUID();
    const otherSubject = randomUUID();
    fixtureIds.push(backlogSubject, otherSubject);
    const email = { actor, primary_email: 'fixture@example.invalid' };
    const otherOperationId = randomUUID();
    await db.insert(uts_web_authority_versions).values([
      { stream: 'user', subject: backlogSubject, source_version: windowSize },
      { stream: 'user', subject: otherSubject, source_version: 1 },
    ]);
    await db.insert(uts_web_authority_outbox).values([
      ...Array.from({ length: windowSize }, (_, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject: backlogSubject,
        source_version: index + 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '20 minutes'`,
      })),
      {
        operation_id: otherOperationId,
        stream: 'user',
        subject: otherSubject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '10 minutes'`,
      },
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ claimed: 2, done: 2 });
    expect(sent).toContain(otherOperationId);
  });

  it('advances past a subject that spans all candidate windows to claim another subject', async () => {
    const windowSize = WEB_AUTHORITY_BATCH_SIZE * 8;
    const backlogSubject = randomUUID();
    const otherSubject = randomUUID();
    fixtureIds.push(backlogSubject, otherSubject);
    const email = { actor, primary_email: 'fixture@example.invalid' };
    const otherOperationId = randomUUID();
    await db.insert(uts_web_authority_versions).values([
      { stream: 'user', subject: backlogSubject, source_version: windowSize * 4 },
      { stream: 'user', subject: otherSubject, source_version: 1 },
    ]);
    await db.insert(uts_web_authority_outbox).values([
      ...Array.from({ length: windowSize * 4 }, (_, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject: backlogSubject,
        source_version: index + 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '20 minutes'`,
      })),
      {
        operation_id: otherOperationId,
        stream: 'user',
        subject: otherSubject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '10 minutes'`,
      },
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ claimed: 2, done: 2 });
    expect(sent).toContain(otherOperationId);
  });

  it('deduplicates a later window subject with multiple due rows to fill the batch', async () => {
    const windowSize = WEB_AUTHORITY_BATCH_SIZE * 8;
    const backlogSubject = randomUUID();
    const multiRowSubject = randomUUID();
    const readySubjects = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE - 2 }, () => randomUUID());
    fixtureIds.push(backlogSubject, multiRowSubject, ...readySubjects);
    const email = { actor, primary_email: 'fixture@example.invalid' };
    const readyOperationIds = readySubjects.map(() => randomUUID());
    await db
      .insert(uts_web_authority_versions)
      .values([
        { stream: 'user', subject: backlogSubject, source_version: windowSize },
        { stream: 'user', subject: multiRowSubject, source_version: 3 },
        ...readySubjects.map(subject => ({ stream: 'user', subject, source_version: 1 })),
      ]);
    await db.insert(uts_web_authority_outbox).values([
      ...Array.from({ length: windowSize }, (_, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject: backlogSubject,
        source_version: index + 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '20 minutes'`,
      })),
      ...Array.from({ length: 3 }, (_, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject: multiRowSubject,
        source_version: index + 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '10 minutes'`,
      })),
      ...readySubjects.map((subject, index) => ({
        operation_id: readyOperationIds[index],
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: sql`now() - interval '10 minutes'`,
      })),
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(sent).toEqual(expect.arrayContaining(readyOperationIds));
    expect(new Set(sent).size).toBe(sent.length);
  });

  it('stops scanning after four full distinct-timestamp candidate windows with strict cursor progression', async () => {
    const windowSize = WEB_AUTHORITY_BATCH_SIZE * 8;
    const blockedCount = windowSize * 4 - 1;
    const blockedSubjects = Array.from({ length: blockedCount }, () => randomUUID());
    const fourthWindowReadySubject = randomUUID();
    const fifthWindowReadySubject = randomUUID();
    fixtureIds.push(...blockedSubjects, fourthWindowReadySubject, fifthWindowReadySubject);
    const fourthWindowReadyOperationId = randomUUID();
    const fifthWindowReadyOperationId = randomUUID();
    const email = { actor, primary_email: 'fixture@example.invalid' };
    const baseMs = Date.now() - 60 * 60 * 1000;
    const dueAt = (index: number) => new Date(baseMs + index).toISOString();
    const futureBlockedAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await db
      .insert(uts_web_authority_versions)
      .values([
        ...blockedSubjects.map(subject => ({ stream: 'user', subject, source_version: 2 })),
        { stream: 'user', subject: fourthWindowReadySubject, source_version: 1 },
        { stream: 'user', subject: fifthWindowReadySubject, source_version: 1 },
      ]);
    await db.insert(uts_web_authority_outbox).values([
      ...blockedSubjects.flatMap((subject, index) => [
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 1,
          kind: 'email',
          body: email,
          due_at: futureBlockedAt,
        },
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 2,
          kind: 'email',
          body: email,
          due_at: dueAt(index),
        },
      ]),
      {
        operation_id: fourthWindowReadyOperationId,
        stream: 'user',
        subject: fourthWindowReadySubject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: dueAt(blockedCount),
      },
      {
        operation_id: fifthWindowReadyOperationId,
        stream: 'user',
        subject: fifthWindowReadySubject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: dueAt(blockedCount + 1),
      },
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ claimed: 1, done: 1 });
    expect(sent).toEqual([fourthWindowReadyOperationId]);
  });

  it('deduplicates an urgent revoke already inside the first due sample to fill the batch', async () => {
    const urgentSubject = randomUUID();
    const ordinarySubjects = Array.from({ length: WEB_AUTHORITY_BATCH_SIZE - 1 }, () =>
      randomUUID()
    );
    fixtureIds.push(urgentSubject, ...ordinarySubjects);
    const urgentOperationId = randomUUID();
    const ordinaryOperationIds = ordinarySubjects.map(() => randomUUID());
    const email = { actor, primary_email: 'fixture@example.invalid' };
    const baseMs = Date.now() - 60 * 60 * 1000;
    await db
      .insert(uts_web_authority_versions)
      .values([
        { stream: 'user', subject: urgentSubject, source_version: 1 },
        ...ordinarySubjects.map(subject => ({ stream: 'user', subject, source_version: 1 })),
      ]);
    await db.insert(uts_web_authority_outbox).values([
      {
        operation_id: urgentOperationId,
        stream: 'user',
        subject: urgentSubject,
        source_version: 1,
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
        due_at: new Date(baseMs).toISOString(),
      },
      ...ordinarySubjects.map((subject, index) => ({
        operation_id: ordinaryOperationIds[index],
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'email',
        body: email,
        due_at: new Date(baseMs + index + 1).toISOString(),
      })),
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({
      claimed: WEB_AUTHORITY_BATCH_SIZE,
      done: WEB_AUTHORITY_BATCH_SIZE,
    });
    expect(sent).toHaveLength(WEB_AUTHORITY_BATCH_SIZE);
    expect(new Set(sent).size).toBe(WEB_AUTHORITY_BATCH_SIZE);
    expect(sent).toEqual(expect.arrayContaining([urgentOperationId, ...ordinaryOperationIds]));
  });

  it('leaves the legacy mutation in place without creating an event while copy is off', async () => {
    disableBrowserSessions();
    const user = await insertTestUser();
    await expect(blockUser({ kiloUserId: user.id, reason: 'proof' })).resolves.toBe(true);
    await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
    await expect(drainWebAuthority({})).resolves.toEqual({ enabled: false });
  });

  it('does not accept an ordinary email success as proof of an unconfirmed move', async () => {
    const operation_id = randomUUID();
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ outcome: 'applied', operation_id }));
    try {
      const event = primaryEmailAuthorityEvent('fixture@example.invalid', actor);
      const send = createWebAuthoritySender({
        issuer: 'http://127.0.0.1:8800',
        mint: async () => 'synthetic',
      });
      await expect(
        send({ ...event, operation_id, subject: randomUUID(), source_version: 1, attempts: 1 })
      ).resolves.toEqual({ state: 'retry' });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        new URL('http://127.0.0.1:8800/internal/authority/email-unconfirmed'),
        expect.any(Object)
      );
    } finally {
      fetch.mockRestore();
    }
  });

  it('rolls back the block and stable outbox operation together', async () => {
    const user = await insertTestUser();
    await expect(
      withWebAuthorityWriter(async tx => {
        expect(await blockUser({ kiloUserId: user.id, reason: 'proof', dbOrTx: tx })).toBe(true);
        expect(await tx.select().from(uts_web_authority_outbox)).toHaveLength(1);
        throw new Error('force rollback');
      })
    ).rejects.toThrow('force rollback');
    await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
    await expect(blockUser({ kiloUserId: user.id, reason: 'proof' })).resolves.toBe(true);
    await expect(blockUser({ kiloUserId: user.id, reason: 'proof' })).resolves.toBe(false);
    const events = await db.select().from(uts_web_authority_outbox);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'revoke', body: { reason: 'access_block' } });
  });

  it('keeps a retry at the front of the subject and reuses the exact receipt across claims', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        { kind: 'revoke', body: { actor, reason: 'access_block' } },
        { kind: 'unblock', body: { actor, reason: 'access_unblock' } }
      )
    );
    const deliveries: { id: string; version: number; kind: string }[] = [];
    const first = await drainWebAuthority({
      send: async row => {
        deliveries.push({ id: row.operation_id, version: row.source_version, kind: row.kind });
        return { state: 'retry', retryAfter: 77 };
      },
    });
    expect(first).toMatchObject({ retry: 1, claimed: 1 });
    await expect(
      drainWebAuthority({ send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ claimed: 0 });
    const operation = deliveries[0];
    if (!operation) throw new Error('missing claim');
    await db
      .update(uts_web_authority_outbox)
      .set({ due_at: sql`now()` })
      .where(eq(uts_web_authority_outbox.operation_id, operation.id));
    async function deliver(row: { operation_id: string; source_version: number; kind: string }) {
      deliveries.push({ id: row.operation_id, version: row.source_version, kind: row.kind });
      return { state: 'done' as const };
    }
    await expect(drainWebAuthority({ send: deliver })).resolves.toMatchObject({
      claimed: 1,
      done: 1,
    });
    await expect(drainWebAuthority({ send: deliver })).resolves.toMatchObject({
      claimed: 1,
      done: 1,
    });
    expect(deliveries[1]).toEqual(operation);
    expect(deliveries[2]).toMatchObject({ version: operation.version + 1, kind: 'unblock' });
  });

  it.each(['retry', 'invalid_event'] as const)(
    'sends a block before an older mailbox %s',
    async disposition => {
      const user = await insertTestUser();
      await withWebAuthorityWriter(tx =>
        enqueueUserAuthority(
          tx,
          user.id,
          primaryEmailAuthorityEvent('fixture@example.invalid', actor)
        )
      );
      await drainWebAuthority({
        send: async () =>
          disposition === 'retry'
            ? { state: 'retry', retryAfter: 120 }
            : { state: 'dead', reason: disposition },
      });
      await blockUser({ kiloUserId: user.id, reason: 'fixture' });
      const sent: string[] = [];
      await expect(
        drainWebAuthority({
          send: async row => {
            sent.push(row.kind);
            return { state: 'done' };
          },
        })
      ).resolves.toMatchObject({ claimed: 1, done: 1 });
      expect(sent).toEqual(['revoke']);
    }
  );

  it('fails closed on deletion for a hold-enrolled subject while copy is paused', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('fixture@example.invalid', actor)
      )
    );
    await db
      .update(uts_web_authority_versions)
      .set({ hold_required: true })
      .where(eq(uts_web_authority_versions.subject, user.id));
    disableBrowserSessions();
    await expect(
      db.transaction(tx => captureDeletedUserAuthority(tx, user.id, actor))
    ).rejects.toThrow('Hold-enrolled authority deletion requires active copy transport');
    await expect(
      db
        .select({
          holdRequired: uts_web_authority_versions.hold_required,
          deleted: uts_web_authority_versions.deleted,
        })
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, user.id))
    ).resolves.toEqual([{ holdRequired: true, deleted: false }]);
    await expect(
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).resolves.toEqual([
      expect.objectContaining({
        kind: 'email',
        body: {
          actor,
          primary_email: 'fixture@example.invalid',
          move: { kind: 'unconfirmed' },
        },
      }),
    ]);
  });

  it('fails closed on paused deletion with an unresolved hold intent', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('fixture@example.invalid', actor)
      )
    );
    await db
      .update(uts_web_authority_versions)
      .set({ hold_required: true })
      .where(eq(uts_web_authority_versions.subject, user.id));
    await db.insert(uts_web_authority_intents).values({
      subject: user.id,
      intent_id: randomUUID(),
      phase: 'reserved',
      request: {},
      lease_id: randomUUID(),
      due_at: sql`clock_timestamp() + interval '75 seconds'`,
    });
    disableBrowserSessions();
    await expect(
      db.transaction(tx => captureDeletedUserAuthority(tx, user.id, actor))
    ).rejects.toThrow('Unresolved Web authority intent blocks deletion');
    await expect(
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).resolves.not.toEqual([]);
  });

  it('scrubs pending lifecycle payloads on deletion while copy is paused', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('fixture@example.invalid', actor)
      )
    );
    disableBrowserSessions();
    await db.transaction(tx => captureDeletedUserAuthority(tx, user.id, actor));
    await expect(
      drainWebAuthority({
        send: async () => {
          throw new Error('must not send while paused');
        },
      })
    ).resolves.toEqual({ enabled: false });
    await expect(
      db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, user.id))
    ).resolves.toEqual([
      expect.objectContaining({ kind: 'revoke', body: { actor, reason: 'account_deleted' } }),
    ]);
    enableBrowserSessions();
    await expect(
      drainWebAuthority({ send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ done: 1 });
  });

  it('rolls back the account write when authority capture cannot reach an existing authority table', async () => {
    const user = await insertTestUser();
    await expect(
      withWebAuthorityWriter(async tx => {
        await tx.execute(
          sql`ALTER TABLE web_uts_authority.uts_web_authority_outbox RENAME TO unavailable_outbox_fixture`
        );
        await tx
          .update(kilocode_users)
          .set({ google_user_name: 'not committed' })
          .where(eq(kilocode_users.id, user.id));
        await captureDeletedUserAuthority(tx, user.id, actor);
      })
    ).rejects.toMatchObject({
      cause: {
        code: '42P01',
        message: expect.stringMatching(
          /relation "web_uts_authority\.uts_web_authority_outbox" does not exist/
        ),
      },
    });
    await expect(
      db.query.kilocode_users.findFirst({ where: eq(kilocode_users.id, user.id) })
    ).resolves.toMatchObject({ google_user_name: user.google_user_name });
    const { rows } = await db.execute(
      sql`SELECT to_regclass('web_uts_authority.uts_web_authority_outbox') IS NOT NULL AS restored`
    );
    expect(rows[0]?.restored).toBe(true);
  });

  it('supersedes pending personal payloads on deletion and cannot queue against the tombstone', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        user.id,
        primaryEmailAuthorityEvent('fixture@example.invalid', actor)
      )
    );
    const before = await db
      .select()
      .from(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, user.id));
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
      })
    );
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'unblock',
        body: { actor, reason: 'access_unblock' },
      })
    );
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
      })
    );
    const events = await db.select().from(uts_web_authority_outbox);
    expect(events).toEqual([
      expect.objectContaining({ kind: 'revoke', body: { actor, reason: 'account_deleted' } }),
    ]);
    expect(events[0]?.source_version).toBeGreaterThan(before[0]?.source_version ?? 0);
    await expect(
      drainWebAuthority({ send: async () => ({ state: 'done' }) })
    ).resolves.toMatchObject({ done: 1 });
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'unblock',
        body: { actor, reason: 'access_unblock' },
      })
    );
    await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
  });

  it('revokes read-proxy access for a mailbox move while authority capture is off', async () => {
    disableBrowserSessions();
    const user = await insertTestUser();
    await db
      .update(kilocode_users)
      .set({ can_use_internal_read_proxy: true })
      .where(eq(kilocode_users.id, user.id));
    try {
      await withWebAuthorityWriter(tx =>
        enqueueUserAuthority(tx, user.id, primaryEmailAuthorityEvent('moved@example.test', actor))
      );
      const [row] = await db
        .select({ generation: kilocode_users.internal_read_proxy_generation })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, user.id));
      expect(row?.generation).toBe(user.internal_read_proxy_generation + 1);
      await expect(db.select().from(uts_web_authority_outbox)).resolves.toEqual([]);
    } finally {
      await db
        .delete(internal_read_proxy_revocations)
        .where(eq(internal_read_proxy_revocations.user_id, user.id));
    }
  });

  it('requires the writer fence for copy-mode writers while holds may prepare', async () => {
    const user = await insertTestUser();
    await expect(
      db.transaction(tx =>
        enqueueUserAuthority(tx, user.id, {
          kind: 'revoke',
          body: { actor, reason: 'access_block' },
        })
      )
    ).rejects.toThrow(UnfencedWebAuthorityWriterError);
  });

  it('does not skip an unconditional read-proxy revocation after a conditional no-op in the same transaction', async () => {
    const user = await insertTestUser();
    try {
      const outcome = await db.transaction(async tx => {
        const skipped = await revokeInternalReadProxyForSubjects(
          tx,
          [user.id],
          'permission_revoked'
        );
        const forced = await revokeInternalReadProxyForSubjects(tx, [user.id], 'admin_demoted', {
          unconditional: true,
        });
        const dedupedAfterBump = await revokeInternalReadProxyForSubjects(
          tx,
          [user.id],
          'permission_revoked'
        );
        return { skipped, forced, dedupedAfterBump };
      });
      expect(outcome.skipped).toEqual([]);
      expect(outcome.forced).toHaveLength(1);
      expect(outcome.forced[0]).toMatchObject({
        userId: user.id,
        generation: user.internal_read_proxy_generation + 1,
      });
      expect(outcome.dedupedAfterBump).toEqual([]);
    } finally {
      await db
        .delete(internal_read_proxy_revocations)
        .where(eq(internal_read_proxy_revocations.user_id, user.id));
    }
  });

  it.each(PRODUCT_BOT_TYPES)(
    'versions and queues only the membership removal of a %s product bot, without a copy marker',
    async botType => {
      const orgId = randomUUID();
      const botId = productBotUserId(orgId, botType);
      fixtureIds.push(botId);
      await seedUser({
        id: botId,
        google_user_email: `${botId}@service.kilo.ai`,
        normalized_email: `${botId}@service.kilo.ai`,
        email_domain: 'service.kilo.ai',
        is_bot: true,
      });
      const version = () => db.transaction(tx => readAuthoritySourceVersion(tx, 'user', botId));

      await withWebAuthorityWriter(tx =>
        enqueueUserAuthority(tx, botId, { kind: 'revoke', body: { actor, reason: 'access_block' } })
      );
      expect(await version()).toBe(0);

      await withWebAuthorityWriter(tx =>
        enqueueUserAuthority(tx, botId, {
          kind: 'membership-removed',
          body: { actor, org_id: orgId, change: 'removed', notify: [] },
        })
      );
      const queued = await db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, botId));
      expect(queued.map(row => row.kind)).toEqual(['membership-removed']);
      expect(await version()).toBe(queued[0]?.source_version);
      expect(
        await db
          .select()
          .from(uts_account_import_outbox)
          .where(eq(uts_account_import_outbox.user_id, botId))
      ).toEqual([]);
    }
  );

  it('admits bot-sa-* revoke, unblock, and membership-removed events without creating copy markers', async () => {
    const botId = `bot-sa-${randomUUID()}`;
    const orgId = randomUUID();
    fixtureIds.push(botId);
    await seedUser({
      id: botId,
      google_user_email: `sa-${botId}@service.kilo.ai`,
      normalized_email: `sa-${botId}@service.kilo.ai`,
      email_domain: 'service.kilo.ai',
      is_bot: true,
    });
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(
        tx,
        botId,
        { kind: 'revoke', body: { actor, reason: 'access_block' } },
        {
          kind: 'membership-removed',
          body: { actor, org_id: orgId, change: 'removed', notify: [] },
        }
      )
    );
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, botId, {
        kind: 'unblock',
        body: { actor, reason: 'access_unblock' },
      })
    );
    const queued = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, botId))
      .orderBy(asc(uts_web_authority_outbox.source_version));
    expect(queued.map(row => row.kind)).toEqual(['revoke', 'membership-removed', 'unblock']);
    expect(
      await db
        .select()
        .from(uts_account_import_outbox)
        .where(eq(uts_account_import_outbox.user_id, botId))
    ).toEqual([]);
  });
});
