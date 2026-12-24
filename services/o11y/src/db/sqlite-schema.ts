import { sqliteTable, text, integer, real } from 'drizzle-orm/sqlite-core';

export const alertConfig = sqliteTable('alert_config', {
  model: text('model').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  errorRateSlo: real('error_rate_slo').notNull(),
  minRequestsPerWindow: integer('min_requests_per_window').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const ttfbAlertConfig = sqliteTable('ttfb_alert_config', {
  model: text('model').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull(),
  ttfbThresholdMs: integer('ttfb_threshold_ms').notNull(),
  ttfbSlo: real('ttfb_slo').notNull(),
  minRequestsPerWindow: integer('min_requests_per_window').notNull(),
  updatedAt: text('updated_at').notNull(),
});
