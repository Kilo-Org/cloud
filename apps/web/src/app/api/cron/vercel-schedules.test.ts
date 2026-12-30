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

  it('schedules the Cloud Agent feedback retention cleanup', () => {
    expect(vercelConfig.schedules['cleanup-cloud-agent-feedback']).toEqual({
      schedule: '40 3 * * *',
      path: '/api/cron/cleanup-cloud-agent-feedback',
      requestMethod: 'GET',
    });
  });

  it('schedules the app reported messages retention cleanup', () => {
    expect(vercelConfig.schedules['cleanup-app-reported-messages']).toEqual({
      schedule: '20 4 * * *',
      path: '/api/cron/cleanup-app-reported-messages',
      requestMethod: 'GET',
    });
  });

  it('schedules the advocate registration attempts retention cleanup', () => {
    expect(vercelConfig.schedules['cleanup-impact-advocate-registration-attempts']).toEqual({
      schedule: '25 4 * * *',
      path: '/api/cron/cleanup-impact-advocate-registration-attempts',
      requestMethod: 'GET',
    });
  });

  it('schedules the code-indexing search retention cleanup', () => {
    expect(vercelConfig.schedules['cleanup-code-indexing-search']).toEqual({
      schedule: '55 3 * * *',
      path: '/api/cron/cleanup-code-indexing-search',
      requestMethod: 'GET',
    });
  });

  it('schedules the abandoned KFactory upload cleanup hourly', () => {
    expect(vercelConfig.schedules['reap-abandoned-kfactory-uploads']).toEqual({
      schedule: '37 * * * *',
      path: '/api/cron/reap-abandoned-kfactory-uploads',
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

  it('sweeps auth token tables every fifteen minutes', () => {
    expect(vercelConfig.schedules['cleanup-auth-tokens']).toEqual({
      schedule: '*/15 * * * *',
      path: '/api/cron/cleanup-auth-tokens',
      requestMethod: 'GET',
    });
  });

  it('schedules each path once', () => {
    const paths = schedules.map(schedule => schedule.path);

    expect(paths.filter((path, index) => paths.indexOf(path) !== index)).toEqual([]);
  });
});
