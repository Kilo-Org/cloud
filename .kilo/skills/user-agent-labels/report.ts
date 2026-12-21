// Summarizes `supabase db query --output-format json` user-agent counts by label.
// Usage: node .kilo/skills/user-agent-labels/report.ts <export.json> [baseline-user-agent.ts]
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

type Row = { http_user_agent: string; request_count: number | string };
type Labeler = (userAgent: string) => string;

const [exportPath, baselinePath] = process.argv.slice(2);
if (!exportPath) throw new Error('Usage: report.ts <export.json> [baseline-user-agent.ts]');

const load = async (path: string): Promise<Labeler> =>
  (await import(pathToFileURL(resolve(path)).href)).getUserAgentName;
const currentPath = fileURLToPath(
  new URL('../../../apps/web/src/lib/user-agent.ts', import.meta.url)
);
const current = await load(currentPath);
const baseline = baselinePath ? await load(baselinePath) : undefined;

const { rows } = JSON.parse(readFileSync(exportPath, 'utf8')) as { rows: Row[] };
const total = rows.reduce((sum, row) => sum + Number(row.request_count), 0);
const labels = new Map<string, { count: number; examples: string[] }>();
const changes = new Map<string, number>();

for (const row of rows) {
  const count = Number(row.request_count);
  const label = current(row.http_user_agent);
  const entry = labels.get(label) ?? { count: 0, examples: [] };
  entry.count += count;
  if (entry.examples.length < 3) entry.examples.push(`${count}\t${row.http_user_agent.slice(0, 160)}`);
  labels.set(label, entry);

  const before = baseline?.(row.http_user_agent);
  if (before !== undefined && before !== label) {
    const key = `${before} -> ${label}`;
    changes.set(key, (changes.get(key) ?? 0) + count);
  }
}

console.log(`${rows.length} distinct agents, ${total} requests\n`);
for (const [label, { count, examples }] of [...labels].sort((a, b) => b[1].count - a[1].count)) {
  console.log(`${label}  ${count} (${((100 * count) / total).toFixed(2)}%)`);
  for (const example of examples) console.log(`    ${example}`);
}
if (baseline) {
  console.log('\nLabel changes against the baseline:');
  for (const [change, count] of [...changes].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${count}\t${change}`);
  }
}
