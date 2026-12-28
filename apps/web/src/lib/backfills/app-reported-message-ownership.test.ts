import { eq } from 'drizzle-orm';
import { app_reported_messages, cliSessions } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { backfillAppReportedMessageOwnershipBatch } from './app-reported-message-ownership';

beforeEach(async () => {
  await cleanupDbForTest();
});

describe('backfillAppReportedMessageOwnershipBatch', () => {
  it('attributes unattributed session-linked reports and leaves unlinked or already owned rows alone', async () => {
    const user = await insertTestUser();
    const other = await insertTestUser();
    const [userSession] = await db
      .insert(cliSessions)
      .values({ kilo_user_id: user.id, title: 'User session' })
      .returning({ id: cliSessions.session_id });
    const [otherSession] = await db
      .insert(cliSessions)
      .values({ kilo_user_id: other.id, title: 'Other session' })
      .returning({ id: cliSessions.session_id });

    await db.insert(app_reported_messages).values([
      {
        kilo_user_id: null,
        cli_session_id: userSession!.id,
        report_type: 'unparsed',
        message: { text: 'Legacy user report' },
        signature: { detail: 'string' },
      },
      {
        kilo_user_id: null,
        cli_session_id: otherSession!.id,
        report_type: 'unparsed',
        message: { text: 'Legacy other report' },
        signature: { detail: 'string' },
      },
      {
        kilo_user_id: null,
        cli_session_id: null,
        report_type: 'unstyled',
        message: { text: 'Unlinked report' },
        signature: { detail: 'string' },
      },
      {
        kilo_user_id: other.id,
        cli_session_id: userSession!.id,
        report_type: 'unparsed',
        message: { text: 'Already owned report' },
        signature: { detail: 'string' },
      },
    ]);

    await expect(backfillAppReportedMessageOwnershipBatch()).resolves.toEqual({
      processed: 2,
      remaining: false,
    });

    const rows = await db.select().from(app_reported_messages);
    const byMessage = new Map(
      rows.map(row => [(row.message as { text: string }).text, row] as const)
    );
    expect(byMessage.get('Legacy user report')?.kilo_user_id).toBe(user.id);
    expect(byMessage.get('Legacy other report')?.kilo_user_id).toBe(other.id);
    expect(byMessage.get('Unlinked report')?.kilo_user_id).toBeNull();
    expect(byMessage.get('Already owned report')?.kilo_user_id).toBe(other.id);

    await expect(backfillAppReportedMessageOwnershipBatch()).resolves.toEqual({
      processed: 0,
      remaining: false,
    });
    const afterSecondRun = await db
      .select({ kilo_user_id: app_reported_messages.kilo_user_id })
      .from(app_reported_messages)
      .where(eq(app_reported_messages.cli_session_id, otherSession!.id));
    expect(afterSecondRun).toEqual([{ kilo_user_id: other.id }]);
  });
});
