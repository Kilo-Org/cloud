import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import {
  kilocode_users,
  uts_account_import_outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { keyUtsImportSubjects } from '@kilocode/web-shared/lib/uts-bff/account-import-key';
import { clearUtsAccountRecoveryInWeb } from '@kilocode/web-shared/lib/uts-bff/credential-recovery-clear';
import { insertTestUser as seedUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const flags = {
  browserSessions: process.env.UTS_BROWSER_SESSIONS,
};

const fixtureIds: string[] = [];

async function insertTestUser(email: string) {
  const user = await seedUser({ google_user_email: email });
  fixtureIds.push(user.id);
  return user;
}

async function subjectKey(userId: string) {
  const [key] = await keyUtsImportSubjects([userId]);
  if (!key) throw new Error('missing UTS import subject key');
  return key.subject_key;
}

function restore(key: string, value: string | undefined) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

beforeEach(() => {
  process.env.UTS_BROWSER_SESSIONS = 'on';
});

afterEach(async () => {
  restore('UTS_BROWSER_SESSIONS', flags.browserSessions);
  const ids = fixtureIds.splice(0);
  if (ids.length === 0) return;
  await db.delete(uts_account_import_outbox).where(inArray(uts_account_import_outbox.user_id, ids));
  await db.delete(uts_web_authority_intents).where(inArray(uts_web_authority_intents.subject, ids));
  await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, ids));
});

async function seedIntent(
  subject: string,
  phase: 'reserved' | 'prepared' | 'committed' | 'aborted',
  recoveryRequired: boolean
) {
  await db.insert(uts_web_authority_intents).values({
    subject,
    intent_id: randomUUID(),
    phase,
    request: {},
    batch_digest: 'recovery-clear-fixture-digest',
    lease_id: randomUUID(),
    due_at: new Date().toISOString(),
    recovery_required: recoveryRequired,
  });
}

describe('clearUtsAccountRecoveryInWeb', () => {
  it('drops the dead events, advances the version and reopens the refused and conflicted imports', async () => {
    const conflicted = await insertTestUser(`${randomUUID()}@example.com`);
    const refused = await insertTestUser(`${randomUUID()}@example.com`);
    const other = await insertTestUser(`${randomUUID()}@example.com`);
    const dead = randomUUID();
    const live = randomUUID();
    const organization = randomUUID();
    const foreign = randomUUID();
    await db.insert(uts_web_authority_outbox).values([
      {
        operation_id: dead,
        stream: 'user',
        subject: conflicted.id,
        source_version: 5,
        kind: 'unblock',
        body: {},
        dead_reason: 'credential_recovery_required',
      },
      {
        operation_id: live,
        stream: 'user',
        subject: conflicted.id,
        source_version: 6,
        kind: 'unblock',
        body: {},
      },
      {
        operation_id: organization,
        stream: 'organization',
        subject: conflicted.id,
        source_version: 5,
        kind: 'sso-organization',
        body: {},
        dead_reason: 'credential_recovery_required',
      },
      {
        operation_id: foreign,
        stream: 'user',
        subject: other.id,
        source_version: 5,
        kind: 'unblock',
        body: {},
        dead_reason: 'credential_recovery_required',
      },
    ]);
    await db.insert(uts_web_authority_versions).values([
      { stream: 'user', subject: conflicted.id, source_version: 7 },
      { stream: 'user', subject: refused.id, source_version: 11 },
      { stream: 'user', subject: other.id, source_version: 13 },
    ]);
    await db.insert(uts_account_import_outbox).values([
      {
        subject_key: await subjectKey(conflicted.id),
        user_id: conflicted.id,
        source_version: 4,
        status: 'conflict',
        attempts: 3,
        last_outcome: 'conflict',
        available_at: new Date('2099-01-01T00:00:00Z'),
      },
      {
        subject_key: await subjectKey(refused.id),
        user_id: refused.id,
        source_version: 9,
        status: 'refused',
        attempts: 2,
        last_outcome: 'refused',
        available_at: new Date('2099-01-01T00:00:00Z'),
      },
      {
        subject_key: await subjectKey(other.id),
        user_id: other.id,
        source_version: 13,
        status: 'completed',
        attempts: 0,
        last_outcome: 'imported',
        available_at: new Date('2020-01-01T00:00:00Z'),
      },
    ]);

    const conflictedVersion = await clearUtsAccountRecoveryInWeb(conflicted.id, {
      replayed: false,
    });
    const refusedVersion = await clearUtsAccountRecoveryInWeb(refused.id, { replayed: false });

    expect(conflictedVersion).toBeGreaterThan(7);
    expect(refusedVersion).toBeGreaterThan(11);
    expect(
      (
        await db
          .select({ operation_id: uts_web_authority_outbox.operation_id })
          .from(uts_web_authority_outbox)
          .where(inArray(uts_web_authority_outbox.subject, [conflicted.id, other.id]))
      )
        .map(row => row.operation_id)
        .sort()
    ).toEqual([live, organization, foreign].sort());
    expect(
      await db
        .select({ operation_id: uts_web_authority_outbox.operation_id })
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.operation_id, dead))
    ).toEqual([]);
    expect(
      await db
        .select({ version: uts_web_authority_versions.source_version })
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, conflicted.id))
    ).toEqual([{ version: conflictedVersion }]);

    for (const [user, version] of [
      [conflicted, conflictedVersion],
      [refused, refusedVersion],
    ] as const) {
      const [row] = await db
        .select()
        .from(uts_account_import_outbox)
        .where(eq(uts_account_import_outbox.user_id, user.id));
      expect(row).toMatchObject({
        status: 'pending',
        attempts: 0,
        last_outcome: null,
        claim_id: null,
        signaled_during_claim: false,
        source_version: version,
      });
      expect(row.available_at.getTime()).toBeLessThanOrEqual(Date.now());
    }
    expect(
      await db
        .select()
        .from(uts_account_import_outbox)
        .where(eq(uts_account_import_outbox.user_id, other.id))
    ).toEqual([
      expect.objectContaining({
        status: 'completed',
        last_outcome: 'imported',
        source_version: 13,
      }),
    ]);
  });

  it('resets a claimed import in flight on a first clear', async () => {
    const subject = await insertTestUser(`${randomUUID()}@example.com`);
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: subject.id,
      source_version: 21,
    });
    await db.insert(uts_account_import_outbox).values({
      subject_key: await subjectKey(subject.id),
      user_id: subject.id,
      source_version: 21,
      status: 'pending',
      attempts: 1,
      claim_id: randomUUID(),
      available_at: new Date('2099-01-01T00:00:00Z'),
    });
    const version = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: false });
    expect(version).toBeGreaterThan(21);
    const [row] = await db
      .select()
      .from(uts_account_import_outbox)
      .where(eq(uts_account_import_outbox.user_id, subject.id));
    expect(row).toMatchObject({
      status: 'pending',
      attempts: 0,
      last_outcome: null,
      claim_id: null,
      signaled_during_claim: false,
      source_version: version,
    });
    expect(row?.available_at.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('re-enforces a Web access block that committed while UTS was clearing', async () => {
    const subject = await insertTestUser(`${randomUUID()}@example.com`);
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString(), blocked_reason: 'abuse' })
      .where(eq(kilocode_users.id, subject.id));
    const version = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: false });
    const queued = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, subject.id));
    expect(queued).toEqual([
      expect.objectContaining({
        kind: 'revoke',
        dead_reason: null,
        body: { actor: 'system:credential-recovery-clear', reason: 'access_block' },
      }),
    ]);
    expect(queued[0]?.source_version).toBe(version);
  });

  it('never tombstones UTS for an unconfirmed deletion request', async () => {
    const subject = await insertTestUser(`${randomUUID()}@example.com`);
    await db
      .update(kilocode_users)
      .set({ account_deletion_requested_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, subject.id));
    await db.insert(uts_web_authority_outbox).values({
      operation_id: randomUUID(),
      stream: 'user',
      subject: subject.id,
      source_version: 5,
      kind: 'unblock',
      body: {},
      dead_reason: 'credential_recovery_required',
    });
    await db.insert(uts_account_import_outbox).values({
      subject_key: await subjectKey(subject.id),
      user_id: subject.id,
      source_version: 6,
      status: 'conflict',
      attempts: 2,
      last_outcome: 'conflict',
    });
    const version = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: false });
    expect(version).toBeNull();
    expect(
      await db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, subject.id))
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(uts_account_import_outbox)
        .where(eq(uts_account_import_outbox.user_id, subject.id))
    ).toEqual([
      expect.objectContaining({ status: 'conflict', last_outcome: 'conflict', source_version: 6 }),
    ]);
  });

  it('clears an in-flight claim on a replay that finds a claimed import', async () => {
    const subject = await insertTestUser(`${randomUUID()}@example.com`);
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: subject.id,
      source_version: 31,
    });
    await db.insert(uts_account_import_outbox).values({
      subject_key: await subjectKey(subject.id),
      user_id: subject.id,
      source_version: 31,
      status: 'pending',
      attempts: 1,
      claim_id: randomUUID(),
      signaled_during_claim: true,
    });
    const version = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: true });
    expect(version).toBeGreaterThan(31);
    expect(
      await db
        .select()
        .from(uts_account_import_outbox)
        .where(eq(uts_account_import_outbox.user_id, subject.id))
    ).toEqual([
      expect.objectContaining({
        status: 'pending',
        attempts: 0,
        claim_id: null,
        signaled_during_claim: false,
        source_version: version,
      }),
    ]);
  });

  it('clears a committed recovery-required hold intent for a hold-enrolled subject', async () => {
    const subject = await insertTestUser(`${randomUUID()}@example.com`);
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: subject.id,
      source_version: 30,
      hold_required: true,
    });
    await seedIntent(subject.id, 'committed', true);
    const version = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: false });
    expect(version).toBeGreaterThan(30);
    expect(
      await db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject.id))
    ).toEqual([]);
    expect(
      await db
        .select({
          source_version: uts_web_authority_versions.source_version,
          hold_required: uts_web_authority_versions.hold_required,
        })
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, subject.id))
    ).toEqual([{ source_version: version, hold_required: true }]);
    const replay = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: true });
    expect(replay).toBe(version);
  });

  it('detects and clears a committed recovery-required hold intent on replay', async () => {
    const subject = await insertTestUser(`${randomUUID()}@example.com`);
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: subject.id,
      source_version: 40,
      hold_required: true,
    });
    await seedIntent(subject.id, 'committed', true);
    const version = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: true });
    expect(version).toBeGreaterThan(40);
    expect(
      await db
        .select()
        .from(uts_web_authority_intents)
        .where(eq(uts_web_authority_intents.subject, subject.id))
    ).toEqual([]);
  });

  it('re-enforces an access_block revoke for a blocked hold-enrolled subject', async () => {
    const subject = await insertTestUser(`${randomUUID()}@example.com`);
    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString(), blocked_reason: 'abuse' })
      .where(eq(kilocode_users.id, subject.id));
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: subject.id,
      source_version: 50,
      hold_required: true,
    });
    await seedIntent(subject.id, 'committed', true);
    const version = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: false });
    expect(version).toBeGreaterThan(50);
    expect(
      await db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, subject.id))
    ).toEqual([
      expect.objectContaining({
        kind: 'revoke',
        source_version: version,
        body: { actor: 'system:credential-recovery-clear', reason: 'access_block' },
      }),
    ]);
    expect(
      await db
        .select({ hold_required: uts_web_authority_versions.hold_required })
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, subject.id))
    ).toEqual([{ hold_required: true }]);
  });

  it.each([false, true])(
    'fails closed when a non-quarantined intent remains (replayed: %s)',
    async replayed => {
      const subject = await insertTestUser(`${randomUUID()}@example.com`);
      await db.insert(uts_web_authority_versions).values({
        stream: 'user',
        subject: subject.id,
        source_version: 60,
        hold_required: true,
      });
      await seedIntent(subject.id, 'prepared', true);
      await expect(clearUtsAccountRecoveryInWeb(subject.id, { replayed })).rejects.toThrow(
        /Unresolved Web authority intent/
      );
      expect(
        await db
          .select({ version: uts_web_authority_versions.source_version })
          .from(uts_web_authority_versions)
          .where(eq(uts_web_authority_versions.subject, subject.id))
      ).toEqual([{ version: 60 }]);
      expect(
        await db
          .select({ phase: uts_web_authority_intents.phase })
          .from(uts_web_authority_intents)
          .where(eq(uts_web_authority_intents.subject, subject.id))
      ).toEqual([{ phase: 'prepared' }]);
    }
  );

  it('is a no-op on replay: no version bump and no rescheduled import', async () => {
    const subject = await insertTestUser(`${randomUUID()}@example.com`);
    await db.insert(uts_web_authority_versions).values({
      stream: 'user',
      subject: subject.id,
      source_version: 17,
    });
    await db.insert(uts_account_import_outbox).values({
      subject_key: await subjectKey(subject.id),
      user_id: subject.id,
      source_version: 4,
      status: 'conflict',
      attempts: 3,
      last_outcome: 'conflict',
    });
    const first = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: false });
    const [repaired] = await db
      .select()
      .from(uts_account_import_outbox)
      .where(eq(uts_account_import_outbox.user_id, subject.id));
    const replay = await clearUtsAccountRecoveryInWeb(subject.id, { replayed: true });
    expect(replay).toBe(first);
    expect(
      await db
        .select({ version: uts_web_authority_versions.source_version })
        .from(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, subject.id))
    ).toEqual([{ version: first }]);
    expect(
      await db
        .select()
        .from(uts_account_import_outbox)
        .where(eq(uts_account_import_outbox.user_id, subject.id))
    ).toEqual([
      expect.objectContaining({
        status: 'pending',
        attempts: 0,
        available_at: repaired?.available_at,
        source_version: repaired?.source_version,
      }),
    ]);
  });
});
