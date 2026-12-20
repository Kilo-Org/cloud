import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { eq, inArray, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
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
  lockWebAuthoritySenderFence,
  revokeInternalReadProxyForSubjects,
  UnfencedWebAuthorityWriterError,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import {
  createWebAuthoritySender,
  drainWebAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { blockUser } from './block';

const browserSessions = process.env.UTS_BROWSER_SESSIONS;
const hold = process.env.UTS_WEB_AUTHORITY_HOLD;
const actor = 'system:proof';
const fixtureIds: string[] = [];

async function insertTestUser() {
  const user = await seedUser();
  fixtureIds.push(user.id);
  return user;
}

beforeEach(() => {
  process.env.UTS_BROWSER_SESSIONS = 'on';
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
});

afterEach(async () => {
  if (browserSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = browserSessions;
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
      const deadLogs = warn.mock.calls.filter(
        ([line]) => line === '[uts-web-authority] operation dead-lettered'
      );
      expect(deadLogs).toEqual([
        [
          '[uts-web-authority] operation dead-lettered',
          expect.objectContaining({ deadReason: 'invalid_event', kind: 'revoke', attempts: 1 }),
        ],
      ]);
      expect(deadLogs[0][1]).toMatchObject({ operationId: expect.any(String) });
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
      const deadLogs = warn.mock.calls.filter(
        ([line]) => line === '[uts-web-authority] operation dead-lettered'
      );
      expect(deadLogs).toEqual([
        [
          '[uts-web-authority] operation dead-lettered',
          expect.objectContaining({ deadReason: 'invalid_event', kind: 'unknown', attempts: 1 }),
        ],
      ]);
      expect(deadLogs[0][1]).toMatchObject({ operationId: expect.any(String) });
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
        warn.mock.calls.filter(([line]) => line === '[uts-web-authority] operation dead-lettered')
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

  it('rejects an unmarked writer without waiting for the sender lock', async () => {
    const user = await insertTestUser();
    const locked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await lockWebAuthoritySenderFence(tx);
      locked.resolve();
      await release.promise;
    });
    let submission: Promise<void> | undefined;
    try {
      await locked.promise;
      submission = db.transaction(tx =>
        enqueueUserAuthority(tx, user.id, {
          kind: 'revoke',
          body: { actor, reason: 'access_block' },
        })
      );
      await expect(Promise.race([submission, sleep(1500, 'lock taken')])).rejects.toBeInstanceOf(
        UnfencedWebAuthorityWriterError
      );
    } finally {
      release.resolve();
      await Promise.allSettled([holder, submission]);
    }
  });

  it('leaves the legacy mutation in place without creating an event while copy is off', async () => {
    process.env.UTS_BROWSER_SESSIONS = 'off';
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

  it('preselects a bounded candidate window before sorting cron claims', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
      })
    );
    const dialect = new PgDialect();
    const statements: string[] = [];
    const originalTransaction = db.transaction.bind(db);
    const transaction = jest.spyOn(db, 'transaction').mockImplementation((async (
      callback: (tx: unknown) => Promise<unknown>
    ) => {
      return originalTransaction(async tx => {
        const originalExecute = tx.execute.bind(tx);
        tx.execute = ((statement: Parameters<typeof tx.execute>[0]) => {
          statements.push(dialect.sqlToQuery(statement).sql);
          return originalExecute(statement);
        }) as typeof tx.execute;
        return callback(tx);
      });
    }) as unknown as typeof db.transaction);
    try {
      await expect(
        drainWebAuthority({ send: async () => ({ state: 'done' }) })
      ).resolves.toMatchObject({ claimed: 1, done: 1 });
    } finally {
      transaction.mockRestore();
    }
    const claim = statements.find(statement => statement.includes('FOR UPDATE OF v'));
    expect(claim).toContain('candidate_subjects');
    expect(claim).toContain('due_window');
    expect(claim).toContain('urgent_window');
  });

  it('claims urgent due revocations ahead of a larger non-urgent backlog', async () => {
    const fillerSubjects = Array.from({ length: 256 }, () => randomUUID());
    const urgentSubject = randomUUID();
    fixtureIds.push(...fillerSubjects, urgentSubject);
    const fillerStart = Date.now() - 24 * 60 * 60 * 1000;
    await db.insert(uts_web_authority_versions).values(
      [...fillerSubjects, urgentSubject].map(subject => ({
        stream: 'user',
        subject,
        source_version: 1,
      }))
    );
    await db.insert(uts_web_authority_outbox).values([
      ...fillerSubjects.map((subject, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject,
        source_version: 2,
        kind: 'email',
        body: { actor, primary_email: 'fixture@example.invalid' },
        due_at: new Date(fillerStart + index * 1000).toISOString(),
      })),
      {
        operation_id: randomUUID(),
        stream: 'user',
        subject: urgentSubject,
        source_version: 2,
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
        due_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      },
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.subject);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ enabled: true, claimed: 16, done: 16 });
    expect(sent).toHaveLength(16);
    expect(sent).toContain(urgentSubject);
    expect(sent.filter(subject => fillerSubjects.includes(subject))).toHaveLength(15);
  });

  it('does not let one noisy backlog subject consume the cron candidate window', async () => {
    const noisySubject = randomUUID();
    const otherSubjects = Array.from({ length: 20 }, () => randomUUID());
    fixtureIds.push(noisySubject, ...otherSubjects);
    const noisyStart = Date.now() - 5 * 60 * 60 * 1000;
    const otherStart = Date.now() - 3 * 60 * 60 * 1000;
    await db.insert(uts_web_authority_versions).values(
      [noisySubject, ...otherSubjects].map(subject => ({
        stream: 'user',
        subject,
        source_version: 1,
      }))
    );
    await db.insert(uts_web_authority_outbox).values([
      ...Array.from({ length: 260 }, (_, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject: noisySubject,
        source_version: index + 2,
        kind: 'email',
        body: { actor, primary_email: `noisy-${index}@example.invalid` },
        due_at: new Date(noisyStart + index * 1000).toISOString(),
      })),
      ...otherSubjects.map((subject, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject,
        source_version: 2,
        kind: 'email',
        body: { actor, primary_email: 'fixture@example.invalid' },
        due_at: new Date(otherStart + index * 1000).toISOString(),
      })),
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.subject);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ enabled: true, claimed: 16, done: 16 });
    expect(new Set(sent).size).toBe(16);
    expect(sent).toContain(noisySubject);
    expect(sent).toContain(otherSubjects[0]);
  });

  it('skips due rows behind a retry-backoff predecessor when bounding the cron window', async () => {
    const blockedSubject = randomUUID();
    const readySubjects = Array.from({ length: 16 }, () => randomUUID());
    fixtureIds.push(blockedSubject, ...readySubjects);
    const blockedStart = Date.now() - 4 * 60 * 60 * 1000;
    const readyStart = Date.now() - 3 * 60 * 60 * 1000;
    await db.insert(uts_web_authority_versions).values(
      [blockedSubject, ...readySubjects].map(subject => ({
        stream: 'user',
        subject,
        source_version: 1,
      }))
    );
    await db.insert(uts_web_authority_outbox).values([
      {
        operation_id: randomUUID(),
        stream: 'user',
        subject: blockedSubject,
        source_version: 2,
        kind: 'email',
        body: { actor, primary_email: 'blocked@example.invalid' },
        due_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      },
      ...Array.from({ length: 260 }, (_, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject: blockedSubject,
        source_version: index + 3,
        kind: 'email',
        body: { actor, primary_email: `blocked-${index}@example.invalid` },
        due_at: new Date(blockedStart + index * 1000).toISOString(),
      })),
      ...readySubjects.map((subject, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject,
        source_version: 2,
        kind: 'email',
        body: { actor, primary_email: 'fixture@example.invalid' },
        due_at: new Date(readyStart + index * 1000).toISOString(),
      })),
    ]);
    const sent: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          sent.push(row.subject);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ enabled: true, claimed: 16, done: 16 });
    expect(new Set(sent)).toEqual(new Set(readySubjects));
  });

  it('falls back past locked candidate subjects when the bounded window is held', async () => {
    const lockedSubjects = Array.from({ length: 256 }, () => randomUUID());
    const freeSubjects = Array.from({ length: 16 }, () => randomUUID());
    fixtureIds.push(...lockedSubjects, ...freeSubjects);
    const lockedStart = Date.now() - 4 * 60 * 60 * 1000;
    const freeStart = Date.now() - 3 * 60 * 60 * 1000;
    await db.insert(uts_web_authority_versions).values(
      [...lockedSubjects, ...freeSubjects].map(subject => ({
        stream: 'user',
        subject,
        source_version: 1,
      }))
    );
    await db.insert(uts_web_authority_outbox).values([
      ...lockedSubjects.map((subject, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject,
        source_version: 2,
        kind: 'email',
        body: { actor, primary_email: 'fixture@example.invalid' },
        due_at: new Date(lockedStart + index * 1000).toISOString(),
      })),
      ...freeSubjects.map((subject, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject,
        source_version: 2,
        kind: 'email',
        body: { actor, primary_email: 'fixture@example.invalid' },
        due_at: new Date(freeStart + index * 1000).toISOString(),
      })),
    ]);
    const lockAcquired = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await tx.execute(sql`
        SELECT 1 FROM ${uts_web_authority_versions}
        WHERE subject IN (${sql.join(
          lockedSubjects.map(subject => sql`${subject}`),
          sql`, `
        )})
        FOR UPDATE
      `);
      lockAcquired.resolve();
      await release.promise;
    });
    try {
      await lockAcquired.promise;
      const sent: string[] = [];
      await expect(
        drainWebAuthority({
          send: async row => {
            sent.push(row.subject);
            return { state: 'done' };
          },
        })
      ).resolves.toMatchObject({ enabled: true, claimed: 16, done: 16 });
      expect(new Set(sent)).toEqual(new Set(freeSubjects));
    } finally {
      release.resolve();
      await holder;
    }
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
    process.env.UTS_BROWSER_SESSIONS = 'off';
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
    process.env.UTS_BROWSER_SESSIONS = 'off';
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
    process.env.UTS_BROWSER_SESSIONS = 'off';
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
    process.env.UTS_BROWSER_SESSIONS = 'on';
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
    process.env.UTS_BROWSER_SESSIONS = 'off';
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
});
