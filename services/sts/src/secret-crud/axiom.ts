import { z } from 'zod';

/**
 * The delete gate's Axiom half (Step 14, S5): server-side APL over the `kilo-audit` dataset
 * proving zero `ai.kilo.sts.bundle.delivered` reads naming this key in the past 30 days,
 * through the supported Axiom edge query endpoint (`AXIOM_EDGE_URL`, tabular format — the
 * legacy `/v1/datasets/_apl` path retires 2026-12-31 and rejects query-budgeted tokens).
 * The scanned window is 744 h: the 720 h silence proof plus BundleDO's 24 h revalidation
 * sample interval, so a full delivery just outside 720 h cannot suppress the one sample
 * that would have landed inside it. A delivery names a key in `data.attributes.secrets`
 * (`NAME:version` rows) or, for an aliased `/shared` row, in the index-aligned
 * `data.attributes.sources` (`ref:/shared/NAME`); for an own-folder target the two arrays
 * are matched pairwise, so a shared-sourced entry never counts as a read of the folder's
 * own copy, while a missing or `unknown` provenance still counts (fail closed). Fail closed
 * throughout: no token, an unreachable Axiom, a partial result, an unparsable answer, or
 * the STS delivery stream's own watermark (its latest `bundle.delivered` event) older than
 * 15 minutes — the relay is lagging or down, so "zero reads" proves nothing — all refuse
 * the delete. The key is a validated SCREAMING_SNAKE_CASE name, the folder a canonical
 * path, and the workload a validated name, so interpolating them into APL is safe.
 */
export type AxiomDeleteGateResult =
  | {
      ok: true;
      reads: 0;
      watermarkMs: number;
      /** Highest stamped producer sequence per workload in Axiom (0 when none landed yet). */
      axiomMaxSeqByWorkload: Record<string, number>;
    }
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

export const DELETE_EVIDENCE_WINDOW_HOURS = 744;
const FRESH_WATERMARK_MS = 15 * 60 * 1000;

/** Each STS deployment's own audit dataset, unless an explicit override names another. */
export function auditDataset(stsEnvironment: string, override?: string | null): string {
  if (override !== undefined && override !== null && override !== '') return override;
  return stsEnvironment === 'production' ? 'kilo-audit' : `kilo-audit-${stsEnvironment}`;
}

/** Each environment's audit-relay Worker script name, unless explicitly overridden. */
export function relayScriptName(stsEnvironment: string, override?: string | null): string {
  if (override !== undefined && override !== null && override !== '') return override;
  return stsEnvironment === 'production' ? 'audit-relay' : `audit-relay-${stsEnvironment}`;
}

export function deleteGateApl(
  folder: string,
  key: string,
  stsEnvironment: string,
  datasetOverride?: string | null,
  ownerWorkload?: string
): string {
  const head = [
    `['${auditDataset(stsEnvironment, datasetOverride)}']`,
    `| where _time > ago(${DELETE_EVIDENCE_WINDOW_HOURS}h)`,
    `| where source == 'kilo:sts:${stsEnvironment}'`,
    `| where type == 'ai.kilo.sts.bundle.delivered'`,
  ];
  if (folder !== '/shared' && ownerWorkload !== undefined && ownerWorkload.length > 0) {
    // An own-folder secret can only ever be delivered to its one owning workload. Entries
    // are matched index-aligned (`with_itemindex`, the form Axiom APL supports): only a
    // direct shared fallback (`src == 'shared'`, the resolver serving `/shared/<key>` for
    // a name the own folder never held) is excluded. A `ref:/shared/...` source on a
    // same-named entry is this folder's local alias row being read, so it counts, as do
    // missing and 'unknown' provenances (fail closed).
    return [
      ...head,
      `| where tostring(column_ifexists('data.attributes.workload', '')) == '${ownerWorkload}'`,
      `| extend secrets_arr = column_ifexists('data.attributes.secrets', dynamic([])), sources_arr = column_ifexists('data.attributes.sources', dynamic([]))`,
      `| mv-expand with_itemindex=idx secrets_arr`,
      `| extend src = tostring(sources_arr[toint(idx)])`,
      `| where tostring(secrets_arr) startswith '${key}:' and src != 'shared'`,
      `| summarize reads = dcount(id)`,
    ].join(' ');
  }
  // `/shared` has no single owner and keeps scanning every workload and both arrays.
  return [
    ...head,
    `| extend named = array_concat(column_ifexists('data.attributes.secrets', dynamic([])), column_ifexists('data.attributes.sources', dynamic([])))`,
    `| mv-expand named`,
    `| where tostring(named) startswith '${key}:' or tostring(named) == 'ref:/shared/${key}'`,
    `| summarize reads = dcount(id)`,
  ].join(' ');
}

/**
 * Relay Worker logs that make zero Axiom reads inconclusive: terminal delivery and hole
 * signals across the 744 h audit window, plus custody registration failures in the last
 * 3 h (2 h sweep freshness + 1 h hourly sweep interval, so any invalidated sweep expires
 * before the failure signal clears).
 */
export function relaySignalsApl(stsEnvironment: string, scriptOverride?: string | null): string {
  return [
    `['cloudflare-logpush']`,
    `| where _time > ago(${DELETE_EVIDENCE_WINDOW_HOURS}h)`,
    `| where ScriptName == '${relayScriptName(stsEnvironment, scriptOverride)}'`,
    `| project _time, Logs`,
    `| mv-expand Logs`,
    `| extend event = parse_json(tostring(Logs.Message[0])), log_time = _time`,
    `| where tostring(event.stream) startswith 'sts:${stsEnvironment}:bundle:'`,
    `| summarize signals = countif(tostring(event.event) in ('audit_relay.dead_letter_axiom_owed', 'audit_relay.sequence_hole', 'audit_relay.hole_check_failed', 'audit_relay.batch_delivery_dropped') or (tostring(event.event) == 'audit_relay.custody_register_failed' and log_time > ago(3h)))`,
  ].join(' ');
}

/**
 * The relay's latest hourly hole sweep, from its Worker logs: fresh (inside 2 h) only
 * counts when the newest sweep itself is clean — zero check failures and zero retained
 * custody for STS bundle streams (parked manual-resend records, Axiom-owed rows,
 * unresolved sequence holes), as counted authoritatively from the relay's registry and
 * per-stream objects at sweep time. A missing field is not a zero (`toint` of an absent
 * key is null), so a sweep that could not read custody never reads as clean.
 */
export function relaySweepApl(
  stsEnvironment: string,
  scriptOverride?: string | null,
  nowMs = Date.now()
): string {
  const minSweepMs = nowMs - 2 * 60 * 60 * 1000;
  return [
    `['cloudflare-logpush']`,
    `| where _time > ago(3h)`,
    `| where ScriptName == '${relayScriptName(stsEnvironment, scriptOverride)}'`,
    `| project Logs`,
    `| mv-expand Logs`,
    `| extend event = parse_json(tostring(Logs.Message[0])), sweep_ms = tolong(Logs.TimestampMs)`,
    `| where tostring(event.event) == 'audit_relay.hole_sweep'`,
    `| where isnotnull(sweep_ms)`,
    `| top 1 by sweep_ms desc`,
    `| extend clean = sweep_ms >= ${minSweepMs} and toint(event.failures) == 0 and toint(event.hot_copy_parked) == 0 and toint(event.dead_letter_axiom_owed) == 0 and toint(event.direct_axiom_pending) == 0 and toint(event.incomplete_scans) == 0 and toint(event.sequence_holes) == 0`,
    `| summarize fresh_clean_sweeps = countif(clean)`,
  ].join(' ');
}

/**
 * Highest producer sequence per workload that Axiom has ingested, from the `seq` the
 * relay stamps on its Axiom copies. Together with each BundleDO's local scanned suffix
 * this proves no producer suffix (or pruned prefix) fell between the local log and Axiom.
 * Deliberately NOT bounded to the 744 h read window: a legacy idle workload (no producer
 * stamp yet) whose last deliveries predate the window still proves coverage from its
 * full-retention max(seq); the caller queries it over the full dataset window.
 */
export function axiomMaxSeqApl(stsEnvironment: string, datasetOverride?: string | null): string {
  return [
    `['${auditDataset(stsEnvironment, datasetOverride)}']`,
    `| where source == 'kilo:sts:${stsEnvironment}'`,
    `| where type == 'ai.kilo.sts.bundle.delivered'`,
    `| summarize axiom_max_seq = max(toint(column_ifexists('seq', 0))) by workload = tostring(column_ifexists('data.attributes.workload', ''))`,
  ].join(' ');
}

export function watermarkApl(stsEnvironment: string, datasetOverride?: string | null): string {
  return [
    `['${auditDataset(stsEnvironment, datasetOverride)}']`,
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

/** The one explicit `fresh_clean_sweeps` aggregate, or null when not exactly it. */
export function freshCleanSweepsFromAxiomResponse(body: unknown): number | null {
  const rows = tabularRows(body);
  if (rows === null || rows.length !== 1) return null;
  const sweeps = rows[0].fresh_clean_sweeps;
  return typeof sweeps === 'number' && Number.isFinite(sweeps) && sweeps >= 0 ? sweeps : null;
}

/** The one explicit `signals` aggregate, or null when the answer does not carry exactly it. */
export function signalsFromAxiomResponse(body: unknown): number | null {
  const rows = tabularRows(body);
  if (rows === null || rows.length !== 1) return null;
  const signals = rows[0].signals;
  return typeof signals === 'number' && Number.isFinite(signals) && signals >= 0 ? signals : null;
}

/** Per-workload max stamped sequence rows, or null when the answer is not that shape. */
export function axiomMaxSeqFromAxiomResponse(body: unknown): Record<string, number> | null {
  const rows = tabularRows(body);
  if (rows === null) return null;
  const byWorkload: Record<string, number> = {};
  for (const row of rows) {
    const workload = row.workload;
    const maxSeq = row.axiom_max_seq;
    if (typeof workload !== 'string' || workload.length === 0) continue;
    if (typeof maxSeq !== 'number' || !Number.isFinite(maxSeq) || maxSeq < 0) return null;
    byWorkload[workload] = maxSeq;
  }
  return byWorkload;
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
  fetcher: typeof fetch,
  deadlineMs?: number
): Promise<unknown> {
  const remainingMs = deadlineMs === undefined ? Number.POSITIVE_INFINITY : deadlineMs - Date.now();
  if (remainingMs <= 0) throw new Error('axiom query deadline exceeded');
  const response = await fetcher(`${endpoint}?format=tabular`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ apl, startTime: window.start, endTime: window.end }),
    signal: AbortSignal.timeout(Math.min(8_000, remainingMs)),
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
  /** Explicit dataset/script overrides (local/test deployments); derived when absent. */
  auditDataset?: string | null;
  relayScript?: string | null;
  /** Reader workloads whose Axiom sequence coverage the caller will verify per workload. */
  workloads?: readonly string[];
  /** Own-folder deletes only: the one workload that owns the folder, scoping the read count. */
  ownerWorkload?: string;
  fetcher?: typeof fetch;
  now?: number;
  /** The delete gate's shared end-to-end deadline; every query here obeys what remains of it. */
  deadlineMs?: number;
}): Promise<AxiomDeleteGateResult> {
  if (params.token === null) return { ok: false, reason: 'axiom_unavailable' };
  const fetcher = params.fetcher ?? fetch;
  const now = params.now ?? Date.now();
  const window = {
    start: new Date(now - DELETE_EVIDENCE_WINDOW_HOURS * 60 * 60 * 1000).toISOString(),
    end: new Date(now).toISOString(),
  };
  let reads: number | null;
  let watermark: number | null;
  let signals: number | null;
  let freshCleanSweeps: number | null;
  let axiomMaxSeqByWorkload: Record<string, number> | null;
  try {
    const [readsBody, watermarkBody, signalsBody, sweepBody, maxSeqBody] = await Promise.all([
      aplQuery(
        params.endpoint,
        params.token,
        deleteGateApl(
          params.folder,
          params.key,
          params.stsEnvironment,
          params.auditDataset,
          params.ownerWorkload
        ),
        window,
        fetcher,
        params.deadlineMs
      ),
      aplQuery(
        params.endpoint,
        params.token,
        watermarkApl(params.stsEnvironment, params.auditDataset),
        window,
        fetcher,
        params.deadlineMs
      ),
      aplQuery(
        params.endpoint,
        params.token,
        relaySignalsApl(params.stsEnvironment, params.relayScript),
        window,
        fetcher,
        params.deadlineMs
      ),
      aplQuery(
        params.endpoint,
        params.token,
        relaySweepApl(params.stsEnvironment, params.relayScript, now),
        window,
        fetcher,
        params.deadlineMs
      ),
      (params.workloads?.length ?? 0) > 0
        ? aplQuery(
            params.endpoint,
            params.token,
            axiomMaxSeqApl(params.stsEnvironment, params.auditDataset),
            // Full-retention window, separate from the 744 h read-count window above.
            { start: new Date(0).toISOString(), end: window.end },
            fetcher,
            params.deadlineMs
          )
        : Promise.resolve(null),
    ]);
    reads = readsFromAxiomResponse(readsBody);
    watermark = watermarkFromAxiomResponse(watermarkBody);
    signals = signalsFromAxiomResponse(signalsBody);
    freshCleanSweeps = freshCleanSweepsFromAxiomResponse(sweepBody);
    axiomMaxSeqByWorkload = maxSeqBody === null ? {} : axiomMaxSeqFromAxiomResponse(maxSeqBody);
  } catch {
    return { ok: false, reason: 'axiom_unavailable' };
  }
  if (
    reads === null ||
    watermark === null ||
    signals === null ||
    freshCleanSweeps === null ||
    axiomMaxSeqByWorkload === null
  ) {
    return { ok: false, reason: 'axiom_unavailable' };
  }
  if (now - watermark > FRESH_WATERMARK_MS) return { ok: false, reason: 'axiom_unavailable' };
  if (reads > 0) return { ok: false, reason: 'recent_reads_in_axiom', reads };
  // Any R2-only fallback in the window: the missing deliveries are in the archive, not
  // in Axiom, so zero reads here cannot prove the key is dead. Fail closed; an operator
  // verifies the archive before this delete can proceed.
  if (signals > 0) return { ok: false, reason: 'axiom_unavailable' };
  // And the relay's newest custody sweep must be fresh and clean: no sweep inside 2 h,
  // a failed check, or any retained STS-bundle custody (legacy parked rows included)
  // means the archive side is unverified, so the delete stays closed.
  if (freshCleanSweeps !== 1) return { ok: false, reason: 'axiom_unavailable' };
  return { ok: true, reads: 0, watermarkMs: watermark, axiomMaxSeqByWorkload };
}
