import {
  AUDIT_RELAY_ALL_SIGNAL_EVENTS,
  AUDIT_RELAY_HOLE_SWEEP_EVENT,
  AUDIT_RELAY_HOLE_SWEEP_ZERO_FIELDS,
  AUDIT_RELAY_SIGNAL_EVENTS,
  AUDIT_RELAY_TERMINAL_SIGNAL_EVENTS,
  SHARED_SECRET_FOLDER_PATH,
  type StsEnvironment,
} from '@kilocode/sts-contracts';
import { fetchWithTimeout, readBoundedBody } from '@kilocode/worker-utils';
import { z } from 'zod';
import { BUNDLE_DELIVERED_EVENT_TYPE, bundleAuditStreamPrefix, stsSource } from '../audit/events';
import { REVALIDATION_AUDIT_INTERVAL_MS } from '../constants';
import { errorName } from '../dos/common';
import { currentTraceContext, traceLogFields, withTraceRequestInit } from '../trace';
import { formatSharedRefSource, NON_OWN_SECRET_SOURCES } from '../types';

/**
 * The delete gate's Axiom half (Step 14, S5): server-side APL over the `kilo-audit` dataset
 * proving zero `ai.kilo.sts.bundle.delivered` reads naming this key in the past 30 days,
 * through the supported Axiom edge query endpoint (`AXIOM_EDGE_URL`, tabular format — the
 * legacy `/v1/datasets/_apl` path retires 2026-12-31 and rejects query-budgeted tokens).
 * The scanned window is 720 h of silence proof plus BundleDO's revalidation sample
 * interval (rounded up to whole hours), so a full delivery just outside 720 h cannot
 * suppress the one sample that would have landed inside it. A delivery names a key in
 * `data.attributes.secrets`
 * (`NAME:version` rows) or, for an aliased `/shared` row, in the index-aligned
 * `data.attributes.sources` (`ref:/shared/NAME`); for an own-folder target the two arrays
 * are matched pairwise, so a shared- or group-sourced entry never counts as a read of the
 * folder's own copy, while a missing or `unknown` provenance still counts (fail closed).
 * Fail closed throughout: no token, an unreachable Axiom, a partial result, an unparsable
 * answer, or the STS delivery stream's own watermark (its latest `bundle.delivered` event)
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

const ZERO_READ_PROOF_WINDOW_HOURS = 720;
const REVALIDATION_AUDIT_INTERVAL_HOURS = Math.ceil(
  REVALIDATION_AUDIT_INTERVAL_MS / (60 * 60 * 1000)
);
export const DELETE_EVIDENCE_WINDOW_HOURS =
  ZERO_READ_PROOF_WINDOW_HOURS + REVALIDATION_AUDIT_INTERVAL_HOURS;
const FRESH_WATERMARK_MS = 15 * 60 * 1000;

/** Each STS deployment's own audit dataset, unless an explicit override names another. */
export function auditDataset(stsEnvironment: StsEnvironment, override?: string | null): string {
  if (override !== undefined && override !== null && override !== '') return override;
  return stsEnvironment === 'production' ? 'kilo-audit' : `kilo-audit-${stsEnvironment}`;
}

/** Each environment's audit-relay Worker script name, unless explicitly overridden. */
export function relayScriptName(stsEnvironment: StsEnvironment, override?: string | null): string {
  if (override !== undefined && override !== null && override !== '') return override;
  return stsEnvironment === 'production' ? 'audit-relay' : `audit-relay-${stsEnvironment}`;
}

export function deleteGateApl(
  folder: string,
  key: string,
  stsEnvironment: StsEnvironment,
  datasetOverride?: string | null,
  ownerWorkload?: string
): string {
  const head = [
    `['${auditDataset(stsEnvironment, datasetOverride)}']`,
    `| where _time > ago(${DELETE_EVIDENCE_WINDOW_HOURS}h)`,
    `| where source == '${stsSource(stsEnvironment)}'`,
    `| where type == '${BUNDLE_DELIVERED_EVENT_TYPE}'`,
  ];
  if (
    folder !== SHARED_SECRET_FOLDER_PATH &&
    ownerWorkload !== undefined &&
    ownerWorkload.length > 0
  ) {
    // An own-folder secret can only ever be delivered to its one owning workload. Entries
    // are matched index-aligned (`with_itemindex`, the form Axiom APL supports): only a
    // direct shared fallback (`src == 'shared'`, the resolver serving `/shared/<key>` for
    // a name the own folder never held) or group delivery (`src == 'group'`) is excluded. A
    // `ref:/shared/...` source on a same-named entry is this folder's local alias row being
    // read, so it counts, as do missing and 'unknown' provenances (fail closed).
    const nonOwnFilter = NON_OWN_SECRET_SOURCES.map(source => `src != '${source}'`).join(' and ');
    return [
      ...head,
      `| where tostring(column_ifexists('data.attributes.workload', '')) == '${ownerWorkload}'`,
      `| extend secrets_arr = column_ifexists('data.attributes.secrets', dynamic([])), sources_arr = column_ifexists('data.attributes.sources', dynamic([]))`,
      `| mv-expand with_itemindex=idx secrets_arr`,
      `| extend src = tostring(sources_arr[toint(idx)])`,
      `| where tostring(secrets_arr) startswith '${key}:' and ${nonOwnFilter}`,
      `| summarize reads = dcount(id)`,
    ].join(' ');
  }
  // `/shared` has no single owner and keeps scanning every workload and both arrays.
  return [
    ...head,
    `| extend named = array_concat(column_ifexists('data.attributes.secrets', dynamic([])), column_ifexists('data.attributes.sources', dynamic([])))`,
    `| mv-expand named`,
    `| where tostring(named) startswith '${key}:' or tostring(named) == '${formatSharedRefSource(key)}'`,
    `| summarize reads = dcount(id)`,
  ].join(' ');
}

/**
 * Relay Worker logs that make zero Axiom reads inconclusive: terminal delivery and hole
 * signals across the 744 h audit window, plus custody registration failures in the last
 * 3 h (2 h sweep freshness + 1 h hourly sweep interval, so any invalidated sweep expires
 * before the failure signal clears).
 */
export function relaySignalsApl(
  stsEnvironment: StsEnvironment,
  scriptOverride?: string | null
): string {
  const bundleStreamPrefix = bundleAuditStreamPrefix(stsEnvironment);
  return [
    `['cloudflare-logpush']`,
    `| where _time > ago(${DELETE_EVIDENCE_WINDOW_HOURS}h)`,
    `| where ScriptName == '${relayScriptName(stsEnvironment, scriptOverride)}'`,
    `| project _time, Logs`,
    `| mv-expand Logs`,
    `| extend raw_message = tostring(Logs.Message[0]), log_time = _time`,
    `| where contains_cs(raw_message, '${bundleStreamPrefix}')`,
    `| where ${AUDIT_RELAY_ALL_SIGNAL_EVENTS.map(event => `contains_cs(raw_message, '${event}')`).join(' or ')}`,
    `| extend event = parse_json(raw_message)`,
    `| where tostring(event.stream) startswith '${bundleStreamPrefix}'`,
    `| summarize signals = countif(tostring(event.event) in (${AUDIT_RELAY_TERMINAL_SIGNAL_EVENTS.map(event => `'${event}'`).join(', ')}) or (tostring(event.event) == '${AUDIT_RELAY_SIGNAL_EVENTS.custodyRegisterFailed}' and log_time > ago(3h)))`,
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
  stsEnvironment: StsEnvironment,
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
    `| extend raw_message = tostring(Logs.Message[0]), sweep_ms = tolong(Logs.TimestampMs)`,
    `| where contains_cs(raw_message, '${AUDIT_RELAY_HOLE_SWEEP_EVENT}')`,
    `| extend event = parse_json(raw_message)`,
    `| where tostring(event.event) == '${AUDIT_RELAY_HOLE_SWEEP_EVENT}'`,
    `| where isnotnull(sweep_ms)`,
    `| top 1 by sweep_ms desc`,
    `| extend clean = sweep_ms >= ${minSweepMs} and ${AUDIT_RELAY_HOLE_SWEEP_ZERO_FIELDS.map(field => `toint(event.${field}) == 0`).join(' and ')}`,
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
export function axiomMaxSeqApl(
  stsEnvironment: StsEnvironment,
  datasetOverride?: string | null
): string {
  return [
    `['${auditDataset(stsEnvironment, datasetOverride)}']`,
    `| where source == '${stsSource(stsEnvironment)}'`,
    `| where type == '${BUNDLE_DELIVERED_EVENT_TYPE}'`,
    `| summarize axiom_max_seq = max(toint(column_ifexists('seq', 0))), latest = max(_time) by workload = tostring(column_ifexists('data.attributes.workload', ''))`,
  ].join(' ');
}

export function watermarkApl(
  stsEnvironment: StsEnvironment,
  datasetOverride?: string | null
): string {
  return [
    `['${auditDataset(stsEnvironment, datasetOverride)}']`,
    `| where source == '${stsSource(stsEnvironment)}'`,
    `| where type == '${BUNDLE_DELIVERED_EVENT_TYPE}'`,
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

/** The `field` of a single-row answer, or undefined when the answer is not exactly one row. */
function scalarRow(body: unknown, field: string): unknown {
  const rows = tabularRows(body);
  return rows !== null && rows.length === 1 ? rows[0][field] : undefined;
}

/** The one explicit count aggregate `field`, or null when the answer does not carry exactly it. */
function countAggregate(body: unknown, field: string): number | null {
  const value = scalarRow(body, field);
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** The one explicit `reads` aggregate, or null when the answer does not carry exactly it. */
export function readsFromAxiomResponse(body: unknown): number | null {
  return countAggregate(body, 'reads');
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
function parseTimestampMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function watermarkFromAxiomResponse(body: unknown): number | null {
  return parseTimestampMs(scalarRow(body, 'latest'));
}

/**
 * Combined per-workload max sequence plus the latest ingested audit event time, derived
 * from the single full-retention aggregation. Fails closed on an empty, partial, or
 * malformed answer, or any row whose `latest` cannot be parsed.
 */
function axiomMaxSeqAndWatermarkFromAxiomResponse(
  body: unknown
): { byWorkload: Record<string, number>; watermarkMs: number } | null {
  const rows = tabularRows(body);
  if (rows === null || rows.length === 0) return null;
  const byWorkload: Record<string, number> = {};
  let watermarkMs = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const latestMs = parseTimestampMs(row.latest);
    if (latestMs === null) return null;
    if (latestMs > watermarkMs) watermarkMs = latestMs;
    const workload = row.workload;
    const maxSeq = row.axiom_max_seq;
    if (typeof workload !== 'string' || workload.length === 0) continue;
    if (typeof maxSeq !== 'number' || !Number.isFinite(maxSeq) || maxSeq < 0) return null;
    byWorkload[workload] = maxSeq;
  }
  return { byWorkload, watermarkMs };
}

type AxiomStage =
  | 'token'
  | 'reads'
  | 'watermark'
  | 'signals'
  | 'relay_sweep'
  | 'axiom_max_seq'
  | 'relay_signals'
  | 'query';

type AxiomQueryOutcome =
  | 'deadline_exceeded'
  | 'http_error'
  | 'empty_body'
  | 'body_too_large'
  | 'body_aborted'
  | 'body_read_failed'
  | 'invalid_json'
  | 'fetch_failed';

class AxiomQueryError extends Error {
  constructor(
    readonly stage: AxiomStage,
    readonly outcome: AxiomQueryOutcome,
    readonly status?: number,
    readonly errorClass?: string
  ) {
    super(`axiom query ${outcome}`);
    this.name = 'AxiomQueryError';
  }
}

function logAxiomUnavailable(params: {
  stage: AxiomStage;
  outcome: string;
  status?: number;
  reason?: string;
  stsEnvironment: StsEnvironment;
}): void {
  console.warn('sts: secret-crud delete gate dependency failed', {
    dependency: 'axiom',
    stage: params.stage,
    outcome: params.outcome,
    ...(params.status === undefined ? {} : { status: params.status }),
    ...(params.reason === undefined ? {} : { reason: params.reason }),
    stsEnvironment: params.stsEnvironment,
    ...traceLogFields(currentTraceContext()),
  });
}

async function aplQuery(
  endpoint: string,
  token: string,
  apl: string,
  window: { start: string; end: string },
  fetcher: typeof fetch,
  stage: AxiomStage,
  deadlineMs?: number
): Promise<unknown> {
  const remainingMs = deadlineMs === undefined ? Number.POSITIVE_INFINITY : deadlineMs - Date.now();
  if (remainingMs <= 0) throw new AxiomQueryError(stage, 'deadline_exceeded');
  let response: Response;
  try {
    response = await fetchWithTimeout(
      fetcher,
      `${endpoint}?format=tabular`,
      withTraceRequestInit(
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ apl, startTime: window.start, endTime: window.end }),
        },
        currentTraceContext()
      ),
      Math.min(8_000, remainingMs)
    );
  } catch (error) {
    const outcome = errorName(error) === 'TimeoutError' ? 'deadline_exceeded' : 'fetch_failed';
    throw new AxiomQueryError(stage, outcome, undefined, errorName(error));
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new AxiomQueryError(stage, 'http_error', response.status);
  }
  if (response.body === null) throw new AxiomQueryError(stage, 'empty_body', response.status);
  const bodyDeadlineMs = deadlineMs === undefined ? undefined : deadlineMs - Date.now();
  const read = await readBoundedBody(
    response.body,
    1024 * 1024,
    bodyDeadlineMs === undefined ? undefined : { deadlineMs: bodyDeadlineMs }
  );
  if (!read.ok) {
    const outcome: AxiomQueryOutcome =
      read.reason === 'too_large'
        ? 'body_too_large'
        : read.reason === 'timeout'
          ? 'deadline_exceeded'
          : read.reason === 'aborted'
            ? 'body_aborted'
            : 'body_read_failed';
    throw new AxiomQueryError(stage, outcome, response.status);
  }
  try {
    return JSON.parse(new TextDecoder().decode(read.bytes)) as unknown;
  } catch (error) {
    throw new AxiomQueryError(stage, 'invalid_json', response.status, errorName(error));
  }
}

export async function checkAxiomZeroReads(params: {
  endpoint: string;
  token: string | null;
  folder: string;
  key: string;
  stsEnvironment: StsEnvironment;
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
  if (params.token === null) {
    logAxiomUnavailable({
      stage: 'token',
      outcome: 'missing_token',
      stsEnvironment: params.stsEnvironment,
    });
    return { ok: false, reason: 'axiom_unavailable' };
  }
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
  const hasWorkloads = (params.workloads?.length ?? 0) > 0;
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
        'reads',
        params.deadlineMs
      ),
      hasWorkloads
        ? Promise.resolve(null)
        : aplQuery(
            params.endpoint,
            params.token,
            watermarkApl(params.stsEnvironment, params.auditDataset),
            window,
            fetcher,
            'watermark',
            params.deadlineMs
          ),
      aplQuery(
        params.endpoint,
        params.token,
        relaySignalsApl(params.stsEnvironment, params.relayScript),
        window,
        fetcher,
        'signals',
        params.deadlineMs
      ),
      aplQuery(
        params.endpoint,
        params.token,
        relaySweepApl(params.stsEnvironment, params.relayScript, now),
        window,
        fetcher,
        'relay_sweep',
        params.deadlineMs
      ),
      hasWorkloads
        ? aplQuery(
            params.endpoint,
            params.token,
            axiomMaxSeqApl(params.stsEnvironment, params.auditDataset),
            // Full-retention window, separate from the 744 h read-count window above.
            { start: new Date(0).toISOString(), end: window.end },
            fetcher,
            'axiom_max_seq',
            params.deadlineMs
          )
        : Promise.resolve(null),
    ]);
    reads = readsFromAxiomResponse(readsBody);
    signals = countAggregate(signalsBody, 'signals');
    freshCleanSweeps = countAggregate(sweepBody, 'fresh_clean_sweeps');
    if (hasWorkloads) {
      const combined =
        maxSeqBody === null ? null : axiomMaxSeqAndWatermarkFromAxiomResponse(maxSeqBody);
      watermark = combined === null ? null : combined.watermarkMs;
      axiomMaxSeqByWorkload = combined === null ? null : combined.byWorkload;
    } else {
      watermark = watermarkFromAxiomResponse(watermarkBody);
      axiomMaxSeqByWorkload = {};
    }
  } catch (error) {
    if (error instanceof AxiomQueryError) {
      logAxiomUnavailable({
        stage: error.stage,
        outcome: error.outcome,
        status: error.status,
        reason: error.errorClass ?? errorName(error),
        stsEnvironment: params.stsEnvironment,
      });
    } else {
      logAxiomUnavailable({
        stage: 'query',
        outcome: 'query_error',
        reason: errorName(error),
        stsEnvironment: params.stsEnvironment,
      });
    }
    return { ok: false, reason: 'axiom_unavailable' };
  }
  const invalidStage: AxiomStage | null =
    reads === null
      ? 'reads'
      : axiomMaxSeqByWorkload === null
        ? 'axiom_max_seq'
        : watermark === null
          ? 'watermark'
          : signals === null
            ? 'signals'
            : freshCleanSweeps === null
              ? 'relay_sweep'
              : null;
  if (
    invalidStage !== null ||
    reads === null ||
    watermark === null ||
    signals === null ||
    freshCleanSweeps === null ||
    axiomMaxSeqByWorkload === null
  ) {
    logAxiomUnavailable({
      stage: invalidStage ?? 'reads',
      outcome: 'invalid_response',
      stsEnvironment: params.stsEnvironment,
    });
    return { ok: false, reason: 'axiom_unavailable' };
  }
  if (now - watermark > FRESH_WATERMARK_MS) {
    logAxiomUnavailable({
      stage: 'watermark',
      outcome: 'stale_watermark',
      stsEnvironment: params.stsEnvironment,
    });
    return { ok: false, reason: 'axiom_unavailable' };
  }
  if (reads > 0) return { ok: false, reason: 'recent_reads_in_axiom', reads };
  // Any R2-only fallback in the window: the missing deliveries are in the archive, not
  // in Axiom, so zero reads here cannot prove the key is dead. Fail closed; an operator
  // verifies the archive before this delete can proceed.
  if (signals > 0) {
    logAxiomUnavailable({
      stage: 'relay_signals',
      outcome: 'signals_present',
      stsEnvironment: params.stsEnvironment,
    });
    return { ok: false, reason: 'axiom_unavailable' };
  }
  // And the relay's newest custody sweep must be fresh and clean: no sweep inside 2 h,
  // a failed check, or any retained STS-bundle custody (legacy parked rows included)
  // means the archive side is unverified, so the delete stays closed.
  if (freshCleanSweeps !== 1) {
    logAxiomUnavailable({
      stage: 'relay_sweep',
      outcome: 'unclean_sweep',
      stsEnvironment: params.stsEnvironment,
    });
    return { ok: false, reason: 'axiom_unavailable' };
  }
  return { ok: true, reads: 0, watermarkMs: watermark, axiomMaxSeqByWorkload };
}
