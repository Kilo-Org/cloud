import { z } from 'zod';
import { InternalReadProxyServiceErrorSchema } from './internal-read-proxy';

/**
 * Read-only performance-profile telemetry contracts for `services/internal-read-proxy`.
 *
 * `POST /v1/cloudflare/pprof` returns a server-projected Cloudflare Workers/DO pprof flamegraph
 * (CPU or heap frames) and `POST /v1/traces/waterfall` returns Sentry/OTel span waterfalls for
 * the allowlisted production repositories. Both routes are read-only, bounded, and redacted.
 */

export const PERF_PROFILE_ALLOWED_REPOS = [
  'Kilo-Org/cloud',
  'Kilo-Org/bouncer',
  'Kilo-Org/kilocode',
] as const;
export type PerfProfileRepo = (typeof PERF_PROFILE_ALLOWED_REPOS)[number];
export const PerfProfileRepoSchema = z.enum(PERF_PROFILE_ALLOWED_REPOS);

export const PERF_PROFILE_SURFACE_IDS = ['perf-profile-cloud'] as const;
export type PerfProfileSurfaceId = (typeof PERF_PROFILE_SURFACE_IDS)[number];
export const PerfProfileSurfaceIdSchema = z.enum(PERF_PROFILE_SURFACE_IDS);

export const PERF_PROFILE_WINDOWS = ['1h', '24h', '7d'] as const;
export type PerfProfileWindow = (typeof PERF_PROFILE_WINDOWS)[number];
export const PerfProfileWindowSchema = z.enum(PERF_PROFILE_WINDOWS);

export const PERF_PROFILE_WINDOW_MS: Readonly<Record<PerfProfileWindow, number>> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

export const PERF_PROFILE_MIN_TIMEOUT_MS = 1_000;
export const PERF_PROFILE_MAX_TIMEOUT_MS = 30_000;
export const PERF_PROFILE_DEFAULT_TIMEOUT_MS = 20_000;

export const PERF_PROFILE_MAX_PROFILES = 20;
export const PERF_PROFILE_MAX_FRAMES_PER_PROFILE = 500;
export const PERF_PROFILE_MAX_TRACE_RECORDS = 50;
export const PERF_PROFILE_MAX_SPANS = 500;
export const PERF_PROFILE_MAX_SYMBOL_CHARS = 240;
export const PERF_PROFILE_MAX_SERVICE_CHARS = 120;
export const PERF_PROFILE_MAX_TRACE_ID_CHARS = 128;
export const PERF_PROFILE_MAX_SPAN_ID_CHARS = 128;
export const PERF_PROFILE_MAX_LINE = 10_000_000;
export const PERF_PROFILE_MAX_DURATION_MS = 86_400_000;

const PerfProfileRequestShape = {
  repo: PerfProfileRepoSchema,
  surfaceId: PerfProfileSurfaceIdSchema,
  window: PerfProfileWindowSchema,
  timeoutMs: z
    .number()
    .int()
    .min(PERF_PROFILE_MIN_TIMEOUT_MS)
    .max(PERF_PROFILE_MAX_TIMEOUT_MS)
    .optional(),
};

export const InternalReadProxyPerfProfileRequestSchema = z.strictObject(PerfProfileRequestShape);
export type InternalReadProxyPerfProfileRequest = z.infer<
  typeof InternalReadProxyPerfProfileRequestSchema
>;

export const PerfProfileNamespaceIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9]{1,64}$/, 'namespaceId must be 1-64 alphanumeric characters');
export const PerfProfileActorIdSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/i, 'actorId must be a 64-character hexadecimal string');

export const InternalReadProxyCloudflarePprofRequestSchema = z
  .strictObject({
    ...PerfProfileRequestShape,
    namespaceId: PerfProfileNamespaceIdSchema.optional(),
    actorId: PerfProfileActorIdSchema.optional(),
  })
  .superRefine((value, ctx) => {
    const hasNamespace = value.namespaceId !== undefined;
    const hasActor = value.actorId !== undefined;
    if (hasNamespace === hasActor) return;
    ctx.addIssue({
      code: 'custom',
      path: [hasNamespace ? 'actorId' : 'namespaceId'],
      message: 'namespaceId and actorId must be provided together',
    });
  });
export const InternalReadProxyPprofRequestSchema = InternalReadProxyCloudflarePprofRequestSchema;
export const InternalReadProxyTraceWaterfallRequestSchema =
  InternalReadProxyPerfProfileRequestSchema;
export type InternalReadProxyCloudflarePprofRequest = z.infer<
  typeof InternalReadProxyCloudflarePprofRequestSchema
>;
export type InternalReadProxyPprofRequest = InternalReadProxyCloudflarePprofRequest;
export type InternalReadProxyTraceWaterfallRequest = InternalReadProxyPerfProfileRequest;

const positiveLine = z.number().int().positive().max(PERF_PROFILE_MAX_LINE);

export const InternalReadProxyPprofFrameSchema = z
  .strictObject({
    cumulativeValue: z.number().finite().nonnegative(),
    file: z.string().trim().min(1).max(PERF_PROFILE_MAX_SYMBOL_CHARS).optional(),
    line: positiveLine.optional(),
    selfValue: z.number().finite().nonnegative(),
    symbol: z.string().trim().min(1).max(PERF_PROFILE_MAX_SYMBOL_CHARS),
  })
  .readonly();
export type InternalReadProxyPprofFrame = z.infer<typeof InternalReadProxyPprofFrameSchema>;

export const InternalReadProxyPprofProfileSchema = z
  .strictObject({
    capturedAt: z.iso.datetime().optional(),
    frames: z
      .array(InternalReadProxyPprofFrameSchema)
      .max(PERF_PROFILE_MAX_FRAMES_PER_PROFILE)
      .readonly(),
    kind: z.enum(['cpu', 'heap']),
    service: z.string().trim().min(1).max(PERF_PROFILE_MAX_SERVICE_CHARS),
    totalValue: z.number().finite().nonnegative(),
  })
  .readonly();
export type InternalReadProxyPprofProfile = z.infer<typeof InternalReadProxyPprofProfileSchema>;

export const InternalReadProxyPprofFlamegraphSchema = z
  .strictObject({
    profiles: z
      .array(InternalReadProxyPprofProfileSchema)
      .max(PERF_PROFILE_MAX_PROFILES)
      .readonly(),
  })
  .readonly();
export type InternalReadProxyPprofFlamegraph = z.infer<
  typeof InternalReadProxyPprofFlamegraphSchema
>;

export const InternalReadProxyTraceSpanSchema = z
  .strictObject({
    count: z.number().int().positive().max(1_000_000),
    file: z.string().trim().min(1).max(PERF_PROFILE_MAX_SYMBOL_CHARS).optional(),
    line: positiveLine.optional(),
    name: z.string().trim().min(1).max(PERF_PROFILE_MAX_SYMBOL_CHARS),
    p95Ms: z.number().finite().nonnegative().max(PERF_PROFILE_MAX_DURATION_MS),
    parentSpanId: z.string().trim().min(1).max(PERF_PROFILE_MAX_SPAN_ID_CHARS).optional(),
    service: z.string().trim().min(1).max(PERF_PROFILE_MAX_SERVICE_CHARS),
    spanId: z.string().trim().min(1).max(PERF_PROFILE_MAX_SPAN_ID_CHARS),
  })
  .readonly();
export type InternalReadProxyTraceSpan = z.infer<typeof InternalReadProxyTraceSpanSchema>;

export const InternalReadProxyTraceRecordSchema = z
  .strictObject({
    spans: z.array(InternalReadProxyTraceSpanSchema).max(PERF_PROFILE_MAX_SPANS).readonly(),
    traceId: z.string().trim().min(1).max(PERF_PROFILE_MAX_TRACE_ID_CHARS),
  })
  .readonly();
export type InternalReadProxyTraceRecord = z.infer<typeof InternalReadProxyTraceRecordSchema>;

export const InternalReadProxyTraceWaterfallSchema = z
  .strictObject({
    traces: z
      .array(InternalReadProxyTraceRecordSchema)
      .max(PERF_PROFILE_MAX_TRACE_RECORDS)
      .readonly(),
  })
  .readonly();
export type InternalReadProxyTraceWaterfall = z.infer<typeof InternalReadProxyTraceWaterfallSchema>;

const OkBase = {
  status: z.literal('ok'),
  durationMs: z.number().int().nonnegative(),
  rowCount: z.number().int().nonnegative().max(1_000),
};

export const InternalReadProxyPprofOkResultSchema = z.strictObject({
  ...OkBase,
  profiles: z.array(InternalReadProxyPprofProfileSchema).max(PERF_PROFILE_MAX_PROFILES).readonly(),
});
export type InternalReadProxyPprofOkResult = z.infer<typeof InternalReadProxyPprofOkResultSchema>;

export const InternalReadProxyPprofResultSchema = z.discriminatedUnion('status', [
  InternalReadProxyPprofOkResultSchema,
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxyPprofResult = z.infer<typeof InternalReadProxyPprofResultSchema>;

export const InternalReadProxyTraceWaterfallOkResultSchema = z.strictObject({
  ...OkBase,
  traces: z
    .array(InternalReadProxyTraceRecordSchema)
    .max(PERF_PROFILE_MAX_TRACE_RECORDS)
    .readonly(),
});
export type InternalReadProxyTraceWaterfallOkResult = z.infer<
  typeof InternalReadProxyTraceWaterfallOkResultSchema
>;

export const InternalReadProxyTraceWaterfallResultSchema = z.discriminatedUnion('status', [
  InternalReadProxyTraceWaterfallOkResultSchema,
  InternalReadProxyServiceErrorSchema,
]);
export type InternalReadProxyTraceWaterfallResult = z.infer<
  typeof InternalReadProxyTraceWaterfallResultSchema
>;
