import { createScheduledController } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import worker from '../src';
import { INFISICAL_AUDIT_CRON } from '../src/scheduled';
import { env } from './helpers';

const { run } = vi.hoisted(() => ({
  run: vi.fn(async () => ({ status: 'incomplete', hours: 1, days: 1, gaps: 1 })),
}));

vi.mock('../src/infisical-audit-export', () => ({
  runInfisicalAuditExport: run,
}));

describe('scheduled Infisical audit export', () => {
  it('logs and throws on an incomplete export so the cron run fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(
      worker.scheduled(createScheduledController({ cron: INFISICAL_AUDIT_CRON }), env)
    ).rejects.toThrow(/incomplete/);
    expect(
      logged.mock.calls.some(call =>
        String(call[0]).includes('infisical_audit.scheduled_incomplete')
      )
    ).toBe(true);
    logged.mockRestore();
  });
});
