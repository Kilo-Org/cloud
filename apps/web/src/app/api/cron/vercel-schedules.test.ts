import vercelConfig from '../../../../vercel.json';

describe('apps/web/vercel.json schedules', () => {
  const schedules = Object.values(vercelConfig.schedules);

  it('declares no legacy cron jobs', () => {
    expect(vercelConfig).not.toHaveProperty('crons');
  });

  it('calls the GET handlers that cron routes export', () => {
    expect(schedules.filter(schedule => schedule.requestMethod !== 'GET')).toEqual([]);
  });

  it('runs the realtime-close drainer every minute', () => {
    expect(vercelConfig.schedules['dispatch-device-session-realtime-closes']).toEqual({
      schedule: '* * * * *',
      path: '/api/cron/dispatch-device-session-realtime-closes',
      requestMethod: 'GET',
    });
  });

  it('retries queued worker trigger cleanups on a schedule', () => {
    expect(vercelConfig.schedules['cleanup-webhook-triggers']).toEqual({
      schedule: '*/5 * * * *',
      path: '/api/cron/cleanup-webhook-triggers',
      requestMethod: 'GET',
    });
  });

  it('schedules each path once', () => {
    const paths = schedules.map(schedule => schedule.path);

    expect(paths.filter((path, index) => paths.indexOf(path) !== index)).toEqual([]);
  });
});
