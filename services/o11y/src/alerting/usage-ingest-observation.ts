import { UsageWriterCountsSchema } from '@kilocode/app-shared/observability';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { readO11ySecret } from '../secrets';
import { createAxiomClient, type AxiomClient } from '../signals/axiom';
import { getSignalStateDOStub } from '../signals/SignalStateDO';
import { CRITICAL_BACKLOG } from '../signals/usage-ingest-health';

export async function readUsageWriterCounts(client: AxiomClient, observedAtMs: number) {
  // Leave 30s for log delivery. Retries in the same UTC minute query exactly
  // the same closed interval. Never infer health from an empty drain.
  const endMs = Math.floor(observedAtMs / 60_000) * 60_000 - 30_000;
  const startMs = endMs - 60_000;
  const result = await client({
    startMs,
    endMs,
    maxRows: 1,
    rowSchema: UsageWriterCountsSchema,
    apl: `['vercel']
| where _time >= datetime(${new Date(startMs).toISOString()}) and _time < datetime(${new Date(endMs).toISOString()})
| where ['vercel.environment'] == 'production' and ['vercel.projectName'] == 'kilocode-app' and ['vercel.route'] == '/api/internal/usage/record'
| where message contains 'usage_writer_admission' or message contains 'usage_record_completion'
| extend m = parse_json(message)
| where tostring(m.writer_caller) == 'queue'
| extend admission = tostring(m.event) == 'usage_writer_admission' and tostring(m.writer_class) == 'queue', completion = tostring(m.event) == 'usage_record_completion' and tostring(m.entrypoint) == 'writer_endpoint', outcome = tostring(m.outcome)
| summarize rejected = countif(admission and outcome == 'rejected'), failed = countif(completion and outcome in ('error', 'not_recorded')), recentSuccesses = countif(completion and outcome in ('recorded', 'duplicate') and _time >= datetime(${new Date(endMs - 15_000).toISOString()}))`,
  });
  return result.status === 'ok' ? (result.rows[0] ?? null) : null;
}

async function publish(env: Env, ctx: SecretsExecutionContext, backlog: number | null) {
  const observedAtMs = Date.now();
  let writer = null;
  // Neither a critical stop nor a failed native observation waits for logs.
  if (backlog !== null && backlog < CRITICAL_BACKLOG) {
    try {
      const token = await readO11ySecret(env, 'O11Y_AXIOM_QUERY_TOKEN', ctx);
      writer = await readUsageWriterCounts(createAxiomClient(fetch, token), observedAtMs);
    } catch {
      // Missing writer telemetry is an explicit hold, never a zero error count.
    }
  }
  await getSignalStateDOStub(env).recordUsageHealth({ observedAtMs, backlog, writer });
}

export function publishUsageHealth(
  env: Env,
  ctx: SecretsExecutionContext | undefined,
  backlog: number | null
) {
  if (!ctx || env.O11Y_ENVIRONMENT === 'local') return;
  ctx.waitUntil(
    publish(env, ctx, backlog).catch(() => {
      console.error({ event: 'usage_ingest_health', error: 'publish_failed' });
    })
  );
}
