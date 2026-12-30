import { PgDialect } from 'drizzle-orm/pg-core';
import { USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS } from '@kilocode/uts-contracts';
import { markDelivery } from './delivery-state';

describe('export-ready email delivery leases', () => {
  it('reports a lost lease when terminal delivery updates no row', async () => {
    const execute = jest.fn().mockResolvedValue({ rows: [] });

    await expect(
      markDelivery(execute, crypto.randomUUID(), crypto.randomUUID(), 'sent')
    ).resolves.toBe(false);
  });

  it('reports a held lease when retryable delivery updates the claimed row', async () => {
    const execute = jest.fn().mockResolvedValue({ rows: [{ id: crypto.randomUUID() }] });

    await expect(
      markDelivery(execute, crypto.randomUUID(), crypto.randomUUID(), 'retryable')
    ).resolves.toBe(true);
  });

  it('binds the shared retry attempt cap in the retryable delivery threshold', async () => {
    expect(USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS).toBe(4);
    const execute = jest.fn().mockResolvedValue({ rows: [{ id: crypto.randomUUID() }] });

    await markDelivery(execute, crypto.randomUUID(), crypto.randomUUID(), 'retryable');

    const { sql: text, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(text).toContain('email_attempt_count >=');
    expect(params).toContain(USER_DATA_EXPORT_MAX_EMAIL_ATTEMPTS);
    expect(params).not.toContain('retryable');
    expect(text).not.toContain('email_sent_at');
  });

  it('sets email_sent_at when marking a delivery as sent', async () => {
    const execute = jest.fn().mockResolvedValue({ rows: [{ id: crypto.randomUUID() }] });

    await markDelivery(execute, crypto.randomUUID(), crypto.randomUUID(), 'sent');

    const { sql: text, params } = new PgDialect().sqlToQuery(execute.mock.calls[0]![0]);
    expect(text).toContain('email_sent_at = now()');
    expect(params).toContain('sent');
  });
});
