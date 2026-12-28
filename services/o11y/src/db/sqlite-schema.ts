import { sqliteTable, text, integer, real } from 'drizzle-orm/sqlite-core';
import type { AlertingConfig, TtfbAlertingConfig } from '@kilocode/app-shared/observability';

// Column names stay snake_case in SQLite; property names mirror the shared
// camelCase config contracts so rows can be read/written without mapping.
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

type Aligned<From, To> = [From] extends [To] ? ([To] extends [From] ? true : false) : false;
type AssertAligned<T extends true> = T;

// Compile-time proof that Drizzle row types equal the canonical contracts.
export type AlertConfigRowAligned = AssertAligned<
  Aligned<typeof alertConfig.$inferSelect, AlertingConfig>
>;
export type TtfbAlertConfigRowAligned = AssertAligned<
  Aligned<typeof ttfbAlertConfig.$inferSelect, TtfbAlertingConfig>
>;
