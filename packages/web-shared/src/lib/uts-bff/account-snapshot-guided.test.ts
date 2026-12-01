import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { kilocode_users, user_auth_provider } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { loadGuidedUtsAccountSnapshot, loadUtsAccountSnapshot } from './account-snapshot';

it('keeps the original app account and untouched methods with the verified new subject', async () => {
  const user = await insertTestUser({ google_user_email: 'guided-old-mailbox@example.test' });
  const oldSubject = randomUUID();
  const newSubject = randomUUID();
  const linkedAt = '2026-01-02T03:04:05.000Z';
  const githubSubject = randomUUID();
  try {
    await db.insert(user_auth_provider).values([
      {
        kilo_user_id: user.id,
        provider: 'linkedin',
        provider_account_id: oldSubject,
        created_at: linkedAt,
        email: 'different-provider-mailbox@example.test',
        avatar_url: '',
      },
      {
        kilo_user_id: user.id,
        provider: 'github',
        provider_account_id: githubSubject,
        email: user.google_user_email,
        avatar_url: '',
      },
    ]);
    expect(await loadUtsAccountSnapshot(user.id)).toMatchObject({
      outcome: 'unsupported_snapshot',
    });
    const initial = await loadGuidedUtsAccountSnapshot(user.id, { replacements: [] });
    expect(initial).toMatchObject({
      outcome: 'guided',
      pending: [{ provider: 'linkedin', oldSubject }],
      current: { needsMailbox: true },
    });
    const replacements = [{ provider: 'linkedin', oldSubject, subject: newSubject }] as const;
    const wrongMailbox = await loadGuidedUtsAccountSnapshot(user.id, {
      replacements,
      confirmedPrimaryEmail: 'different-provider-mailbox@example.test',
    });
    expect(wrongMailbox).toMatchObject({ outcome: 'guided', current: { needsMailbox: true } });
    const final = await loadGuidedUtsAccountSnapshot(user.id, {
      replacements,
      confirmedPrimaryEmail: user.google_user_email,
    });
    expect(final).toMatchObject({
      outcome: 'snapshot',
      snapshot: {
        app_user_id: user.id,
        primary_email: user.google_user_email,
        verified_identities: expect.arrayContaining([
          {
            provider: 'linkedin',
            provider_subject: newSubject,
            legacy_provider_subject: oldSubject,
            verified_email: null,
            workos_connection_id: null,
            linked_at: linkedAt,
          },
          expect.objectContaining({ provider: 'github', provider_subject: githubSubject }),
        ]),
      },
    });
    expect(
      await loadGuidedUtsAccountSnapshot(user.id, {
        replacements: [{ ...replacements[0], oldSubject: randomUUID() }],
        confirmedPrimaryEmail: user.google_user_email,
      })
    ).toMatchObject({ outcome: 'unsupported_snapshot' });
    expect(
      await db.query.user_auth_provider.findFirst({
        where: eq(user_auth_provider.provider_account_id, oldSubject),
      })
    ).toMatchObject({ kilo_user_id: user.id, provider_account_id: oldSubject });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'owned fixture block' })
      .where(eq(kilocode_users.id, user.id));
    expect(await loadGuidedUtsAccountSnapshot(user.id, { replacements })).toMatchObject({
      outcome: 'no_available_account',
    });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: null, account_deletion_requested_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, user.id));
    expect(await loadGuidedUtsAccountSnapshot(user.id, { replacements })).toMatchObject({
      outcome: 'no_available_account',
    });
  } finally {
    await db.delete(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, user.id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});
