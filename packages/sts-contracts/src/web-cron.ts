export const WEB_CRON_WORKLOAD = 'web-cron';
export const WEB_CRON_SCHEDULED_AT_HEADER = 'x-kilo-scheduled-at';
export const WEB_CRON_EXECUTION_HEADER = 'x-kilo-cron-execution';
export type WebCronExecution = 'not-started' | 'running' | 'completed' | 'failed' | 'ambiguous';
export const WEB_CRON_MINUTE_MS = 60_000;
export const WEB_CRON_MAX_DELAY_MS = 10 * WEB_CRON_MINUTE_MS;
export const WEB_CRON_CATCH_UP_LOOKBACK_MS = 2 * 24 * 60 * WEB_CRON_MINUTE_MS;

export const WEB_CRON_JOBS = {
  'cleanup-environment-setup-runs': {
    schedule: '30 4 * * *',
    path: '/api/cron/cleanup-environment-setup-runs',
  },
  'sync-model-stats': {
    schedule: '0 */6 * * *',
    path: '/api/cron/sync-model-stats',
  },
  'sync-providers': {
    schedule: '*/5 * * * *',
    path: '/api/cron/sync-providers',
  },
  'sync-direct-byok-providers': {
    schedule: '*/5 * * * *',
    path: '/api/cron/sync-direct-byok-providers',
  },
  'refresh-ai-gateway-metadata-cache': {
    schedule: '*/5 * * * *',
    path: '/api/cron/refresh-ai-gateway-metadata-cache',
  },
  'cleanup-api-request-log': {
    schedule: '0 * * * *',
    path: '/api/cron/cleanup-api-request-log',
  },
  'anthropic-user-profile-cleanup': {
    schedule: '40 2 * * *',
    path: '/api/cron/anthropic-user-profile-cleanup',
  },
  'expire-credits': {
    schedule: '*/5 * * * *',
    path: '/api/cron/expire-credits',
  },
  'agent-briefing': {
    schedule: '* * * * *',
    path: '/api/cron/agent-briefing',
  },
  'agent-briefing-summaries': {
    schedule: '* * * * *',
    path: '/api/cron/agent-briefing-summaries',
  },
  'sync-enkrypt': {
    schedule: '0 4 * * *',
    path: '/api/cron/sync-enkrypt',
  },
  'cleanup-device-auth': {
    schedule: '0 3 * * *',
    path: '/api/cron/cleanup-device-auth',
  },
  'cleanup-stale-analyses': {
    schedule: '*/15 * * * *',
    path: '/api/cron/cleanup-stale-analyses',
  },
  'cleanup-webhook-events': {
    schedule: '*/5 * * * *',
    path: '/api/cron/cleanup-webhook-events',
  },
  'cleanup-admin-action-audit-logs': {
    schedule: '30 3 * * *',
    path: '/api/cron/cleanup-admin-action-audit-logs',
  },
  'cleanup-auth-audit-logs': {
    schedule: '40 3 * * *',
    path: '/api/cron/cleanup-auth-audit-logs',
  },
  'cleanup-mcp-connect-events': {
    schedule: '45 3 * * *',
    path: '/api/cron/cleanup-mcp-connect-events',
  },
  'prune-sign-in-contexts': {
    schedule: '25 * * * *',
    path: '/api/cron/prune-sign-in-contexts',
  },
  'cleanup-pr-watches': {
    schedule: '15 4 * * *',
    path: '/api/cron/cleanup-pr-watches',
  },
  'kilo-pass-yearly-monthly-base': {
    schedule: '0 * * * *',
    path: '/api/cron/kilo-pass-yearly-monthly-base',
  },
  'kilo-pass-org-bonus-repair': {
    schedule: '15 * * * *',
    path: '/api/cron/kilo-pass-org-bonus-repair',
  },
  'kilo-pass-org-issuance': {
    schedule: '0 * * * *',
    path: '/api/cron/kilo-pass-org-issuance',
  },
  'kilo-pass-expire-referral-rewards': {
    schedule: '0 * * * *',
    path: '/api/cron/kilo-pass-expire-referral-rewards',
  },
  'oss-monthly-reset': {
    schedule: '0 0 * * *',
    path: '/api/cron/oss-monthly-reset',
  },
  'sales-demo-reset': {
    schedule: '0 5 * * *',
    path: '/api/cron/sales-demo-reset',
  },
  'discord-gateway': {
    schedule: '*/9 * * * *',
    path: '/api/discord/gateway',
  },
  'coding-plans-billing': {
    schedule: '0 * * * *',
    path: '/api/cron/coding-plans-billing',
  },
  'coding-plans-inventory-summary': {
    schedule: '0 12 * * *',
    path: '/api/cron/coding-plans-inventory-summary',
  },
  'usage-daily-rollup-repairs': {
    schedule: '5 * * * *',
    path: '/api/cron/usage-daily-rollup-repairs',
  },
  'db-pool-metrics': {
    schedule: '* * * * *',
    path: '/api/cron/db-pool-metrics',
  },
  'db-replication-health': {
    schedule: '* * * * *',
    path: '/api/cron/db-replication-health',
  },
  'dispatch-affiliate-events': {
    schedule: '* * * * *',
    path: '/api/cron/dispatch-affiliate-events',
  },
  'dispatch-analytics-outbox': {
    schedule: '* * * * *',
    path: '/api/cron/dispatch-analytics-outbox',
  },
  'dispatch-invite-email-outbox': {
    schedule: '* * * * *',
    path: '/api/cron/dispatch-invite-email-outbox',
  },
  'store-credit-web-tip': {
    schedule: '0 * * * *',
    path: '/api/cron/store-credit-web-tip',
  },
  'dispatch-bouncer-credit-event-outbox': {
    schedule: '* * * * *',
    path: '/api/cron/dispatch-bouncer-credit-event-outbox',
  },
  'dispatch-bouncer-usage-event-outbox': {
    schedule: '* * * * *',
    path: '/api/cron/dispatch-bouncer-usage-event-outbox',
  },
  'process-user-deletions': {
    schedule: '* * * * *',
    path: '/api/cron/process-user-deletions',
  },
  'user-deletion-attention-summary': {
    schedule: '0 12 * * *',
    path: '/api/cron/user-deletion-attention-summary',
  },
  'dispatch-pending-code-reviews': {
    schedule: '*/10 * * * *',
    path: '/api/cron/dispatch-pending-code-reviews',
  },
  'reap-stale-code-reviews': {
    schedule: '0 * * * *',
    path: '/api/cron/reap-stale-code-reviews',
  },
  'reap-abandoned-cloud-agent-uploads': {
    schedule: '0 * * * *',
    path: '/api/cron/reap-abandoned-cloud-agent-uploads',
  },
  'usage-partition-maintenance': {
    schedule: '0 0 1 * *',
    path: '/api/cron/usage-partition-maintenance',
  },
  'cleanup-review-memory': {
    schedule: '0 */12 * * *',
    path: '/api/cron/cleanup-review-memory',
  },
  'dispatch-spend-alerts': {
    schedule: '*/5 * * * *',
    path: '/api/cron/dispatch-spend-alerts',
  },
  'drain-spend-alert-deliveries': {
    schedule: '*/5 * * * *',
    path: '/api/cron/drain-spend-alert-deliveries',
  },
  'prune-spend-alert-hourly': {
    schedule: '0 1 * * *',
    path: '/api/cron/prune-spend-alert-hourly',
  },
  'usage-hourly-rollup': {
    schedule: '7,22,37,52 * * * *',
    path: '/api/cron/usage-hourly-rollup',
  },
  'code-review-outcome-aggregate': {
    schedule: '*/5 * * * *',
    path: '/api/cron/code-review-outcome-aggregate',
  },
  'backfill-users': {
    schedule: '20 2 * * *',
    path: '/api/cron/backfill-users',
  },
  'recover-code-reviews': {
    schedule: '*/15 * * * *',
    path: '/api/cron/recover-code-reviews',
  },
} as const;

export type WebCronJob = keyof typeof WEB_CRON_JOBS;

export function isWebCronJob(value: string): value is WebCronJob {
  return Object.hasOwn(WEB_CRON_JOBS, value);
}

export function webCronScope(job: WebCronJob): `web:cron.${WebCronJob}` {
  return `web:cron.${job}`;
}

export function webCronAllowsCatchUp(job: WebCronJob): boolean {
  return WEB_CRON_JOBS[job].schedule.split(' ')[2] !== '*';
}
