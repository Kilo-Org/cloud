import { z } from 'zod';
import { KNOWN_PLATFORMS } from '@kilocode/app-shared/platforms';

export { KNOWN_PLATFORMS as KNOWN_SESSION_PLATFORMS };

export const UNKNOWN_SESSION_PLATFORM = 'unknown';
const KNOWN_SESSION_PLATFORM_SET: ReadonlySet<string> = new Set(KNOWN_PLATFORMS);
export function normalizeSessionMetricsPlatform(platform: string): string {
  if (KNOWN_SESSION_PLATFORM_SET.has(platform)) return platform;
  const normalized = platform.trim().toLowerCase();
  return KNOWN_SESSION_PLATFORM_SET.has(normalized) ? normalized : UNKNOWN_SESSION_PLATFORM;
}

export const MAX_SESSION_MODEL_ID_LENGTH = 256;

export const TerminationReasons = [
  'completed',
  'error',
  'interrupted',
  'abandoned',
  'unknown',
] as const;

export const SessionMetricsParamsSchema = z.object({
  kiloUserId: z.string().min(1),
  organizationId: z.string().optional().default(''),
  sessionId: z.string().min(1),
  platform: z.string().min(1),

  sessionDurationMs: z.number().int().nonnegative(),
  timeToFirstResponseMs: z.number().int().nonnegative().optional(),

  totalTurns: z.number().int().nonnegative(),
  totalSteps: z.number().int().nonnegative(),

  toolCallsByType: z.record(z.string(), z.number().int().nonnegative()),
  toolErrorsByType: z.record(z.string(), z.number().int().nonnegative()),

  totalErrors: z.number().int().nonnegative(),
  errorsByType: z.record(z.string(), z.number().int().nonnegative()),
  stuckToolCallCount: z.number().int().nonnegative(),

  totalTokens: z.object({
    input: z.number().int().nonnegative(),
    output: z.number().int().nonnegative(),
    reasoning: z.number().int().nonnegative(),
    cacheRead: z.number().int().nonnegative(),
    cacheWrite: z.number().int().nonnegative(),
  }),
  totalCost: z.number().nonnegative(),

  compactionCount: z.number().int().nonnegative(),
  autoCompactionCount: z.number().int().nonnegative(),

  terminationReason: z.enum(TerminationReasons),

  /**
   * True when the counted figures cover only part of the session: the emitting scan stopped at
   * its row or byte ceiling (`SESSION_METRICS_WINDOW_MAX_ROWS` /
   * `SESSION_METRICS_WINDOW_MAX_BYTES`) before counting every stored row, or dropped a row body
   * because it is R2-offloaded, empty, or exceeds the per-row byte limit
   * (`SESSION_METRICS_WINDOW_MAX_ROW_BYTES`). When bounded, `totalCost` uses the stored running
   * session total when available; otherwise it seeds that total from stored rows within the
   * same read budget and uses it if the seed completes. If neither is available, it falls back
   * to the bounded window total.
   */
  metricsBounded: z.boolean().optional().default(false),

  model: z.string().max(MAX_SESSION_MODEL_ID_LENGTH).optional().default(''),

  ingestVersion: z.number().int().nonnegative().default(0),
});

export type SessionMetricsParams = z.infer<typeof SessionMetricsParamsSchema>;
export type SessionMetricsParamsInput = z.input<typeof SessionMetricsParamsSchema>;
