import * as auth from '@kilocode/worker-utils/internal-auth-observation';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { z } from 'zod';
import { readO11yAnalyticsToken, type O11ySecretsEnv } from './secrets';

/**
 * Item 9 of the secrets design (section 9.4), read side. `notifications` and `usage-ingest` also
 * write each `kilo_internal_auth` counter line as an Analytics Engine data point in the shared
 * `kilo_internal_auth` dataset. This Worker has Logpush and the Analytics Engine SQL credentials
 * its alerting uses, so once a minute it reads one closed window and writes the same line shape,
 * with `source: 'analytics_engine'` and its `window`, to the log, where Logpush ships it to Axiom.
 *
 * Both writers have Logpush as well, so their own lines (no `source`) reach Axiom directly too.
 * Per-receiver totals for `notifications` and `usage-ingest` use only this relay stream: take the
 * `source: 'analytics_engine'` lines and drop the direct ones, or each request counts twice. Every
 * other receiver has only its direct stream.
 *
 * A data point can reach Analytics Engine after the minute it counts for, so the reader runs two
 * minutes behind: it reads the window `[T-3m, T-2m)` for the cron's own scheduled time `T` (not the
 * wall clock when the query happens to run), so a slow alerting pass can neither skip a window nor
 * read a different one. Points that arrive later than two minutes are lost — the accepted trade for
 * a reader with no watermark. Rows are grouped by the data point's own `index1` minute, the true
 * bucket start, and each line carries its `window`: a duplicated cron retry repeats a
 * `(window, minute, receiver, route, auth, caller)` row with a count that can only grow, so the
 * gate takes `max(count)` per that key and then sums over windows, which stays exact either way.
 */
export type InternalAuthCounterEnv = O11ySecretsEnv & {
  O11Y_CF_ACCOUNT_ID: string;
};

/** The only receivers this reader covers, so no other writer can reach Axiom through it. */
const RECEIVERS = ['notifications', 'usage-ingest'] as const;

const RowSchema = z.object({
  receiver: z.enum(RECEIVERS),
  route: z.string().regex(/^[a-z][a-z_]{0,63}$/),
  auth: z.enum(auth.INTERNAL_AUTH_METHODS),
  caller: z
    .string()
    .refine(value => value === 'unknown' || auth.INTERNAL_CALLERS.includes(value), 'caller'),
  accepted: z.union([z.number(), z.string()]),
  minute: z.union([z.number(), z.string()]),
  window: z.union([z.number(), z.string()]),
});

/**
 * The closed window this run reads: the minute starting three minutes before the scheduled time.
 * Epoch seconds, always a minute boundary, so the SQL is a literal integer and the line's `window`
 * is the same value.
 */
function windowStartSeconds(scheduledTimeMs: number): number {
  const threeMinutesMs = 3 * 60_000;
  return (Math.floor((scheduledTimeMs - threeMinutesMs) / 60_000) * 60_000) / 1000;
}

function sqlFor(windowStart: number): string {
  const fields = auth.INTERNAL_AUTH_ANALYTICS_BLOB_FIELDS;
  const blobs = fields.map((field, index) => `blob${index + 1} AS ${field}`).join(',\n\t\t');
  return `
	SELECT
		${blobs},
		SUM(_sample_interval * ${auth.INTERNAL_AUTH_ANALYTICS_COUNT_COLUMN}) AS accepted,
		toUInt32(${auth.INTERNAL_AUTH_ANALYTICS_MINUTE_COLUMN}) AS minute
	FROM ${auth.INTERNAL_AUTH_COUNTER_DATASET}
	WHERE timestamp >= toDateTime(${windowStart})
		AND timestamp < toDateTime(${windowStart + 60})
	GROUP BY ${[...fields, 'minute'].join(', ')}
`;
}

function log(event: string, fields: Record<string, unknown>): void {
  try {
    console.log(JSON.stringify({ event, ...fields }));
  } catch {
    // Dropped; alerting and the cron are unaffected.
  }
}

/**
 * Error names known to come from the runtime, the platform and this Worker's secret readers.
 * Any other name is replaced: a caught error can carry request data in an invented name.
 */
const SAFE_ERROR_CLASSES = [
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'AbortError',
  'TimeoutError',
  'SecretNotConfiguredError',
  'SecretUnavailableError',
] as const;

/** A fixed label for a caught value; a message, stack or name can quote request data. */
function errorClassName(error: unknown): string {
  if (!(error instanceof Error)) return 'non_error';
  const safeClass = SAFE_ERROR_CLASSES.find(className => className === error.name);
  return safeClass ?? 'Error';
}

/**
 * Reads one closed window from Analytics Engine and writes one `kilo_internal_auth` line per row.
 * Never throws: a failure is reported as one fixed line and the cron continues.
 */
export async function summarizeInternalAuthCounter(
  env: InternalAuthCounterEnv,
  ctx?: SecretsExecutionContext,
  scheduledTimeMs: number = Date.now()
): Promise<void> {
  const window = windowStartSeconds(scheduledTimeMs);
  let token: string;
  try {
    token = await readO11yAnalyticsToken(env, ctx);
  } catch (error) {
    log('o11y_internal_auth_summary_failed', {
      reason: 'token',
      errorClass: errorClassName(error),
    });
    return;
  }
  let response: Response;
  try {
    response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${env.O11Y_CF_ACCOUNT_ID}/analytics_engine/sql`,
      { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: sqlFor(window) }
    );
  } catch (error) {
    log('o11y_internal_auth_summary_failed', {
      reason: 'fetch',
      errorClass: errorClassName(error),
    });
    return;
  }
  if (!response.ok) {
    log('o11y_internal_auth_summary_failed', { reason: 'query', status: response.status });
    return;
  }
  let rows: unknown[];
  try {
    const parsed = z.object({ data: z.array(z.unknown()) }).safeParse(await response.json());
    if (!parsed.success) {
      log('o11y_internal_auth_summary_failed', { reason: 'shape' });
      return;
    }
    rows = parsed.data.data;
  } catch (error) {
    log('o11y_internal_auth_summary_failed', {
      reason: error instanceof SyntaxError ? 'shape' : 'fetch',
      errorClass: errorClassName(error),
    });
    return;
  }

  for (const raw of rows) {
    const row = RowSchema.safeParse({ window, ...(raw as Record<string, unknown>) });
    if (!row.success) {
      log('o11y_internal_auth_summary_failed', { reason: 'row' });
      continue;
    }
    const count = Math.round(Number(row.data.accepted));
    const minute = Math.round(Number(row.data.minute));
    if (!Number.isFinite(count) || count <= 0 || !Number.isFinite(minute)) continue;
    log(auth.INTERNAL_AUTH_OBSERVATION_EVENT, {
      v: 1,
      source: 'analytics_engine',
      receiver: row.data.receiver,
      route: row.data.route,
      auth: row.data.auth,
      caller: row.data.caller,
      count,
      minute,
      window: row.data.window,
    });
  }
}
