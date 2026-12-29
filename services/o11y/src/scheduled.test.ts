import { describe, expect, it, vi } from 'vitest';
import { runScheduledJobs } from './scheduled';

describe('runScheduledJobs', () => {
  it('runs the summary and rethrows an alerting failure', async () => {
    const order: string[] = [];
    const failure = new Error('alerting down');

    await expect(
      runScheduledJobs(
        async () => {
          order.push('alerts');
          throw failure;
        },
        async () => {
          order.push('summary');
        }
      )
    ).rejects.toBe(failure);

    expect(order).toEqual(['alerts', 'summary']);
  });

  it('runs both when alerting succeeds', async () => {
    const summary = vi.fn(async () => {});
    await runScheduledJobs(async () => {}, summary);
    expect(summary).toHaveBeenCalledTimes(1);
  });

  it('isolates pages health probe failures so other scheduled jobs still complete', async () => {
    const order: string[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runScheduledJobs(
        async () => {
          order.push('alerts');
        },
        async () => {
          order.push('summary');
        },
        async () => {
          order.push('pages-health');
          throw new Error('probe boom');
        }
      );

      expect(order).toEqual(['alerts', 'pages-health', 'summary']);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(errorSpy.mock.calls[0][0] as string);
      expect(logged).toEqual({
        event: 'pages_health_probe_error',
        error: 'unexpected_failure',
      });
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('probe boom');
    } finally {
      errorSpy.mockRestore();
    }
  });
});
