import { describe, expect, it, afterEach } from '@jest/globals';
import { eq, sql } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { setAdminStepUpEnabledForTest } from '@kilocode/web-shared/lib/config.server';
import { createBearerCallerForUser, createSessionCallerForUser } from '@/routers/test-utils';

const createdUserIds: string[] = [];

function setStepUpEnabled(enabled: boolean): void {
  setAdminStepUpEnabledForTest(enabled);
}

async function admin() {
  const user = await insertTestUser({ is_admin: true, web_session_pepper: 'router-pepper' });
  createdUserIds.push(user.id);
  return user;
}

async function withoutProofsTable<T>(run: () => Promise<T>): Promise<T> {
  const hidden = `session_step_up_proofs_hidden_${crypto.randomUUID().replaceAll('-', '')}`;
  await db.execute(sql.raw(`ALTER TABLE session_step_up_proofs RENAME TO ${hidden}`));
  try {
    return await run();
  } finally {
    await db.execute(sql.raw(`ALTER TABLE ${hidden} RENAME TO session_step_up_proofs`));
  }
}

afterEach(async () => {
  setAdminStepUpEnabledForTest(undefined);

  for (const userId of createdUserIds.splice(0)) {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
  }
});

describe('stepUp.getStatus', () => {
  it('returns an off placeholder without touching step-up tables', async () => {
    setStepUpEnabled(false);

    const user = await admin();
    const caller = await createSessionCallerForUser(user.id);

    const status = await withoutProofsTable(() => caller.stepUp.getStatus());

    expect(status).toMatchObject({
      status: { status: 'absent' },
      enrolled: false,
      fresh: false,
      sessionBound: true,
    });
    expect(status).not.toHaveProperty('mode');
    expect(status).not.toHaveProperty('enrollmentEnabled');
  });

  it('returns an unavailable placeholder when the status read fails while on', async () => {
    setStepUpEnabled(true);

    const user = await admin();
    const caller = await createSessionCallerForUser(user.id);

    const status = await withoutProofsTable(() => caller.stepUp.getStatus());

    expect(status).toMatchObject({
      status: { status: 'absent' },
      unavailable: true,
      fresh: false,
      sessionBound: true,
    });
  });

  it('refuses a bearer credential whether or not step-up is on', async () => {
    for (const value of [true, false]) {
      setStepUpEnabled(value);

      const user = await admin();
      const caller = await createBearerCallerForUser(user.id);

      await expect(caller.stepUp.getStatus()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
      });
    }
  });

  it('answers a legacy session without a session id so the dialog can ask it to sign in again', async () => {
    setStepUpEnabled(true);

    const user = await admin();
    const caller = await createSessionCallerForUser(user.id, { webSessionId: '' });

    await expect(caller.stepUp.getStatus()).resolves.toMatchObject({
      sessionBound: false,
      fresh: false,
      status: { status: 'session_unbound' },
    });
  });

  it('refuses a session whose pepper was revoked on the primary', async () => {
    setStepUpEnabled(false);

    const user = await admin();
    const caller = await createSessionCallerForUser(user.id, { webSessionPepper: 'stale-pepper' });

    await expect(caller.stepUp.getStatus()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Reauthentication required',
    });
  });
});
