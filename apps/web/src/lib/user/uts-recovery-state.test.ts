import { afterEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import {
  uts_account_import_outbox,
  uts_web_authority_intents,
  uts_web_authority_outbox,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { keyUtsImportSubjects } from '@kilocode/web-shared/lib/uts-bff/account-import-key';
import { insertTestUser as seedUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { utsRecoveryState } from './uts-recovery-state';

const fixtureIds: string[] = [];

async function insertTestUser() {
  const user = await seedUser({ google_user_email: `${randomUUID()}@example.com` });
  fixtureIds.push(user.id);
  return user;
}

async function subjectKey(userId: string) {
  const [key] = await keyUtsImportSubjects([userId]);
  if (!key) throw new Error('missing UTS import subject key');
  return key.subject_key;
}

afterEach(async () => {
  const ids = fixtureIds.splice(0);
  if (ids.length === 0) return;
  await db.delete(uts_account_import_outbox).where(inArray(uts_account_import_outbox.user_id, ids));
  await db.delete(uts_web_authority_outbox).where(inArray(uts_web_authority_outbox.subject, ids));
  await db.delete(uts_web_authority_intents).where(inArray(uts_web_authority_intents.subject, ids));
});

async function insertDeadAuthorityEvent(userId: string) {
  await db.insert(uts_web_authority_outbox).values({
    operation_id: randomUUID(),
    stream: 'user',
    subject: userId,
    source_version: 3,
    kind: 'credential-removal',
    body: {},
    dead_reason: 'credential_recovery_required',
  });
}

async function insertHoldIntent(
  userId: string,
  phase: 'reserved' | 'prepared' | 'committed' | 'aborted',
  recoveryRequired: boolean
) {
  await db.insert(uts_web_authority_intents).values({
    subject: userId,
    intent_id: randomUUID(),
    phase,
    request: {},
    batch_digest: phase === 'prepared' || phase === 'committed' ? 'digest' : null,
    lease_id: randomUUID(),
    due_at: new Date().toISOString(),
    recovery_required: recoveryRequired,
  });
}

async function insertRefusedImport(userId: string) {
  await db.insert(uts_account_import_outbox).values({
    subject_key: await subjectKey(userId),
    user_id: userId,
    source_version: 2,
    status: 'conflict',
    last_outcome: 'credential_recovery_required',
  });
}

describe('utsRecoveryState', () => {
  it('reports a user authority event dead-lettered on credential_recovery_required as quarantined', async () => {
    const user = await insertTestUser();
    await insertDeadAuthorityEvent(user.id);

    expect(await utsRecoveryState(user.id)).toBe('quarantined');
  });

  it('reports a committed recovery-required hold intent as quarantined', async () => {
    const user = await insertTestUser();
    await insertHoldIntent(user.id, 'committed', true);

    expect(await utsRecoveryState(user.id)).toBe('quarantined');
  });

  it('ignores other hold intent phases and committed intents without recovery', async () => {
    const user = await insertTestUser();
    for (const [phase, recovery] of [
      ['reserved', false],
      ['prepared', true],
      ['aborted', false],
      ['committed', false],
    ] as const) {
      const other = await insertTestUser();
      await insertHoldIntent(other.id, phase, recovery);
      expect({ phase, recovery, state: await utsRecoveryState(other.id) }).toEqual({
        phase,
        recovery,
        state: 'none',
      });
    }
    expect(await utsRecoveryState(user.id)).toBe('none');
  });

  it('reports only a credential_recovery_required import conflict as import_refused', async () => {
    const user = await insertTestUser();
    await insertRefusedImport(user.id);

    expect(await utsRecoveryState(user.id)).toBe('import_refused');
  });

  it('reports quarantined when both the dead event and the refused import exist', async () => {
    const user = await insertTestUser();
    await insertDeadAuthorityEvent(user.id);
    await insertRefusedImport(user.id);

    expect(await utsRecoveryState(user.id)).toBe('quarantined');
  });

  it('ignores live events, other dead reasons, other streams and other import outcomes', async () => {
    const user = await insertTestUser();
    await db.insert(uts_web_authority_outbox).values([
      {
        operation_id: randomUUID(),
        stream: 'user',
        subject: user.id,
        source_version: 1,
        kind: 'credential-removal',
        body: {},
      },
      {
        operation_id: randomUUID(),
        stream: 'user',
        subject: user.id,
        source_version: 2,
        kind: 'unblock',
        body: {},
        dead_reason: 'rejected',
      },
      {
        operation_id: randomUUID(),
        stream: 'organization',
        subject: user.id,
        source_version: 3,
        kind: 'sso-organization',
        body: {},
        dead_reason: 'credential_recovery_required',
      },
    ]);
    await db.insert(uts_account_import_outbox).values({
      subject_key: await subjectKey(user.id),
      user_id: user.id,
      source_version: 2,
      status: 'conflict',
      last_outcome: 'conflict',
    });

    expect(await utsRecoveryState(user.id)).toBe('none');
  });
});
