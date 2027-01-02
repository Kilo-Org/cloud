import type { WebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  TRIGGER_ACTIVATION_MODES,
  WEBHOOK_PROCESS_STATUSES,
  WEBHOOK_TRIGGER_TARGETS,
  type WebhookProcessStatus,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { sqliteTable, text, integer, index, check } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

export const PROCESS_STATUSES = WEBHOOK_PROCESS_STATUSES;
export type ProcessStatus = WebhookProcessStatus;

export const requests = sqliteTable(
  'requests',
  {
    id: text('id').primaryKey(),
    timestamp: text('timestamp').notNull(),
    method: text('method').notNull(),
    path: text('path').notNull(),
    query_string: text('query_string'),
    headers: text('headers').notNull(),
    body: text('body').notNull(),
    content_type: text('content_type'),
    source_ip: text('source_ip'),
    created_at: integer('created_at')
      .notNull()
      .default(sql`(unixepoch())`),
    started_at: text('started_at'),
    completed_at: text('completed_at'),
    process_status: text('process_status', {
      enum: [...PROCESS_STATUSES],
    })
      .notNull()
      .default('captured'),
    cloud_agent_session_id: text('cloud_agent_session_id'),
    error_message: text('error_message'),
    trigger_source: text('trigger_source').notNull().default('webhook'),
    /** SHA-256 hex of the callback capability (src/util/callback-capability.ts); never the value. */
    callback_capability_hash: text('callback_capability_hash'),
    /** When the callback capability stops admitting, in Unix milliseconds. */
    callback_capability_expires_at: integer('callback_capability_expires_at'),
    uts_work_grant_id: text('uts_work_grant_id'),
    idempotency_key: text('idempotency_key'),
    /** 1 = enqueue unconfirmed, 0 = confirmed/resolved, null = legacy row assumed enqueued. */
    enqueue_pending: integer('enqueue_pending'),
    /** 1 = manually invoked scheduled request, null = alarm/webhook or legacy row. */
    manual_invocation: integer('manual_invocation'),
  },
  table => [
    index('idx_requests_timestamp').on(sql`${table.timestamp} desc`),
    index('idx_requests_status').on(table.process_status),
    index('idx_requests_session').on(table.cloud_agent_session_id),
    index('idx_requests_created_at').on(table.created_at),
    index('idx_requests_status_created_at_id').on(
      table.process_status,
      sql`${table.created_at} desc`,
      table.id
    ),
    index('idx_requests_idempotency_key_status').on(table.idempotency_key, table.process_status),
    check(
      'process_status_check',
      sql.raw(`process_status in (${PROCESS_STATUSES.map(status => `'${status}'`).join(', ')})`)
    ),
  ]
);

export const triggerConfig = sqliteTable('trigger_config', {
  trigger_id: text('trigger_id').primaryKey(),
  namespace: text('namespace').notNull(),
  user_id: text('user_id'),
  org_id: text('org_id'),
  execution_user_id: text('execution_user_id'),
  created_at: text('created_at').notNull(),
  is_active: integer('is_active').notNull().default(1),
  uts_work_grant_id: text('uts_work_grant_id'),
  target_type: text('target_type', { enum: [...WEBHOOK_TRIGGER_TARGETS] })
    .notNull()
    .default('cloud_agent'),
  cloud_agent_session_id: text('cloud_agent_session_id'),
  kiloclaw_instance_id: text('kiloclaw_instance_id'),
  github_repo: text('github_repo'),
  mode: text('mode'),
  model: text('model'),
  variant: text('variant'),
  sandbox_allocation: text('sandbox_allocation'),
  environment_id: text('environment_id'),
  prompt_template: text('prompt_template').notNull(),
  profile_id: text('profile_id'),
  body_schema: text('body_schema', { mode: 'json' }).$type<WebhookBodySchema>(),
  auto_commit: integer('auto_commit'),
  condense_on_complete: integer('condense_on_complete'),
  skip_if_running: integer('skip_if_running').notNull().default(0),
  webhook_auth_header: text('webhook_auth_header'),
  webhook_auth_secret_hash: text('webhook_auth_secret_hash'),
  activation_mode: text('activation_mode', { enum: [...TRIGGER_ACTIVATION_MODES] })
    .notNull()
    .default('webhook'),
  cron_expression: text('cron_expression'),
  cron_timezone: text('cron_timezone').default('UTC'),
  last_scheduled_at: text('last_scheduled_at'),
  next_scheduled_at: text('next_scheduled_at'),
  /** Registry row that last configured this object; fences stale writes after id reuse. */
  registry_row_id: text('registry_row_id'),
  registry_created_at_ms: integer('registry_created_at_ms'),
  /** Monotonic counter incremented for every persisted configuration write. */
  config_generation: integer('config_generation').notNull().default(0),
});
