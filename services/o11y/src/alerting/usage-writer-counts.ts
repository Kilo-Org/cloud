import { UsageWriterCountsSchema } from '@kilocode/app-shared/observability';
import { z } from 'zod';
import type { AxiomClient } from '../signals/axiom';

const bySampleRate = z.object({
  sampleRate: z.number().positive().max(1),
  rejected: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  successes: z.int().nonnegative(),
  recentSuccesses: z.int().nonnegative(),
});

export async function readUsageWriterCounts(client: AxiomClient, observedAtMs: number) {
  // Leave 30s for log delivery. Retries in the same UTC minute query exactly
  // the same closed interval. Never infer health from an empty drain.
  const endMs = Math.floor(observedAtMs / 60_000) * 60_000 - 30_000;
  const startMs = endMs - 60_000;
  const result = await client({
    startMs,
    endMs,
    maxRows: 10,
    rowSchema: bySampleRate,
    apl: `['vercel']
| where _time >= datetime(${new Date(startMs).toISOString()}) and _time < datetime(${new Date(endMs).toISOString()})
| where ['vercel.environment'] == 'production' and ['vercel.projectName'] == 'kilocode-app' and ['vercel.route'] == '/api/internal/usage/record'
| where message contains 'usage_writer_admission' or message contains 'usage_record_completion'
| extend m = parse_json(message)
| where tostring(m.writer_caller) == 'queue'
| extend admission = tostring(m.event) == 'usage_writer_admission' and tostring(m.writer_class) == 'queue', completion = tostring(m.event) == 'usage_record_completion' and tostring(m.entrypoint) == 'writer_endpoint', outcome = tostring(m.outcome)
| where (admission and outcome == 'rejected') or completion
| extend success = outcome in ('recorded', 'duplicate'), sampleRate = todouble(m.sample_rate)
| summarize rejected = countif(admission), failed = countif(outcome in ('error', 'not_recorded')), successes = countif(success), recentSuccesses = countif(success and _time >= datetime(${new Date(endMs - 15_000).toISOString()})) by sampleRate`,
  });
  if (result.status !== 'ok' || !result.rows.length) return null;

  // Count admitted attempts at completion, not again from the 1% admission sample.
  // Success sampling can differ across deployments; failures and rejections must be complete.
  const counts = { rejected: 0, failed: 0, recentSuccesses: 0, estimatedSuccesses: 0 };
  for (const row of result.rows) {
    if (row.sampleRate !== 1 && (row.rejected || row.failed)) return null;
    if (row.recentSuccesses > row.successes) return null;
    counts.rejected += row.rejected;
    counts.failed += row.failed;
    counts.recentSuccesses += row.recentSuccesses;
    counts.estimatedSuccesses += row.successes / row.sampleRate;
  }
  const parsed = UsageWriterCountsSchema.safeParse(counts);
  return parsed.success ? parsed.data : null;
}
