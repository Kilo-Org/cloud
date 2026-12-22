import { app_reported_messages } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { generateMessageSignature } from '@/lib/app-reported-messages/messageSignature';
import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';
import type * as SentryModule from '@sentry/nextjs';

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<typeof SentryModule>('@sentry/nextjs'),
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

let user: User;

describe('app-reported-messages-router', () => {
  beforeAll(async () => {
    user = await insertTestUser({
      google_user_email: 'app-reported-messages@example.com',
      google_user_name: 'App Reported Messages User',
      is_admin: false,
    });
  });

  it('creates a row and returns report_id', async () => {
    const caller = await createCallerForUser(user.id);

    const message = { foo: 'bar', answer: 42 };
    const result = await caller.appReportedMessages.createReport({
      report_type: 'unparsed',
      message,
      cli_session_id: null,
      mode: 'code',
      model: 'openai/gpt-4.1',
    });

    expect(result).toEqual({ report_id: expect.any(String) });

    const [row] = await db
      .select()
      .from(app_reported_messages)
      .where(eq(app_reported_messages.report_id, result.report_id));

    expect(row).toBeDefined();
    expect(row.report_type).toBe('unparsed');
    expect(row.message).toEqual(message);
    expect(row.kilo_user_id).toBe(user.id);

    await db
      .delete(app_reported_messages)
      .where(eq(app_reported_messages.report_id, result.report_id));
  });

  it('persists signature computed from message (including nested JSON strings)', async () => {
    const caller = await createCallerForUser(user.id);

    const message = {
      payload: JSON.stringify({
        a: 1,
        b: '2',
        c: JSON.stringify({ ok: 'true', inner: JSON.stringify({ z: null }) }),
      }),
      notJson: '{ bad json }',
    };

    const expectedSignature = generateMessageSignature(message);
    const result = await caller.appReportedMessages.createReport({
      report_type: 'unstyled',
      message,
      cli_session_id: null,
      mode: 'ask',
      model: 'anthropic/claude-sonnet-4',
    });

    const [row] = await db
      .select({ signature: app_reported_messages.signature })
      .from(app_reported_messages)
      .where(eq(app_reported_messages.report_id, result.report_id));

    expect(row).toBeDefined();
    expect(row.signature).toEqual(expectedSignature);

    await db
      .delete(app_reported_messages)
      .where(eq(app_reported_messages.report_id, result.report_id));
  });

  it('supports cli_session_id null and mode/model null', async () => {
    const caller = await createCallerForUser(user.id);

    const message = { a: 'b' };
    const result = await caller.appReportedMessages.createReport({
      report_type: 'unparsed',
      message,
      cli_session_id: null,
      mode: null,
      model: null,
    });

    const [row] = await db
      .select({
        cli_session_id: app_reported_messages.cli_session_id,
        mode: app_reported_messages.mode,
        model: app_reported_messages.model,
      })
      .from(app_reported_messages)
      .where(eq(app_reported_messages.report_id, result.report_id));

    expect(row).toBeDefined();
    expect(row.cli_session_id).toBeNull();
    expect(row.mode).toBeNull();
    expect(row.model).toBeNull();

    await db
      .delete(app_reported_messages)
      .where(eq(app_reported_messages.report_id, result.report_id));
  });

  it('attributes reports to the authenticated caller and ignores spoofed owner fields', async () => {
    const other = await insertTestUser({
      google_user_email: 'app-reported-messages-other@example.com',
      google_user_name: 'Other User',
      is_admin: false,
    });
    const caller = await createCallerForUser(user.id);
    const input = {
      report_type: 'unparsed' as const,
      message: { text: 'owner check' },
      cli_session_id: null,
      mode: null,
      model: null,
      kilo_user_id: other.id,
    };

    const result = await caller.appReportedMessages.createReport(input);
    const [row] = await db
      .select({ kilo_user_id: app_reported_messages.kilo_user_id })
      .from(app_reported_messages)
      .where(eq(app_reported_messages.report_id, result.report_id));

    expect(row?.kilo_user_id).toBe(user.id);

    await db
      .delete(app_reported_messages)
      .where(eq(app_reported_messages.report_id, result.report_id));
  });

  it('never emits a synthetic canary report payload to observability sinks on success', async () => {
    const canary = 'CANARY_APP_REPORTED_MESSAGE_PAYLOAD_7f3a';
    const consoleSpies = (['log', 'info', 'warn', 'error'] as const).map(level =>
      jest.spyOn(console, level).mockImplementation(() => {})
    );
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected observability egress'));
    const sentry = jest.requireMock<typeof SentryModule>('@sentry/nextjs');
    const sentrySpies = [
      jest.spyOn(sentry, 'captureException').mockImplementation(() => ''),
      jest.spyOn(sentry, 'captureMessage').mockImplementation(() => ''),
    ];
    try {
      const caller = await createCallerForUser(user.id);
      const result = await caller.appReportedMessages.createReport({
        report_type: 'unparsed',
        message: { text: canary },
        cli_session_id: null,
        mode: null,
        model: null,
      });

      const [row] = await db
        .select({ message: app_reported_messages.message })
        .from(app_reported_messages)
        .where(eq(app_reported_messages.report_id, result.report_id));
      expect(row?.message).toEqual({ text: canary });
      const emitted = JSON.stringify([
        ...consoleSpies.flatMap(spy => spy.mock.calls),
        ...sentrySpies.flatMap(spy => spy.mock.calls),
        ...fetchSpy.mock.calls,
      ]);
      expect(emitted).not.toContain(canary);

      await db
        .delete(app_reported_messages)
        .where(eq(app_reported_messages.report_id, result.report_id));
    } finally {
      for (const spy of [...consoleSpies, ...sentrySpies, fetchSpy]) spy.mockRestore();
    }
  });

  it('never emits a synthetic canary report payload in failure-path observability', async () => {
    const canary = 'CANARY_APP_REPORTED_MESSAGE_FAILURE_2d8e';
    const consoleSpies = (['log', 'info', 'warn', 'error'] as const).map(level =>
      jest.spyOn(console, level).mockImplementation(() => {})
    );
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected observability egress'));
    const sentry = jest.requireMock<typeof SentryModule>('@sentry/nextjs');
    const sentrySpies = [
      jest.spyOn(sentry, 'captureException').mockImplementation(() => ''),
      jest.spyOn(sentry, 'captureMessage').mockImplementation(() => ''),
    ];
    try {
      const caller = await createCallerForUser(user.id);
      let failure: unknown;
      try {
        await caller.appReportedMessages.createReport({
          report_type: 'unparsed',
          message: { text: canary },
          cli_session_id: crypto.randomUUID(),
          mode: null,
          model: null,
        });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).not.toContain(canary);
      expect(JSON.stringify(failure)).not.toContain(canary);
      const emitted = JSON.stringify([
        ...consoleSpies.flatMap(spy => spy.mock.calls),
        ...sentrySpies.flatMap(spy => spy.mock.calls),
        ...fetchSpy.mock.calls,
      ]);
      expect(emitted).not.toContain(canary);
    } finally {
      for (const spy of [...consoleSpies, ...sentrySpies, fetchSpy]) spy.mockRestore();
    }
  });
});
