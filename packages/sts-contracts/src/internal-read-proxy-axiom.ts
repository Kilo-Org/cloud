import { z } from 'zod';
import {
  INTERNAL_READ_PROXY_MAX_RESULT_ROWS,
  InternalReadProxyServiceErrorSchema,
} from './internal-read-proxy';
import internalReadProxyCliContract from './internal-read-proxy-cli.json';

export const INTERNAL_READ_PROXY_AXIOM_ALLOWED_DATASETS = [
  'cloudflare-logpush',
  'vercel',
  'kilo-audit',
  'cloudflare-workers-uts',
  'byok-encryption',
] as const;
const AXIOM_MAX_WINDOW_DAYS = internalReadProxyCliContract.bounds.axiom.maxWindowDays;
export const INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS = AXIOM_MAX_WINDOW_DAYS * 24 * 60 * 60 * 1000;
export const INTERNAL_READ_PROXY_AXIOM_MAX_COLUMNS =
  internalReadProxyCliContract.bounds.maxResultColumns;

export const InternalReadProxyAxiomAplRequestSchema = z
  .strictObject({
    apl: z.string().trim().min(1).max(internalReadProxyCliContract.bounds.axiom.maxAplChars),
    startTime: z.iso.datetime(),
    endTime: z.iso.datetime(),
    maxRows: z
      .number()
      .int()
      .min(internalReadProxyCliContract.bounds.axiom.minMaxRows)
      .max(INTERNAL_READ_PROXY_MAX_RESULT_ROWS)
      .optional(),
    timeoutMs: z
      .number()
      .int()
      .min(internalReadProxyCliContract.bounds.axiom.minTimeoutMs)
      .max(internalReadProxyCliContract.bounds.axiom.maxTimeoutMs)
      .optional(),
  })
  .superRefine(({ startTime, endTime }, ctx) => {
    const spanMs = Date.parse(endTime) - Date.parse(startTime);
    if (
      !(spanMs >= internalReadProxyCliContract.bounds.axiom.minWindowMs) ||
      spanMs > INTERNAL_READ_PROXY_AXIOM_MAX_SPAN_MS
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['endTime'],
        message: `endTime must be after startTime by at most ${AXIOM_MAX_WINDOW_DAYS} days`,
      });
    }
  });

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
