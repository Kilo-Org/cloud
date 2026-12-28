/**
 * Read-only Axiom APL client for the signal telemetry adapter. It posts one
 * server-owned query to the same tabular endpoint the internal read proxy
 * uses, validates the response envelope and every row with Zod, and returns a
 * tagged result: any upstream, shape, partial or row-cap problem is
 * `unavailable`, which the tick treats as "no data" for that detector.
 */
import { z } from 'zod';

import { fetchWithTimeout, readBoundedBody } from '@kilocode/worker-utils';

export const AXIOM_QUERY_URL = 'https://us-east-1.aws.edge.axiom.co/v1/query/_apl?format=tabular';
export const AXIOM_QUERY_TIMEOUT_MS = 15_000;
/** Far above a full 20k-row aggregate, far below the Worker's memory. */
export const MAX_AXIOM_RESPONSE_BYTES = 8 * 1024 * 1024;
const decoder = new TextDecoder();

const TabularResponseSchema = z.object({
  status: z.object({ isPartial: z.boolean() }),
  tables: z.array(
    z.object({
      name: z.string().optional(),
      fields: z.array(z.object({ name: z.string() })),
      columns: z.array(z.array(z.unknown())).nullish(),
    })
  ),
});

export type AxiomQueryFailure =
  | 'fetch_failed'
  | 'http_error'
  | 'invalid_response'
  | 'partial'
  | 'row_limit_exceeded'
  | 'response_too_large';

export type AxiomQueryResult<Row> =
  | { status: 'ok'; rows: Row[] }
  | { status: 'unavailable'; reason: AxiomQueryFailure; httpStatus?: number };

export type AxiomQuery<Row> = {
  apl: string;
  startMs: number;
  endMs: number;
  rowSchema: z.ZodType<Row>;
  /** More rows than this means the APL cap cut the result short: the read is incomplete. */
  maxRows: number;
};

export type AxiomClient = <Row>(query: AxiomQuery<Row>) => Promise<AxiomQueryResult<Row>>;

/** Rebuild row objects from the column-major tabular table. */
function tableRows(table: {
  fields: Array<{ name: string }>;
  columns?: unknown[][] | null;
}): Array<Record<string, unknown>> | null {
  const columns = table.columns ?? [];
  if (columns.length === 0) return [];
  if (columns.length !== table.fields.length) return null;
  const rowCount = columns[0]?.length ?? 0;
  if (columns.some(column => column.length !== rowCount)) return null;
  const rows: Array<Record<string, unknown>> = [];
  for (let index = 0; index < rowCount; index += 1) {
    const row: Record<string, unknown> = {};
    table.fields.forEach((field, column) => {
      row[field.name] = columns[column]?.[index];
    });
    rows.push(row);
  }
  return rows;
}

export function createAxiomClient(fetchImpl: typeof fetch, token: string): AxiomClient {
  return async <Row>(query: AxiomQuery<Row>): Promise<AxiomQueryResult<Row>> => {
    let bytes: Uint8Array;
    try {
      const response = await fetchWithTimeout(
        fetchImpl,
        AXIOM_QUERY_URL,
        {
          method: 'POST',
          redirect: 'manual',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'user-agent': 'kilo-o11y-signals/1.0',
          },
          body: JSON.stringify({
            apl: query.apl,
            startTime: new Date(query.startMs).toISOString(),
            endTime: new Date(query.endMs).toISOString(),
          }),
        },
        AXIOM_QUERY_TIMEOUT_MS
      );
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { status: 'unavailable', reason: 'http_error', httpStatus: response.status };
      }
      if (response.body === null) return { status: 'unavailable', reason: 'invalid_response' };
      const read = await readBoundedBody(response.body, MAX_AXIOM_RESPONSE_BYTES);
      if (!read.ok) {
        return {
          status: 'unavailable',
          reason: read.reason === 'too_large' ? 'response_too_large' : 'fetch_failed',
        };
      }
      bytes = read.bytes;
    } catch {
      return { status: 'unavailable', reason: 'fetch_failed' };
    }
    let body: unknown;
    try {
      body = JSON.parse(decoder.decode(bytes));
    } catch {
      return { status: 'unavailable', reason: 'invalid_response' };
    }
    const parsed = TabularResponseSchema.safeParse(body);
    if (!parsed.success) return { status: 'unavailable', reason: 'invalid_response' };
    if (parsed.data.status.isPartial) return { status: 'unavailable', reason: 'partial' };
    const dataTables = parsed.data.tables.filter(table => table.name !== '_totals');
    const table = dataTables[0];
    if (dataTables.length !== 1 || table === undefined) {
      return { status: 'unavailable', reason: 'invalid_response' };
    }
    const raw = tableRows(table);
    if (raw === null) return { status: 'unavailable', reason: 'invalid_response' };
    if (raw.length > query.maxRows) return { status: 'unavailable', reason: 'row_limit_exceeded' };
    const rows: Row[] = [];
    for (const candidate of raw) {
      const row = query.rowSchema.safeParse(candidate);
      if (!row.success) return { status: 'unavailable', reason: 'invalid_response' };
      rows.push(row.data);
    }
    return { status: 'ok', rows };
  };
}
