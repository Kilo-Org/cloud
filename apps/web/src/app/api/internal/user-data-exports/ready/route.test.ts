import { NextRequest } from 'next/server';
import { POST } from './route';

const mockAuthorize = jest.fn();
const mockSendEmail = jest.fn();
const mockCaptureException = jest.fn();
const mockExecute = jest.fn();

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/drizzle'),
  db: { execute: (...args: unknown[]) => mockExecute(...args) },
}));
jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalStsOnlyRequest: (...args: unknown[]) => mockAuthorize(...args),
}));
jest.mock('@kilocode/web-shared/lib/email', () => ({
  sendUserDataExportReadyEmail: (...args: unknown[]) => mockSendEmail(...args),
}));
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

const EXPORT_ID = '00000000-0000-4000-8000-000000000001';
const LEASE_TOKEN = '00000000-0000-4000-8000-000000000002';
const EMAIL = 'user@example.com';

function readyRequest() {
  return new NextRequest('https://example.test/api/user-data-exports/ready', {
    method: 'POST',
    body: JSON.stringify({ exportId: EXPORT_ID }),
    headers: { 'content-type': 'application/json' },
  });
}

function claimedRow() {
  return {
    id: EXPORT_ID,
    email: EMAIL,
    expires_at: '2030-01-01T00:00:00.000Z',
    email_lease_token: LEASE_TOKEN,
  };
}

describe('POST /api/internal/user-data-exports/ready', () => {
  let consoleErrorSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthorize.mockResolvedValue({ ok: true });
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('logs and captures a sanitized provider error when the lease is retained', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [claimedRow()] })
      .mockResolvedValueOnce({ rows: [{ id: EXPORT_ID }] });
    mockSendEmail.mockRejectedValue(
      new Error(`Mailgun rejected request for ${EMAIL}: missing credentials`)
    );

    const response = await POST(readyRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ outcome: 'retryable_failure' });
    expect(mockExecute).toHaveBeenCalledTimes(2);

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    const [message, context] = consoleErrorSpy.mock.calls[0];
    expect(message).toBe('[user-data-exports/ready] email send failed');
    expect(context).toMatchObject({ exportId: EXPORT_ID, errorName: 'Error' });
    expect(context.errorMessage).not.toContain(EMAIL);
    expect(context.errorMessage).toContain('[redacted]');

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [capturedError, options] = mockCaptureException.mock.calls[0];
    expect(capturedError).toBeInstanceOf(Error);
    expect(capturedError.message).not.toContain(EMAIL);
    expect(capturedError.message).toContain('[redacted]');
    expect(options).toEqual({
      tags: { operation: 'user_data_exports_ready_email' },
      extra: { exportId: EXPORT_ID },
    });
  });

  it('logs and captures the provider error when the lease was lost', async () => {
    mockExecute.mockResolvedValueOnce({ rows: [claimedRow()] }).mockResolvedValueOnce({ rows: [] });
    mockSendEmail.mockRejectedValue(new Error(`provider failure for ${EMAIL}`));

    const response = await POST(readyRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'cancelled' });
    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException.mock.calls[0][0].message).not.toContain(EMAIL);
  });

  it('records the original provider error before propagating a markRetryableDelivery failure', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [claimedRow()] })
      .mockRejectedValueOnce(new Error('lease release failed'));
    mockSendEmail.mockRejectedValue(new Error(`provider failure for ${EMAIL}`));

    await expect(POST(readyRequest())).rejects.toThrow('lease release failed');

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [capturedError] = mockCaptureException.mock.calls[0];
    expect(capturedError.message).toContain('[redacted]');
    expect(capturedError.message).not.toContain(EMAIL);
  });

  it('attributes a post-send lease update failure and releases the lease without blaming the email send', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [claimedRow()] })
      .mockRejectedValueOnce(new Error(`lease update failed for ${EMAIL}`))
      .mockResolvedValueOnce({ rows: [{ id: EXPORT_ID }] });
    mockSendEmail.mockResolvedValue({ sent: true });

    const response = await POST(readyRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ outcome: 'retryable_failure' });
    expect(mockExecute).toHaveBeenCalledTimes(3);

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    const [message, context] = consoleErrorSpy.mock.calls[0];
    expect(message).toBe('[user-data-exports/ready] delivery state update failed');
    expect(context).toMatchObject({ exportId: EXPORT_ID, errorName: 'Error' });
    expect(context.errorMessage).not.toContain(EMAIL);
    expect(context.errorMessage).toContain('[redacted]');

    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const [capturedError, options] = mockCaptureException.mock.calls[0];
    expect(capturedError).toBeInstanceOf(Error);
    expect(capturedError.message).not.toContain(EMAIL);
    expect(capturedError.message).toContain('[redacted]');
    expect(options).toEqual({
      tags: { operation: 'user_data_exports_ready_delivery_state' },
      extra: { exportId: EXPORT_ID },
    });
  });

  it('attributes a retryable lease update failure after an unsent email and returns cancelled when the lease is lost', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [claimedRow()] })
      .mockRejectedValueOnce(new Error('lease release failed'))
      .mockResolvedValueOnce({ rows: [] });
    mockSendEmail.mockResolvedValue({ sent: false });

    const response = await POST(readyRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'cancelled' });
    expect(mockExecute).toHaveBeenCalledTimes(3);

    expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    expect(consoleErrorSpy.mock.calls[0][0]).toBe(
      '[user-data-exports/ready] delivery state update failed'
    );
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    expect(mockCaptureException.mock.calls[0][1]).toEqual({
      tags: { operation: 'user_data_exports_ready_delivery_state' },
      extra: { exportId: EXPORT_ID },
    });
  });

  it('captures both failures when the lease update and lease release fail', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [claimedRow()] })
      .mockRejectedValueOnce(new Error('lease update failed'))
      .mockRejectedValueOnce(new Error('lease release failed'));
    mockSendEmail.mockResolvedValue({ sent: true });

    const response = await POST(readyRequest());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ outcome: 'retryable_failure' });
    expect(consoleErrorSpy).toHaveBeenCalledTimes(2);
    expect(mockCaptureException).toHaveBeenCalledTimes(2);
    for (const [, options] of mockCaptureException.mock.calls) {
      expect(options).toEqual({
        tags: { operation: 'user_data_exports_ready_delivery_state' },
        extra: { exportId: EXPORT_ID },
      });
    }
  });

  it('does not emit error telemetry when the email is sent', async () => {
    mockExecute
      .mockResolvedValueOnce({ rows: [claimedRow()] })
      .mockResolvedValueOnce({ rows: [{ id: EXPORT_ID }] });
    mockSendEmail.mockResolvedValue({ sent: true });

    const response = await POST(readyRequest());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'sent' });
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(mockCaptureException).not.toHaveBeenCalled();
  });
});
