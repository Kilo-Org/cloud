import { NextRequest } from 'next/server';
import { captureException } from '@sentry/nextjs';
import { PgDialect } from 'drizzle-orm/pg-core';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sendUserDataExportReadyEmail } from '@kilocode/web-shared/lib/email';

jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalStsOnlyRequest: jest.fn(async () => null),
}));
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendUserDataExportReadyEmail: jest.fn(),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
}));

import { USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS } from '@kilocode/uts-contracts';
import { POST } from './route';

const mockSendEmail = jest.mocked(sendUserDataExportReadyEmail);
const mockCaptureException = jest.mocked(captureException);

const EXPORT_ID = '00000000-0000-4000-8000-000000000001';
const RECIPIENT_EMAIL = 'export-recipient@example.com';
const LEASE_TOKEN = '00000000-0000-4000-8000-000000000002';

function createRequest() {
  return new NextRequest('https://example.test/api/internal/user-data-exports/ready', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ exportId: EXPORT_ID }),
  });
}

function claimedRow() {
  return {
    id: EXPORT_ID,
    email: RECIPIENT_EMAIL,
    expires_at: '2027-01-02T03:04:05.000Z',
    email_lease_token: LEASE_TOKEN,
  };
}

function mockClaimAndLease(retainedLease: boolean) {
  const execute = jest.spyOn(db, 'execute');
  execute.mockResolvedValueOnce({ rows: [claimedRow()] } as never);
  execute.mockResolvedValueOnce({
    rows: retainedLease ? [{ id: EXPORT_ID }] : [],
  } as never);
  return execute;
}

afterEach(() => {
  jest.restoreAllMocks();
  mockSendEmail.mockReset();
  mockCaptureException.mockReset();
});

describe('POST /api/internal/user-data-exports/ready', () => {
  it('binds the shared retry attempt cap in the claim query', async () => {
    const execute = jest.spyOn(db, 'execute');
    execute.mockResolvedValueOnce({ rows: [] } as never);

    const response = await POST(createRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'cancelled' });
    const { sql: text, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0] as never);
    expect(text).toContain('email_attempt_count <');
    expect(params).toContain(USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS);
  });

  it('logs and captures a thrown Error while returning a retryable failure for a retained lease', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockClaimAndLease(true);
    const failure = new Error('provider exploded');
    mockSendEmail.mockRejectedValueOnce(failure);

    const response = await POST(createRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ outcome: 'retryable_failure' });
    expect(consoleError).toHaveBeenCalledWith('[user-data-exports/ready] email delivery failed', {
      exportId: EXPORT_ID,
      stage: 'send',
      error: 'provider exploded',
    });
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'provider exploded' }),
      {
        tags: {
          source: 'user-data-exports-ready-api',
          operation: 'user_data_export_ready_email_delivery',
          stage: 'send',
        },
        extra: { exportId: EXPORT_ID },
      }
    );

    const consolePayload = JSON.stringify(consoleError.mock.calls);
    const sentryPayload = JSON.stringify(mockCaptureException.mock.calls);
    expect(consolePayload).not.toContain(RECIPIENT_EMAIL);
    expect(consolePayload).not.toContain(LEASE_TOKEN);
    expect(sentryPayload).not.toContain(RECIPIENT_EMAIL);
    expect(sentryPayload).not.toContain(LEASE_TOKEN);
  });

  it('logs and captures a thrown Error even when the lease was lost', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockClaimAndLease(false);
    const failure = new Error('lease expired during send');
    mockSendEmail.mockRejectedValueOnce(failure);

    const response = await POST(createRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'cancelled' });
    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'lease expired during send' }),
      {
        tags: {
          source: 'user-data-exports-ready-api',
          operation: 'user_data_export_ready_email_delivery',
          stage: 'send',
        },
        extra: { exportId: EXPORT_ID },
      }
    );
  });

  it('redacts recipient email and lease token from provider errors sent to telemetry', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockClaimAndLease(true);
    const failure = new Error(
      `provider rejected recipient ${RECIPIENT_EMAIL} lease ${LEASE_TOKEN}`
    );
    mockSendEmail.mockRejectedValueOnce(failure);

    const response = await POST(createRequest());

    expect(response.status).toBe(503);
    expect(consoleError).toHaveBeenCalledWith('[user-data-exports/ready] email delivery failed', {
      exportId: EXPORT_ID,
      stage: 'send',
      error: 'provider rejected recipient [redacted] lease [redacted]',
    });
    const consolePayload = JSON.stringify(consoleError.mock.calls);
    const sentryPayload = JSON.stringify(mockCaptureException.mock.calls);
    expect(consolePayload).not.toContain(RECIPIENT_EMAIL);
    expect(consolePayload).not.toContain(LEASE_TOKEN);
    expect(sentryPayload).not.toContain(RECIPIENT_EMAIL);
    expect(sentryPayload).not.toContain(LEASE_TOKEN);
  });

  it('attributes a delivery state update failure and redacts bound query parameters', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockSendEmail.mockResolvedValueOnce({ sent: true });
    const execute = jest.spyOn(db, 'execute');
    execute.mockResolvedValueOnce({ rows: [claimedRow()] } as never);
    execute.mockRejectedValueOnce(
      Object.assign(
        new Error(
          `Failed query: update user_data_exports set email_status = $1\nparams: sent,${EXPORT_ID},${LEASE_TOKEN},${RECIPIENT_EMAIL}`
        ),
        {
          query: 'update user_data_exports set email_status = $1',
          params: ['sent', EXPORT_ID, LEASE_TOKEN, RECIPIENT_EMAIL],
        }
      )
    );
    execute.mockResolvedValueOnce({ rows: [{ id: EXPORT_ID }] } as never);

    const response = await POST(createRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ outcome: 'retryable_failure' });
    expect(consoleError).toHaveBeenCalledWith(
      '[user-data-exports/ready] delivery state update failed',
      {
        exportId: EXPORT_ID,
        stage: 'state_update',
        error: 'Failed query: update user_data_exports set email_status = $1\nparams: [redacted]',
      }
    );
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({
        message: 'Failed query: update user_data_exports set email_status = $1\nparams: [redacted]',
      }),
      {
        tags: {
          source: 'user-data-exports-ready-api',
          operation: 'user_data_export_ready_delivery_state_update',
          stage: 'state_update',
        },
        extra: { exportId: EXPORT_ID },
      }
    );
    const consolePayload = JSON.stringify(consoleError.mock.calls);
    const sentryPayload = JSON.stringify(mockCaptureException.mock.calls);
    expect(consolePayload).not.toContain(RECIPIENT_EMAIL);
    expect(consolePayload).not.toContain(LEASE_TOKEN);
    expect(sentryPayload).not.toContain(RECIPIENT_EMAIL);
    expect(sentryPayload).not.toContain(LEASE_TOKEN);
  });

  it('stringifies and captures a thrown non-Error value', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockClaimAndLease(true);
    mockSendEmail.mockRejectedValueOnce('plain failure');

    const response = await POST(createRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ outcome: 'retryable_failure' });
    expect(consoleError).toHaveBeenCalledWith('[user-data-exports/ready] email delivery failed', {
      exportId: EXPORT_ID,
      stage: 'send',
      error: 'plain failure',
    });
    expect(mockCaptureException).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'plain failure' }),
      {
        tags: {
          source: 'user-data-exports-ready-api',
          operation: 'user_data_export_ready_email_delivery',
          stage: 'send',
        },
        extra: { exportId: EXPORT_ID },
      }
    );
  });

  it('does not log or capture errors when the email sends successfully', async () => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockClaimAndLease(true);
    mockSendEmail.mockResolvedValueOnce({ sent: true });

    const response = await POST(createRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    expect(consoleError).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });
});
