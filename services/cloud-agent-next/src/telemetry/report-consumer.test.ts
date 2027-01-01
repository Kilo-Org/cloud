import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cli_sessions_v2 } from '@kilocode/db/schema';
import { getWorkerDb } from '@kilocode/db/client';

vi.mock('../db/pg.js', () => ({
  getPgDb: vi.fn(() => ({})),
}));

vi.mock('./report-store.js', () => ({
  createCloudAgentReportStore: vi.fn(),
}));

import { getPgDb } from '../db/pg.js';
import { createCloudAgentReportStore } from './report-store.js';
import {
  CLOUD_AGENT_REPORT_QUEUE_NAMES,
  GLANCEABLE_REFRESH_TIMEOUT_MS,
  consumeCloudAgentReportBatch,
} from './report-consumer.js';

const report = {
  version: 1,
  type: 'run.state',
  occurredAt: '2026-05-26T08:00:00.000Z',
  session: { cloudAgentSessionId: 'agent_12345678-1234-4234-8234-123456789abc' },
  run: {
    messageId: 'msg_1',
    status: 'failed',
    terminalAt: '2026-05-26T08:04:00.000Z',
    failureStage: 'unknown',
    failureCode: 'unclassified',
  },
} as const;

const diagnostic = {
  errorMessageRedacted: 'The model provider is unavailable',
  errorExpiresAt: '2026-06-25T08:04:00.000Z',
};
const retiredFacts = { version: 1, sdkStatusCode: 503 };

function makeMessage(body: unknown, attempts = 1) {
  return { body, attempts, ack: vi.fn(), retry: vi.fn() };
}

const env = {
  HYPERDRIVE: { connectionString: 'postgres://test' },
} as never;

class DatabaseError extends Error {
  readonly code: string;

  constructor(code: string) {
    super('private database detail');
    this.name = 'error';
    this.code = code;
  }
}

class DrizzleQueryError extends Error {
  constructor(cause: unknown) {
    super('private query detail');
    this.cause = cause;
  }
}

describe('Cloud Agent report consumer', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('routes isolated development reporting queue messages', () => {
    expect(CLOUD_AGENT_REPORT_QUEUE_NAMES.has('cloud-agent-next-report-queue-dev')).toBe(true);
  });

  it('acks a valid saved report after its essential write completes', async () => {
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const message = makeMessage(report);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(saveReports).toHaveBeenCalledWith([report]);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('accepts a report carrying the provider responsibility', async () => {
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const providerReport = {
      ...report,
      run: {
        ...report.run,
        failureResponsibility: 'provider' as const,
        failureReason: 'provider_unavailable' as const,
      },
    };
    const message = makeMessage(providerReport);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(saveReports).toHaveBeenCalledExactlyOnceWith([providerReport]);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('accepts and saves a report carrying the dedicated compute account limit code', async () => {
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const quotaReport = {
      ...report,
      run: {
        ...report.run,
        failureStage: 'pre_dispatch' as const,
        failureCode: 'compute_account_limit_reached' as const,
        failureResponsibility: 'user' as const,
        failureReason: 'compute_account_limit_reached' as const,
      },
    };
    const message = makeMessage(quotaReport);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(saveReports).toHaveBeenCalledExactlyOnceWith([quotaReport]);
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('acks and drops a report with an unsupported responsibility value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const saveReports = vi.fn();
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const message = makeMessage({
      ...report,
      run: {
        ...report.run,
        failureResponsibility: 'provider_retired',
        failureReason: 'provider_unavailable',
      },
    });

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(saveReports).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Dropping malformed Cloud Agent report message', {
      issueCount: expect.any(Number),
    });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('acks an expired saved report after discarding retired diagnostic data', async () => {
    const saveReports = vi.fn().mockResolvedValueOnce([{ outcome: 'expired' }]);
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const expired = makeMessage({
      ...report,
      run: { ...report.run, diagnostic: { ...diagnostic, facts: retiredFacts } },
    });

    await consumeCloudAgentReportBatch(
      { messages: [expired] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(saveReports).toHaveBeenCalledExactlyOnceWith([
      {
        ...report,
        run: { ...report.run, diagnostic },
      },
    ]);
    expect(expired.ack).toHaveBeenCalledOnce();
    expect(expired.retry).not.toHaveBeenCalled();
  });

  it.each([1, 4])(
    'retries missing parents on delivery attempt %s using the queue policy',
    async attempt => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const saveReports = vi.fn().mockResolvedValueOnce([{ outcome: 'missing_parent' }]);
      vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
      const message = makeMessage({ ...report, run: { ...report.run, diagnostic } }, attempt);

      await consumeCloudAgentReportBatch(
        { messages: [message] } as unknown as MessageBatch<unknown>,
        env
      );

      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'Retrying Cloud Agent run report without a session anchor',
        {
          cloudAgentSessionId: report.session.cloudAgentSessionId,
          messageId: report.run.messageId,
          status: report.run.status,
          attempt,
        }
      );
      expect(message.retry).toHaveBeenCalledExactlyOnceWith();
      expect(message.ack).not.toHaveBeenCalled();
    }
  );

  it('acks a report whose parent identity conflicts without retrying', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const saveReports = vi.fn().mockResolvedValueOnce([{ outcome: 'conflict' }]);
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const message = makeMessage(report);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(error).toHaveBeenCalledWith(
      'Dropping Cloud Agent run report with conflicting session parent identity',
      {
        cloudAgentSessionId: report.session.cloudAgentSessionId,
        messageId: report.run.messageId,
      }
    );
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('continues the batch after a missing parent and acknowledges a later successful redelivery', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const saveReports = vi
      .fn()
      .mockResolvedValueOnce([
        { outcome: 'missing_parent' },
        { outcome: 'applied', changed: true },
        { outcome: 'expired' },
      ])
      .mockResolvedValueOnce([{ outcome: 'applied', changed: true }]);
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const missing = makeMessage(report);
    const applied = makeMessage(report);
    const expired = makeMessage(report);
    const malformed = makeMessage({ version: 99 });

    await consumeCloudAgentReportBatch(
      { messages: [missing, applied, expired, malformed] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(missing.retry).toHaveBeenCalledOnce();
    expect(missing.ack).not.toHaveBeenCalled();
    for (const message of [applied, expired, malformed]) {
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
    }
    const redelivery = makeMessage(report, 2);
    await consumeCloudAgentReportBatch(
      { messages: [redelivery] } as unknown as MessageBatch<unknown>,
      env
    );
    expect(redelivery.ack).toHaveBeenCalledOnce();
    expect(redelivery.retry).not.toHaveBeenCalled();
    expect(saveReports).toHaveBeenCalledTimes(2);
  });

  it('drops malformed messages without logging their body', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const saveReports = vi.fn();
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const message = makeMessage({ diagnostic: 'secret payload' });

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(saveReports).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('Dropping malformed Cloud Agent report message', {
      issueCount: expect.any(Number),
    });
  });

  it.each([
    { name: 'current', diagnostic },
    { name: 'older', diagnostic: { ...diagnostic, facts: retiredFacts } },
    {
      name: 'opaque retired data',
      diagnostic: { ...diagnostic, facts: 'discarded fixture payload' },
    },
    { name: 'null retired data', diagnostic: { ...diagnostic, facts: null } },
  ])(
    'preserves safe diagnostic text and typed outcomes for $name reports without retaining retired data',
    async ({ diagnostic: incomingDiagnostic }) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const saveReports = vi.fn(async (reports: unknown[]) =>
        reports.map(() => ({ outcome: 'applied' as const, changed: true }))
      );
      vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
      const message = makeMessage({
        ...report,
        run: { ...report.run, diagnostic: incomingDiagnostic },
      });

      await consumeCloudAgentReportBatch(
        { messages: [message] } as unknown as MessageBatch<unknown>,
        env
      );

      expect(saveReports).toHaveBeenCalledExactlyOnceWith([
        {
          ...report,
          run: { ...report.run, diagnostic },
        },
      ]);
      expect(warn).not.toHaveBeenCalled();
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
    }
  );

  it.each([
    { errorMessageRedacted: '' },
    { errorMessageRedacted: 'm'.repeat(4097) },
    { errorExpiresAt: 'invalid timestamp' },
    { errorExpiresAt: report.run.terminalAt },
    { errorExpiresAt: '2026-06-26T08:04:00.000Z' },
    { responseBody: 'private fixture output' },
  ])(
    'retains whole-diagnostic fallback for invalid message, expiry, or unknown content: %j',
    async invalidDiagnostic => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const saveReports = vi.fn(async (reports: unknown[]) =>
        reports.map(() => ({ outcome: 'applied' as const, changed: true }))
      );
      vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
      const message = makeMessage({
        ...report,
        run: {
          ...report.run,
          diagnostic: { ...diagnostic, facts: retiredFacts, ...invalidDiagnostic },
        },
      });

      await consumeCloudAgentReportBatch(
        { messages: [message] } as unknown as MessageBatch<unknown>,
        env
      );

      expect(saveReports).toHaveBeenCalledExactlyOnceWith([report]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        'Dropping invalid Cloud Agent report diagnostic',
        {
          cloudAgentSessionId: report.session.cloudAgentSessionId,
          messageId: report.run.messageId,
          issueCount: expect.any(Number),
          validationReasons: expect.any(Array),
        }
      );
      expect(warn.mock.calls[0]?.[1]).toMatchObject({
        cloudAgentSessionId: report.session.cloudAgentSessionId,
        messageId: report.run.messageId,
      });
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
    }
  );

  it('logs bounded diagnostic validation attribution without payload fields or values', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const message = makeMessage({
      ...report,
      run: {
        ...report.run,
        diagnostic: {
          ...diagnostic,
          facts: retiredFacts,
          firstUnknownField: 'private fixture value one',
          secondUnknownField: 'private fixture value two',
          thirdUnknownField: 'private fixture value three',
        },
      },
    });

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(saveReports).toHaveBeenCalledExactlyOnceWith([report]);
    expect(warn).toHaveBeenCalledOnce();
    const [eventName, attributes] = warn.mock.calls[0] ?? [];
    expect(eventName).toBe('Dropping invalid Cloud Agent report diagnostic');
    expect(attributes).toEqual({
      cloudAgentSessionId: report.session.cloudAgentSessionId,
      messageId: report.run.messageId,
      issueCount: expect.any(Number),
      validationReasons: ['unrecognized_keys'],
    });
    expect(attributes.issueCount).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(warn.mock.calls);
    for (const forbidden of [
      'firstUnknownField',
      'secondUnknownField',
      'thirdUnknownField',
      'private fixture value',
    ]) {
      expect(serialized).not.toContain(forbidden);
    }
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'missing terminal time',
      body: { ...report, run: { ...report.run, terminalAt: undefined } },
    },
    {
      name: 'invalid classification',
      body: {
        ...report,
        run: { ...report.run, failureStage: 'pre_dispatch', failureCode: 'assistant_error' },
      },
    },
    { name: 'unknown envelope field', body: { ...report, metadata: 'private fixture' } },
    {
      name: 'unknown session field',
      body: { ...report, session: { ...report.session, metadata: 'private fixture' } },
    },
    {
      name: 'unknown run field',
      body: { ...report, run: { ...report.run, metadata: 'private fixture' } },
    },
  ])('rejects $name even with retired diagnostic data', async ({ body }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const saveReports = vi.fn();
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const message = makeMessage({
      ...body,
      run: { ...body.run, diagnostic: { ...diagnostic, facts: retiredFacts } },
    });

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(saveReports).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith('Dropping malformed Cloud Agent report message', {
      issueCount: expect.any(Number),
    });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'data exception', code: '22P02', label: 'invalid text representation' },
    { name: 'integrity violation', code: '23514', label: 'check constraint violated' },
  ])('acks and logs a non-retryable PostgreSQL $name without retrying', async ({ code, label }) => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = Object.assign(new Error(`secret detail: ${label}`), {
      name: 'DatabaseError',
      code,
    });
    vi.mocked(createCloudAgentReportStore).mockReturnValue({
      saveReports: vi.fn(async () => [{ outcome: 'failed', error: failure }]),
    } as never);
    const message = makeMessage(report, 2);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'Dropping Cloud Agent report after non-retryable save failure',
      {
        reportType: report.type,
        cloudAgentSessionId: report.session.cloudAgentSessionId,
        messageId: report.run.messageId,
        attempt: 2,
        errorName: 'DatabaseError',
        sqlState: code,
      }
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain(label);
  });

  it('extracts a deterministic SQLSTATE from the cause chain and logs sanitized diagnostics', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new DrizzleQueryError(new DatabaseError('23505'));
    vi.mocked(createCloudAgentReportStore).mockReturnValue({
      saveReports: vi.fn(async () => [{ outcome: 'failed', error: failure }]),
    } as never);
    const message = makeMessage(report);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'Dropping Cloud Agent report after non-retryable save failure',
      {
        reportType: report.type,
        cloudAgentSessionId: report.session.cloudAgentSessionId,
        messageId: report.run.messageId,
        attempt: 1,
        errorName: 'DrizzleQueryError',
        sqlState: '23505',
      }
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain('private');
  });

  it('uses the constructor class name for a pg wire-label DatabaseError', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new DatabaseError('22P02');
    vi.mocked(createCloudAgentReportStore).mockReturnValue({
      saveReports: vi.fn(async () => [{ outcome: 'failed', error: failure }]),
    } as never);
    const message = makeMessage(report);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'Dropping Cloud Agent report after non-retryable save failure',
      {
        reportType: report.type,
        cloudAgentSessionId: report.session.cloudAgentSessionId,
        messageId: report.run.messageId,
        attempt: 1,
        errorName: 'DatabaseError',
        sqlState: '22P02',
      }
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain('private');
  });

  it('omits sqlState for non-PostgreSQL socket errors in the cause chain', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const cause = Object.assign(new Error('socket secret'), { code: 'EPIPE' });
    const failure = new DrizzleQueryError(cause);
    vi.mocked(createCloudAgentReportStore).mockReturnValue({
      saveReports: vi.fn(async () => [{ outcome: 'failed', error: failure }]),
    } as never);
    const message = makeMessage(report);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(message.retry).toHaveBeenCalledOnce();
    expect(message.ack).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'Saving Cloud Agent report failed; message will retry',
      {
        reportType: report.type,
        cloudAgentSessionId: report.session.cloudAgentSessionId,
        messageId: report.run.messageId,
        attempt: 1,
        errorName: 'DrizzleQueryError',
      }
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain('secret');
  });

  it.each(['40001', '40P01', '55P03', '57014', '08006', '53300'])(
    'retries transient PostgreSQL SQLSTATE %s with diagnostics',
    async code => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const failure = Object.assign(new Error('transient detail'), { name: 'DatabaseError', code });
      vi.mocked(createCloudAgentReportStore).mockReturnValue({
        saveReports: vi.fn(async () => [{ outcome: 'failed', error: failure }]),
      } as never);
      const message = makeMessage(report, 3);

      await consumeCloudAgentReportBatch(
        { messages: [message] } as unknown as MessageBatch<unknown>,
        env
      );

      expect(message.retry).toHaveBeenCalledOnce();
      expect(message.ack).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledExactlyOnceWith(
        'Saving Cloud Agent report failed; message will retry',
        {
          reportType: report.type,
          cloudAgentSessionId: report.session.cloudAgentSessionId,
          messageId: report.run.messageId,
          attempt: 3,
          errorName: 'DatabaseError',
          sqlState: code,
        }
      );
    }
  );

  it('logs sanitized diagnostics for generic save failures and retries', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(createCloudAgentReportStore).mockReturnValue({
      saveReports: vi.fn(async () => [
        { outcome: 'failed', error: new Error('private connection secret') },
      ]),
    } as never);
    const message = makeMessage(report, 4);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(message.retry).toHaveBeenCalledOnce();
    expect(message.ack).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'Saving Cloud Agent report failed; message will retry',
      {
        reportType: report.type,
        cloudAgentSessionId: report.session.cloudAgentSessionId,
        messageId: report.run.messageId,
        attempt: 4,
        errorName: 'Error',
      }
    );
    expect(JSON.stringify(error.mock.calls)).not.toContain('private connection secret');
  });

  it('retries transient report save failures', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(createCloudAgentReportStore).mockReturnValue({
      saveReports: vi.fn(async () => [
        { outcome: 'failed', error: new Error('database unavailable') },
      ]),
    } as never);
    const message = makeMessage(report);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      env
    );

    expect(message.retry).toHaveBeenCalledOnce();
    expect(message.ack).not.toHaveBeenCalled();
  });

  it('batches the post-commit session lookup and runs per-user refreshes in parallel', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const firstSessionId = 'workspace_12345678-1234-4234-8234-123456789aaa';
    const secondSessionId = 'workspace_12345678-1234-4234-8234-123456789bbb';
    const thirdSessionId = 'workspace_12345678-1234-4234-8234-123456789ccc';
    const firstKiloId = 'ses_11111111111111111111111111';
    const secondKiloId = 'ses_22222222222222222222222222';
    const thirdKiloId = 'ses_33333333333333333333333333';
    const kiloIdBySession = new Map([
      [firstSessionId, firstKiloId],
      [secondSessionId, secondKiloId],
      [thirdSessionId, thirdKiloId],
    ]);
    const saveReports = vi.fn(
      async (incoming: Array<{ session: { cloudAgentSessionId: string } }>) =>
        incoming.map(entry => ({
          outcome: 'applied' as const,
          kiloSessionId: kiloIdBySession.get(entry.session.cloudAgentSessionId) ?? null,
          changed: true,
        }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);

    const messages = [
      makeMessage({
        ...report,
        session: { cloudAgentSessionId: firstSessionId },
        run: { ...report.run, messageId: 'msg_a1' },
      }),
      makeMessage({
        ...report,
        session: { cloudAgentSessionId: firstSessionId },
        run: { ...report.run, messageId: 'msg_a2' },
      }),
      makeMessage({
        ...report,
        session: { cloudAgentSessionId: secondSessionId },
        run: { ...report.run, messageId: 'msg_b1' },
      }),
      makeMessage({
        ...report,
        session: { cloudAgentSessionId: thirdSessionId },
        run: { ...report.run, messageId: 'msg_c1' },
      }),
    ];

    const lookupRows = [
      { userId: 'user-a', cliSessionId: firstKiloId },
      { userId: 'user-a', cliSessionId: secondKiloId },
      { userId: 'user-b', cliSessionId: thirdKiloId },
    ];
    const selectCalls: Array<{
      fields: Record<string, unknown>;
      table: unknown;
      condition: unknown;
    }> = [];
    vi.mocked(getPgDb).mockReturnValue({
      select(fields: Record<string, unknown>) {
        return {
          from(table: unknown) {
            return {
              where(condition: unknown) {
                selectCalls.push({ fields, table, condition });
                return Promise.resolve(lookupRows);
              },
            };
          },
        };
      },
    } as never);

    const refreshCalls: Array<{ userId: string; cliSessionIds: string[] }> = [];
    const refresh = vi.fn(async (params: { userId: string; cliSessionIds: string[] }) => {
      refreshCalls.push(params);
      await release.promise;
    });
    const release = Promise.withResolvers<void>();
    const envWithNotifications = {
      NOTIFICATIONS: { refreshGlanceableSessions: refresh },
    } as never;

    const consuming = consumeCloudAgentReportBatch(
      { messages } as unknown as MessageBatch<unknown>,
      envWithNotifications
    );
    try {
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2), { timeout: 1000 });
    } finally {
      release.resolve();
    }
    await consuming;

    for (const message of messages) {
      expect(message.ack).toHaveBeenCalledOnce();
    }
    expect(selectCalls).toHaveLength(1);
    expect(selectCalls[0]?.table).toBe(cli_sessions_v2);
    expect(selectCalls[0]?.fields).toEqual({
      userId: cli_sessions_v2.kilo_user_id,
      cliSessionId: cli_sessions_v2.session_id,
    });
    const lookup = getWorkerDb('postgres://unused:unused@localhost:0/unused')
      .select()
      .from(cli_sessions_v2)
      .where(selectCalls[0]?.condition as never)
      .toSQL();
    expect(lookup.params).toEqual(expect.arrayContaining([firstKiloId, secondKiloId, thirdKiloId]));
    expect(refreshCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          userId: 'user-a',
          cliSessionIds: expect.arrayContaining([firstKiloId, secondKiloId]),
        }),
        expect.objectContaining({ userId: 'user-b', cliSessionIds: [thirdKiloId] }),
      ])
    );
    expect(refreshCalls.find(call => call.userId === 'user-a')?.cliSessionIds).toHaveLength(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('processes distinct sessions concurrently while preserving same-session order', async () => {
    const firstSessionId = 'workspace_12345678-1234-4234-8234-123456789aaa';
    const secondSessionId = 'workspace_12345678-1234-4234-8234-123456789bbb';
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const order: string[] = [];
    const saveReports = vi.fn(
      async (
        incoming: Array<{
          session: { cloudAgentSessionId: string };
          run: { messageId: string };
        }>
      ) => {
        const results = [];
        for (const entry of incoming) {
          const key = `${entry.session.cloudAgentSessionId}:${entry.run.messageId}`;
          order.push(key);
          if (key === `${firstSessionId}:msg_a1`) {
            started.resolve();
            await release.promise;
          }
          results.push({ outcome: 'applied' as const, changed: true });
        }
        return results;
      }
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const firstA = makeMessage({
      ...report,
      session: { cloudAgentSessionId: firstSessionId },
      run: { ...report.run, messageId: 'msg_a1' },
    });
    const secondA = makeMessage({
      ...report,
      session: { cloudAgentSessionId: firstSessionId },
      run: { ...report.run, messageId: 'msg_a2' },
    });
    const firstB = makeMessage({
      ...report,
      session: { cloudAgentSessionId: secondSessionId },
      run: { ...report.run, messageId: 'msg_b1' },
    });

    const consuming = consumeCloudAgentReportBatch(
      { messages: [firstA, secondA, firstB] } as unknown as MessageBatch<unknown>,
      env
    );
    await started.promise;
    try {
      await vi.waitFor(() => expect(firstB.ack).toHaveBeenCalledOnce(), { timeout: 1000 });
    } finally {
      release.resolve();
    }
    await consuming;

    expect(order.indexOf(`${firstSessionId}:msg_a2`)).toBeGreaterThan(
      order.indexOf(`${firstSessionId}:msg_a1`)
    );
    expect(firstA.ack).toHaveBeenCalledOnce();
    expect(secondA.ack).toHaveBeenCalledOnce();
    expect(firstB.ack).toHaveBeenCalledOnce();
    expect(vi.mocked(getPgDb)).toHaveBeenCalledTimes(2);
  });

  function stubSessionLookup(
    where: () => Promise<Array<{ userId: string; cliSessionId: string }>>
  ) {
    vi.mocked(getPgDb).mockReturnValue({
      select() {
        return {
          from() {
            return { where };
          },
        };
      },
    } as never);
  }

  it('bounds a stalled glanceable refresh RPC and keeps committed messages acknowledged', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cloudAgentSessionId = report.session.cloudAgentSessionId;
    const kiloSessionId = 'ses_11111111111111111111111111';
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, kiloSessionId, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    stubSessionLookup(async () => [{ userId: 'user-a', cliSessionId: kiloSessionId }]);
    const stalled = Promise.withResolvers<void>();
    const refresh = vi.fn(() => stalled.promise);
    const message = makeMessage(report);
    const envWithNotifications = {
      NOTIFICATIONS: { refreshGlanceableSessions: refresh },
    } as never;

    vi.useFakeTimers();
    try {
      const consuming = consumeCloudAgentReportBatch(
        { messages: [message] } as unknown as MessageBatch<unknown>,
        envWithNotifications
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(refresh).toHaveBeenCalledOnce();
      expect(message.ack).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(GLANCEABLE_REFRESH_TIMEOUT_MS);
      expect(warn).toHaveBeenCalledExactlyOnceWith('Cloud Agent glanceable refresh failed', {
        stage: 'notification_refresh',
        cloudAgentSessionId,
        errorName: 'Error',
      });
      await consuming;
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      stalled.reject(new Error('late upstream rejection with secret detail'));
      await Promise.resolve();
      await Promise.resolve();
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates mixed per-user refresh failures and timeouts within one shared budget', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const firstSessionId = 'workspace_session_a';
    const secondSessionId = 'workspace_session_b';
    const thirdSessionId = 'workspace_session_c';
    const firstKiloId = 'ses_11111111111111111111111111';
    const secondKiloId = 'ses_22222222222222222222222222';
    const thirdKiloId = 'ses_33333333333333333333333333';
    const kiloIdBySession = new Map([
      [firstSessionId, firstKiloId],
      [secondSessionId, secondKiloId],
      [thirdSessionId, thirdKiloId],
    ]);
    const saveReports = vi.fn(
      async (incoming: Array<{ session: { cloudAgentSessionId: string } }>) =>
        incoming.map(entry => ({
          outcome: 'applied' as const,
          kiloSessionId: kiloIdBySession.get(entry.session.cloudAgentSessionId) ?? null,
          changed: true,
        }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    stubSessionLookup(async () => [
      { userId: 'user-a', cliSessionId: firstKiloId },
      { userId: 'user-b', cliSessionId: secondKiloId },
      { userId: 'user-c', cliSessionId: thirdKiloId },
    ]);
    const refresh = vi.fn((params: { userId: string }) => {
      if (params.userId === 'user-a') {
        return Promise.reject(new Error('upstream 502 with secret detail'));
      }
      if (params.userId === 'user-b') {
        return new Promise<void>(() => undefined);
      }
      return Promise.resolve();
    });
    const messages = [
      makeMessage({
        ...report,
        session: { cloudAgentSessionId: firstSessionId },
        run: { ...report.run, messageId: 'msg_a1' },
      }),
      makeMessage({
        ...report,
        session: { cloudAgentSessionId: secondSessionId },
        run: { ...report.run, messageId: 'msg_b1' },
      }),
      makeMessage({
        ...report,
        session: { cloudAgentSessionId: thirdSessionId },
        run: { ...report.run, messageId: 'msg_c1' },
      }),
    ];
    const envWithNotifications = {
      NOTIFICATIONS: { refreshGlanceableSessions: refresh },
    } as never;

    vi.useFakeTimers();
    try {
      const consuming = consumeCloudAgentReportBatch(
        { messages } as unknown as MessageBatch<unknown>,
        envWithNotifications
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(refresh).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls).toEqual([
        [
          'Cloud Agent glanceable refresh failed',
          {
            stage: 'notification_refresh',
            cloudAgentSessionId: firstSessionId,
            errorName: 'Error',
          },
        ],
      ]);

      await vi.advanceTimersByTimeAsync(GLANCEABLE_REFRESH_TIMEOUT_MS);
      expect(warn.mock.calls).toEqual([
        [
          'Cloud Agent glanceable refresh failed',
          {
            stage: 'notification_refresh',
            cloudAgentSessionId: firstSessionId,
            errorName: 'Error',
          },
        ],
        [
          'Cloud Agent glanceable refresh failed',
          {
            stage: 'notification_refresh',
            cloudAgentSessionId: secondSessionId,
            errorName: 'Error',
          },
        ],
      ]);
      await consuming;
      for (const message of messages) {
        expect(message.ack).toHaveBeenCalledOnce();
        expect(message.retry).not.toHaveBeenCalled();
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares the refresh deadline with a slow session lookup', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cloudAgentSessionId = report.session.cloudAgentSessionId;
    const kiloSessionId = 'ses_11111111111111111111111111';
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, kiloSessionId, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    stubSessionLookup(
      () =>
        new Promise(resolve => {
          setTimeout(() => resolve([{ userId: 'user-a', cliSessionId: kiloSessionId }]), 3_000);
        })
    );
    const refresh = vi.fn(() => new Promise<void>(() => undefined));
    const message = makeMessage(report);
    const envWithNotifications = {
      NOTIFICATIONS: { refreshGlanceableSessions: refresh },
    } as never;

    vi.useFakeTimers();
    try {
      const consuming = consumeCloudAgentReportBatch(
        { messages: [message] } as unknown as MessageBatch<unknown>,
        envWithNotifications
      );
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(refresh).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(GLANCEABLE_REFRESH_TIMEOUT_MS - 3_001);
      expect(warn).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(warn).toHaveBeenCalledExactlyOnceWith('Cloud Agent glanceable refresh failed', {
        stage: 'notification_refresh',
        cloudAgentSessionId,
        errorName: 'Error',
      });
      await consuming;
      expect(message.ack).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('bounds a stalled post-commit session lookup without invoking refresh RPCs', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cloudAgentSessionId = report.session.cloudAgentSessionId;
    const kiloSessionId = 'ses_11111111111111111111111111';
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, kiloSessionId, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    stubSessionLookup(() => new Promise(() => undefined));
    const refresh = vi.fn(async () => undefined);
    const message = makeMessage(report);
    const envWithNotifications = {
      NOTIFICATIONS: { refreshGlanceableSessions: refresh },
    } as never;

    vi.useFakeTimers();
    try {
      const consuming = consumeCloudAgentReportBatch(
        { messages: [message] } as unknown as MessageBatch<unknown>,
        envWithNotifications
      );
      await vi.advanceTimersByTimeAsync(GLANCEABLE_REFRESH_TIMEOUT_MS);
      expect(refresh).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledExactlyOnceWith('Cloud Agent glanceable refresh failed', {
        stage: 'session_lookup',
        cloudAgentSessionId,
        errorName: 'Error',
      });
      await consuming;
      expect(message.ack).toHaveBeenCalledOnce();
      expect(message.retry).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('attributes wrapped PostgreSQL SQLSTATE on per-user refresh failure without logging secrets', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cloudAgentSessionId = report.session.cloudAgentSessionId;
    const kiloSessionId = 'ses_11111111111111111111111111';
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, kiloSessionId, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    stubSessionLookup(async () => [{ userId: 'user-a', cliSessionId: kiloSessionId }]);
    const refresh = vi.fn(() => Promise.reject(new DrizzleQueryError(new DatabaseError('23505'))));
    const message = makeMessage(report);
    const envWithNotifications = {
      NOTIFICATIONS: { refreshGlanceableSessions: refresh },
    } as never;

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      envWithNotifications
    );

    expect(warn).toHaveBeenCalledExactlyOnceWith('Cloud Agent glanceable refresh failed', {
      stage: 'notification_refresh',
      cloudAgentSessionId,
      errorName: 'DrizzleQueryError',
      sqlState: '23505',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('attributes wrapped PostgreSQL SQLSTATE on glanceable lookup failure without logging secrets', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const cloudAgentSessionId = report.session.cloudAgentSessionId;
    const kiloSessionId = 'ses_11111111111111111111111111';
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, kiloSessionId, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    stubSessionLookup(() => Promise.reject(new DrizzleQueryError(new DatabaseError('42P01'))));
    const refresh = vi.fn(async () => undefined);
    const message = makeMessage(report);
    const envWithNotifications = {
      NOTIFICATIONS: { refreshGlanceableSessions: refresh },
    } as never;

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      envWithNotifications
    );

    expect(refresh).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith('Cloud Agent glanceable refresh failed', {
      stage: 'session_lookup',
      cloudAgentSessionId,
      errorName: 'DrizzleQueryError',
      sqlState: '42P01',
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('skips the post-commit lookup and refresh for unchanged report replays', async () => {
    const kiloSessionId = 'ses_11111111111111111111111111';
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, kiloSessionId, changed: false }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const select = vi.fn();
    vi.mocked(getPgDb).mockReturnValue({ select } as never);
    const refresh = vi.fn(async () => undefined);
    const message = makeMessage(report);

    await consumeCloudAgentReportBatch(
      { messages: [message] } as unknown as MessageBatch<unknown>,
      { NOTIFICATIONS: { refreshGlanceableSessions: refresh } } as never
    );

    expect(saveReports).toHaveBeenCalledExactlyOnceWith([report]);
    expect(select).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(message.ack).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
  });

  it('retries every message in a group when the outer transaction fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failure = new Error('commit failed');
    const saveReports = vi.fn(async () => {
      throw failure;
    });
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    const first = makeMessage(report);
    const second = makeMessage({
      ...report,
      run: { ...report.run, messageId: 'msg_2' },
    });
    const refresh = vi.fn(async () => undefined);

    await consumeCloudAgentReportBatch(
      { messages: [first, second] } as unknown as MessageBatch<unknown>,
      { NOTIFICATIONS: { refreshGlanceableSessions: refresh } } as never
    );

    expect(saveReports).toHaveBeenCalledExactlyOnceWith([
      report,
      { ...report, run: { ...report.run, messageId: 'msg_2' } },
    ]);
    for (const message of [first, second]) {
      expect(message.retry).toHaveBeenCalledOnce();
      expect(message.ack).not.toHaveBeenCalled();
    }
    expect(refresh).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('isolates per-message outcomes in one same-session batch and refreshes once after commit', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const kiloSessionId = 'ses_11111111111111111111111111';
    const deterministic = Object.assign(new Error('invalid value'), {
      name: 'DatabaseError',
      code: '22P02',
    });
    const saveReports = vi.fn(async (_reports: unknown[]) => [
      { outcome: 'applied', kiloSessionId, changed: true },
      { outcome: 'missing_parent' },
      { outcome: 'conflict' },
      { outcome: 'failed', error: deterministic },
      { outcome: 'failed', error: new Error('temporary failure') },
      { outcome: 'applied', kiloSessionId, changed: false },
    ]);
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    stubSessionLookup(async () => [{ userId: 'user-a', cliSessionId: kiloSessionId }]);
    const refresh = vi.fn(async () => undefined);
    const messages = Array.from({ length: 6 }, (_, index) =>
      makeMessage({
        ...report,
        run: { ...report.run, messageId: `msg_${index + 1}` },
      })
    );

    await consumeCloudAgentReportBatch(
      { messages } as unknown as MessageBatch<unknown>,
      { NOTIFICATIONS: { refreshGlanceableSessions: refresh } } as never
    );

    expect(saveReports).toHaveBeenCalledOnce();
    expect(saveReports.mock.calls[0]?.[0]).toHaveLength(6);
    const expected = ['ack', 'retry', 'ack', 'ack', 'retry', 'ack'];
    messages.forEach((message, index) => {
      if (expected[index] === 'ack') {
        expect(message.ack).toHaveBeenCalledOnce();
        expect(message.retry).not.toHaveBeenCalled();
      } else {
        expect(message.retry).toHaveBeenCalledOnce();
        expect(message.ack).not.toHaveBeenCalled();
      }
    });
    expect(refresh).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-a',
      cliSessionIds: [kiloSessionId],
    });
  });

  it('clears refresh timers immediately after fast completions', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const kiloSessionId = 'ses_11111111111111111111111111';
    const saveReports = vi.fn(async (reports: unknown[]) =>
      reports.map(() => ({ outcome: 'applied' as const, kiloSessionId, changed: true }))
    );
    vi.mocked(createCloudAgentReportStore).mockReturnValue({ saveReports } as never);
    stubSessionLookup(async () => [{ userId: 'user-a', cliSessionId: kiloSessionId }]);
    const refresh = vi.fn(async () => undefined);
    const message = makeMessage(report);
    const envWithNotifications = {
      NOTIFICATIONS: { refreshGlanceableSessions: refresh },
    } as never;

    vi.useFakeTimers();
    try {
      await consumeCloudAgentReportBatch(
        { messages: [message] } as unknown as MessageBatch<unknown>,
        envWithNotifications
      );
      expect(refresh).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
