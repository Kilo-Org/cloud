import { z } from 'zod';
import {
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  InternalReadProxyServiceErrorSchema,
} from './internal-read-proxy';

export const INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS = [
  'cloudflare-logpush',
  'vercel',
  'kilo-audit',
] as const;
export const INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS = 7 * 24 * 60 * 60 * 1000;
export const INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS = 200;

export const InternalReadProxyAxiomAplRequestSchema = z
  .strictObject({
    apl: z.string().trim().min(1).max(16_384),
    startTime: z.iso.datetime(),
    endTime: z.iso.datetime(),
    maxRows: z.number().int().min(1).max(INTERNAL_READ_PROXY_MAX_RESULT_ROWS).optional(),
    timeoutMs: z.number().int().min(1_000).max(30_000).optional(),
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
export type InternalReadProxyAxiomAplRequest = z.infer<
  typeof InternalReadProxyAxiomAplRequestSchema
>;

const AxiomAplSuccessSchema = z.strictObject({
  status: z.literal('ok'),
  columns: z
    .array(z.strictObject({ name: z.string(), type: z.string() }))
    .max(INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS),
  rows: z.array(z.array(z.unknown())).max(INTERNAL_READ_PROXY_MAX_RESULT_ROWS),
  rowCount: z.number().int().nonnegative().max(INTERNAL_READ_PROXY_MAX_RESULT_ROWS),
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
export type InternalReadProxyAxiomAplResult = z.infer<typeof InternalReadProxyAxiomAplResultSchema>;
