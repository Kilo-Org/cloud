import { z } from 'zod';
import { InternalReadProxyServiceErrorSchema } from './internal-read-proxy';
import InternalReadProxyContract from './internal-read-proxy-contract.json';

export const INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS = [
  'cloudflare-logpush',
  'vercel',
  'kilo-audit',
  'cloudflare-workers-uts',
  'byok-encryption',
] as const;
export const INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS =
  InternalReadProxyContract.bounds.axiom.maxSpanMs;
export const INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS = 200;
const AXIOM_BOUNDS = InternalReadProxyContract.bounds.axiom;

export const InternalReadProxyAxiomAplRequestSchema = z
  .strictObject({
    apl: z.string().trim().min(1).max(16_384),
    startTime: z.iso.datetime(),
    endTime: z.iso.datetime(),
    maxRows: z.number().int().min(1).max(AXIOM_BOUNDS.maxRows).optional(),
    timeoutMs: z
      .number()
      .int()
      .min(AXIOM_BOUNDS.minTimeoutMs)
      .max(AXIOM_BOUNDS.maxTimeoutMs)
      .optional(),
  })
  .superRefine(({ startTime, endTime }, ctx) => {
    const spanMs = Date.parse(endTime) - Date.parse(startTime);
    if (!(spanMs > 0) || spanMs > INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['endTime'],
        message: 'endTime must be after startTime by at most 7 days',
      });
    }
  });

const AxiomAplSuccessSchema = z.strictObject({
  status: z.literal('ok'),
  columns: z
    .array(z.strictObject({ name: z.string(), type: z.string() }))
    .max(INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS),
  rows: z.array(z.array(z.unknown())).max(AXIOM_BOUNDS.maxRows),
  rowCount: z.number().int().nonnegative().max(AXIOM_BOUNDS.maxRows),
  truncated: z.boolean(),
  isPartial: z.boolean(),
  isEstimate: z.boolean(),
  durationMs: z.number().int().nonnegative(),
});
export const InternalReadProxyAxiomAplResultSchema = z
  .discriminatedUnion('status', [AxiomAplSuccessSchema, InternalReadProxyServiceErrorSchema])
  .superRefine((result, ctx) => {
    if (result.status !== 'ok') return;
    if (result.rowCount !== result.rows.length) {
      ctx.addIssue({ code: 'custom', path: ['rowCount'], message: 'row count mismatch' });
    }
    if (result.rows.some(row => row.length !== result.columns.length)) {
      ctx.addIssue({ code: 'custom', path: ['rows'], message: 'row width mismatch' });
    }
  });
