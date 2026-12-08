import { z } from 'zod';

/**
 * The delete gate's Axiom half (Step 14, S5): server-side APL over the `kilo-audit` dataset
 * proving zero `ai.kilo.sts.bundle.delivered` reads naming this key in the past 30 days
 * (720 h), through the supported Axiom edge query endpoint (`AXIOM_EDGE_URL`, tabular
 * format — the legacy `/v1/datasets/_apl` path retires 2026-12-31 and rejects
 * query-budgeted tokens). A delivery names a key in
 * `data.attributes.secrets` (`NAME:version` rows) or, for an aliased `/shared` row, in
 * `data.attributes.sources` (`ref:/shared/NAME`); both are matched. Fail closed throughout:
 * no token, an unreachable Axiom, a partial result, an unparsable answer, or the STS delivery stream's own
 * watermark (its latest `bundle.delivered` event) older than 15 minutes — the relay is
 * lagging or down, so "zero reads" proves nothing — all refuse the delete. The key is a validated SCREAMING_SNAKE_CASE name and the
 * folder a canonical path, so interpolating them into APL is safe.
 */
export type AxiomDeleteGateResult =
  | { ok: true; reads: 0; watermarkMs: number }
  | { ok: false; reason: 'recent_reads_in_axiom'; reads: number }
  | { ok: false; reason: 'axiom_unavailable' };

const TabularSchema = z.looseObject({
  status: z.looseObject({ isPartial: z.boolean() }),
  tables: z.array(
    z.looseObject({
      name: z.string(),
      fields: z.array(z.looseObject({ name: z.string() })),
      columns: z.array(z.array(z.unknown())),
    })
  ),
});

const FRESH_WATERMARK_MS = 15 * 60 * 1000;

export function deleteGateApl(folder: string, key: string): string {
  return [
    `['kilo-audit']`,
    `| where _time > ago(720h)`,
    `| where type == 'ai.kilo.sts.bundle.delivered'`,
    `| where tostring(column_ifexists('data.attributes.secrets', '')) contains '"${key}:'`,
    ` or tostring(column_ifexists('data.attributes.sources', '')) contains 'ref:/shared/${key}"'`,
    `| summarize reads = count()`,
  ].join(' ');
}

export function watermarkApl(stsEnvironment: string): string {
  return [
    `['kilo-audit']`,
    `| where source == 'kilo:sts:${stsEnvironment}'`,
    `| where type == 'ai.kilo.sts.bundle.delivered'`,
    `| summarize latest = max(_time)`,
  ].join(' ');
}

/** Rows of the single non-totals table, or null when the answer is not that exact shape. */
function tabularRows(body: unknown): Record<string, unknown>[] | null {
  const parsed = TabularSchema.safeParse(body);
  if (!parsed.success || parsed.data.status.isPartial) return null;
  const tables = parsed.data.tables.filter(table => table.name !== '_totals');
  if (tables.length !== 1) return null;
  const [table] = tables;
  if (table.fields.length !== table.columns.length) return null;
  const length = table.columns[0]?.length ?? 0;
  if (table.columns.some(column => column.length !== length)) return null;
  return Array.from({ length }, (_, row) =>
    Object.fromEntries(
      table.fields.map((field, column) => [field.name, table.columns[column][row]])
    )
  );
}

/** The one explicit `reads` aggregate, or null when the answer does not carry exactly it. */
export function readsFromAxiomResponse(body: unknown): number | null {
  const rows = tabularRows(body);
  if (rows === null || rows.length !== 1) return null;
  const reads = rows[0].reads;
  return typeof reads === 'number' && Number.isFinite(reads) && reads >= 0 ? reads : null;
}

/** The latest ingested audit event time in epoch ms, or null when not provable. */
export function watermarkFromAxiomResponse(body: unknown): number | null {
  const rows = tabularRows(body);
  if (rows === null || rows.length !== 1) return null;
  const latest = rows[0].latest;
  if (typeof latest !== 'string') return null;
  const ms = Date.parse(latest);
  return Number.isFinite(ms) ? ms : null;
}

async function aplQuery(
  endpoint: string,
  token: string,
  apl: string,
  window: { start: string; end: string },
  fetcher: typeof fetch
): Promise<unknown> {
  const response = await fetcher(`${endpoint}?format=tabular`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ apl, startTime: window.start, endTime: window.end }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error('axiom query failed');
  return response.json();
}

export async function checkAxiomZeroReads(params: {
  endpoint: string;
  token: string | null;
  folder: string;
  key: string;
  stsEnvironment: string;
  fetcher?: typeof fetch;
  now?: number;
}): Promise<AxiomDeleteGateResult> {
  if (params.token === null) return { ok: false, reason: 'axiom_unavailable' };
  const fetcher = params.fetcher ?? fetch;
  const now = params.now ?? Date.now();
  const window = {
    start: new Date(now - 720 * 60 * 60 * 1000).toISOString(),
    end: new Date(now).toISOString(),
  };
  let reads: number | null;
  let watermark: number | null;
  try {
    const [readsBody, watermarkBody] = await Promise.all([
      aplQuery(
        params.endpoint,
        params.token,
        deleteGateApl(params.folder, params.key),
        window,
        fetcher
      ),
      aplQuery(params.endpoint, params.token, watermarkApl(params.stsEnvironment), window, fetcher),
    ]);
    reads = readsFromAxiomResponse(readsBody);
    watermark = watermarkFromAxiomResponse(watermarkBody);
  } catch {
    return { ok: false, reason: 'axiom_unavailable' };
  }
  if (reads === null || watermark === null) return { ok: false, reason: 'axiom_unavailable' };
  if (now - watermark > FRESH_WATERMARK_MS) return { ok: false, reason: 'axiom_unavailable' };
  if (reads > 0) return { ok: false, reason: 'recent_reads_in_axiom', reads };
  return { ok: true, reads: 0, watermarkMs: watermark };
}
