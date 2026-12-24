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
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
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

  it('claims an urgent revocation behind a non-urgent backlog larger than the candidate window', async () => {
    const nonUrgentCount = 140;
    const subjects = Array.from({ length: nonUrgentCount + 1 }, () => {
      const subject = `fixture-urgent-${randomUUID()}`;
      fixtureIds.push(subject);
      return subject;
    });
    const urgentId = randomUUID();
    const now = Date.now();
    await db
      .insert(uts_web_authority_versions)
      .values(subjects.map(subject => ({ stream: 'user', subject, source_version: 1 })));
    await db.insert(uts_web_authority_outbox).values([
      ...subjects.slice(0, nonUrgentCount).map((subject, index) => ({
        operation_id: randomUUID(),
        stream: 'user',
        subject,
        source_version: 1,
        kind: 'email',
        body: { actor, primary_email: `fixture-${index}@example.invalid` },
        due_at: new Date(now - 7_200_000 + index).toISOString(),
      })),
      {
        operation_id: urgentId,
        stream: 'user',
        subject: subjects[nonUrgentCount]!,
        source_version: 1,
        kind: 'revoke',
        body: { actor, reason: 'access_block' },
        due_at: new Date(now - 3_600_000).toISOString(),
      },
    ]);
    const claimed: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          claimed.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ enabled: true, claimed: 16, done: 16 });
    expect(claimed).toContain(urgentId);
  });

  it('advances past blocked head rows to claim an eligible row behind the candidate window', async () => {
    const blockedCount = 140;
    const blockedSubjects = Array.from({ length: blockedCount }, () => {
      const subject = `fixture-blocked-${randomUUID()}`;
      fixtureIds.push(subject);
      return subject;
    });
    const eligibleSubject = `fixture-eligible-${randomUUID()}`;
    fixtureIds.push(eligibleSubject);
    const eligibleId = randomUUID();
    const now = Date.now();
    await db.insert(uts_web_authority_versions).values(
      [...blockedSubjects, eligibleSubject].map(subject => ({
        stream: 'user',
        subject,
        source_version: 2,
      }))
    );
    await db.insert(uts_web_authority_outbox).values([
      ...blockedSubjects.flatMap((subject, index) => [
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 2,
          kind: 'email',
          body: { actor, primary_email: `blocked-${index}@example.invalid` },
          due_at: new Date(now - 7_200_000 + index).toISOString(),
        },
        {
          operation_id: randomUUID(),
          stream: 'user',
          subject,
          source_version: 1,
          kind: 'credential-removal',
          body: { actor },
          due_at: new Date(now + 3_600_000).toISOString(),
          lease_id: randomUUID(),
        },
      ]),
      {
        operation_id: eligibleId,
        stream: 'user',
        subject: eligibleSubject,
        source_version: 1,
        kind: 'email',
        body: { actor, primary_email: 'eligible@example.invalid' },
        due_at: new Date(now - 3_600_000).toISOString(),
      },
    ]);
    const claimed: string[] = [];
    await expect(
      drainWebAuthority({
        send: async row => {
          claimed.push(row.operation_id);
          return { state: 'done' };
        },
      })
    ).resolves.toMatchObject({ enabled: true, claimed: 1, done: 1 });
    expect(claimed).toEqual([eligibleId]);
  });

  it('plans bounded candidate windows for the cron claim', async () => {
    const user = await insertTestUser();
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, user.id, {
        kind: 'revoke',
        body: { actor, reason: 'account_deleted' },
      })
    );
    const captured: { text: string; values: unknown[] }[] = [];
    const originalQuery = Client.prototype.query as unknown as (
      this: InstanceType<typeof Client>,
      ...args: unknown[]
    ) => unknown;
    let capturing = true;
    const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
      this: InstanceType<typeof Client>,
      ...args: unknown[]
    ) {
      const [config, values] = args;
      const text = typeof config === 'string' ? config : (config as { text?: unknown })?.text;
      const params =
        typeof config === 'string' ? values : ((config as { values?: unknown })?.values ?? values);
      if (capturing && typeof text === 'string' && text.includes('urgent_window')) {
        captured.push({ text, values: Array.isArray(params) ? params : [] });
      }
      return Reflect.apply(originalQuery, this, args);
    } as unknown as typeof Client.prototype.query);
    try {
      await expect(
        drainWebAuthority({ send: async () => ({ state: 'done' }) })
      ).resolves.toMatchObject({ enabled: true, claimed: 1, done: 1 });
    } finally {
      capturing = false;
      spy.mockRestore();
    }
    expect(captured).toHaveLength(1);
    const [statement] = captured;
    if (!statement) throw new Error('expected a cron claim query');
    const inlined = statement.text.replace(/\$(\d+)/g, (_match, index: string) => {
      const value = statement.values[Number(index) - 1];
      if (typeof value === 'number' || typeof value === 'boolean') return String(value);
      if (value === null) return 'NULL';
      if (value instanceof Date) return `'${value.toISOString()}'`;
      if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
      throw new Error(`unexpected query parameter: ${String(value)}`);
    });
    const plan = await db.execute(sql.raw(`EXPLAIN (FORMAT JSON) ${inlined}`));
    const planText = JSON.stringify(plan.rows);
    expect(planText).toContain('urgent_window');
    expect(planText).toContain('due_window');
    expect(planText).toContain('preselected');
  });
});
