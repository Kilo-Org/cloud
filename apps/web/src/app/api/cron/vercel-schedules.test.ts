import { WEB_CRON_JOBS } from '@kilocode/sts-contracts';
import vercelConfig from '../../../../vercel.json';

describe('apps/web/vercel.json schedules', () => {
  const schedules = Object.values(vercelConfig.schedules);

  it('declares no legacy cron jobs', () => {
    expect(vercelConfig).not.toHaveProperty('crons');
  });

  it('calls the GET handlers that cron routes export', () => {
    expect(schedules.filter(schedule => schedule.requestMethod !== 'GET')).toEqual([]);
  });

  it('schedules each path once', () => {
    const paths = schedules.map(schedule => schedule.path);

    expect(paths.filter((path, index) => paths.indexOf(path) !== index)).toEqual([]);
  });

  it('does not schedule dormant UTS account import', () => {
    expect(schedules.map(schedule => schedule.path)).not.toContain('/api/cron/uts-account-import');
  });

  it('keeps the native renewal schedule and preserves the remaining UTC cadences in the Worker', () => {
    const { 'process-kiloclaw-stripe-renewals': renewal, ...migrated } = vercelConfig.schedules;
    expect(renewal).toEqual({
      schedule: '*/10 * * * *',
      path: '/api/cron/process-kiloclaw-stripe-renewals',
      requestMethod: 'GET',
    });

    const worker = Object.fromEntries(
      Object.entries(WEB_CRON_JOBS).map(([job, config]) => [
        job,
        { ...config, requestMethod: 'GET' },
      ])
    );
    expect(worker).toEqual(migrated);
  });
});
