import { afterEach, describe, expect, it } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import { inArray } from 'drizzle-orm';
import { uts_account_import_outbox, uts_web_authority_outbox } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { keyUtsImportSubjects } from '@kilocode/web-shared/lib/uts-bff/account-import-key';
import { insertTestUser as seedUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { isUtsRecoveryRequired } from './uts-recovery-state';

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
});

describe('isUtsRecoveryRequired', () => {
  it('reports a user authority event dead-lettered on credential_recovery_required', async () => {
    const user = await insertTestUser();
    await db.insert(uts_web_authority_outbox).values({
      operation_id: randomUUID(),
      stream: 'user',
      subject: user.id,
      source_version: 3,
      kind: 'credential-removal',
      body: {},
      dead_reason: 'credential_recovery_required',
    });

    expect(await isUtsRecoveryRequired(user.id)).toBe(true);
  });

  it('reports an import that settled as a credential_recovery_required conflict', async () => {
    const user = await insertTestUser();
    await db.insert(uts_account_import_outbox).values({
      subject_key: await subjectKey(user.id),
      user_id: user.id,
      source_version: 2,
      status: 'conflict',
      last_outcome: 'credential_recovery_required',
    });

    expect(await isUtsRecoveryRequired(user.id)).toBe(true);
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

    expect(await isUtsRecoveryRequired(user.id)).toBe(false);
  });
});
