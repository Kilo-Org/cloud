import vercelConfig from '../../../../vercel.json';

describe('apps/web/vercel.json schedules', () => {
  const schedules = Object.values(vercelConfig.schedules);

  it('declares no legacy cron jobs', () => {
    expect(vercelConfig).not.toHaveProperty('crons');
  });

  it('calls the GET handlers that cron routes export', () => {
    expect(schedules.filter(schedule => schedule.requestMethod !== 'GET')).toEqual([]);
  });

  it('schedules the user feedback retention cleanup', () => {
    expect(vercelConfig.schedules['cleanup-user-feedback']).toEqual({
      schedule: '35 3 * * *',
      path: '/api/cron/cleanup-user-feedback',
      requestMethod: 'GET',
    });
  });

  it('runs the realtime-close drainer every minute', () => {
    expect(vercelConfig.schedules['dispatch-device-session-realtime-closes']).toEqual({
      schedule: '* * * * *',
      path: '/api/cron/dispatch-device-session-realtime-closes',
      requestMethod: 'GET',
    });
  });

  it('runs the trigger deletion outbox drainer every minute', () => {
    expect(vercelConfig.schedules['dispatch-webhook-trigger-deletions']).toEqual({
      schedule: '* * * * *',
      path: '/api/cron/dispatch-webhook-trigger-deletions',
      requestMethod: 'GET',
    });
  });

  it('schedules each path once', () => {
    const paths = schedules.map(schedule => schedule.path);

    expect(paths.filter((path, index) => paths.indexOf(path) !== index)).toEqual([]);
  });
});
