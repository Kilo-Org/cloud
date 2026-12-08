import { z } from 'zod';

/**
 * The delete gate's Axiom half (Step 14, S5): a server-side APL query over the `kilo-audit`
 * dataset proving zero `bundle.delivered` reads naming this key in the past 30 days (720 h).
 * Fail closed: no token, an unreachable Axiom, or an unparsable answer all refuse the delete.
 * The key is a validated SCREAMING_SNAKE_CASE name, so interpolating it into APL is safe.
 */
export type AxiomDeleteGateResult =
  | { ok: true; reads: 0 }
  | { ok: false; reason: 'recent_reads_in_axiom'; reads: number }
  | { ok: false; reason: 'axiom_unavailable' };

const AxiomResponseSchema = z.looseObject({
  tables: z
    .array(
      z.looseObject({
        columns: z.array(z.looseObject({ name: z.string() })).optional(),
        rows: z.array(z.array(z.unknown())).optional(),
      })
    )
    .optional(),
});

export function deleteGateApl(folder: string, key: string): string {
  return [
    `['kilo-audit']`,
    `| where _time > ago(720h)`,
    `| where type == 'ai.kilo.sts.bundle.delivered'`,
    `| where tostring(column_ifexists('data.attributes.secrets', '')) contains '${key}'`,
    ` or tostring(column_ifexists('data.attributes.folder', '')) == '${folder}' and tostring(column_ifexists('data.attributes.secrets', '')) contains '${key}'`,
    `| summarize reads = count()`,
  ].join(' ');
}

export function readsFromAxiomResponse(body: unknown): number | null {
  const parsed = AxiomResponseSchema.safeParse(body);
  if (!parsed.success) return null;
  const row = parsed.data.tables?.[0]?.rows?.[0];
  if (row === undefined) return null;
  for (const cell of row) {
    if (typeof cell === 'number' && Number.isFinite(cell)) return cell;
  }
  return null;
}

export async function checkAxiomZeroReads(params: {
  token: string | null;
  folder: string;
  key: string;
  fetcher?: typeof fetch;
}): Promise<AxiomDeleteGateResult> {
  if (params.token === null) return { ok: false, reason: 'axiom_unavailable' };
  const fetcher = params.fetcher ?? fetch;
  const now = new Date();
  const start = new Date(now.getTime() - 720 * 60 * 60 * 1000);
  let response: Response;
  try {
    response = await fetcher('https://api.axiom.co/v1/datasets/kilo-audit/query', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${params.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        apl: deleteGateApl(params.folder, params.key),
        startTime: start.toISOString(),
        endTime: now.toISOString(),
      }),
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    return { ok: false, reason: 'axiom_unavailable' };
  }
  if (!response.ok) return { ok: false, reason: 'axiom_unavailable' };
  const reads = readsFromAxiomResponse(await response.json().catch(() => null));
  if (reads === null) return { ok: false, reason: 'axiom_unavailable' };
  if (reads > 0) return { ok: false, reason: 'recent_reads_in_axiom', reads };
  return { ok: true, reads: 0 };
}
