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

const ColumnsSchema = z.custom<unknown[][]>(
  value => Array.isArray(value) && value.every(column => Array.isArray(column)),
  { message: 'columns must be an array of arrays' }
);

const TabularResponseSchema = z.object({
  status: z.object({ isPartial: z.boolean() }),
  tables: z.array(
    z.object({
      name: z.string().optional(),
      fields: z.array(z.object({ name: z.string() })),
      columns: ColumnsSchema.nullish(),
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

/** Validate the column-major table shape without copying its cells. */
function tableShape(table: {
  fields: Array<{ name: string }>;
  columns?: unknown[][] | null;
}): { columns: unknown[][]; rowCount: number } | null {
  const columns = table.columns ?? [];
  if (columns.length === 0) return { columns, rowCount: 0 };
  if (columns.length !== table.fields.length) return null;
  const rowCount = columns[0]?.length ?? 0;
  for (const column of columns) {
    if (column.length !== rowCount) return null;
  }
  return { columns, rowCount };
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
    const shape = tableShape(table);
    if (shape === null) return { status: 'unavailable', reason: 'invalid_response' };
    if (shape.rowCount > query.maxRows) {
      return { status: 'unavailable', reason: 'row_limit_exceeded' };
    }
    const { columns, rowCount } = shape;
    const rows: Row[] = [];
    for (let index = 0; index < rowCount; index += 1) {
      const row: Record<string, unknown> = {};
      for (let column = 0; column < table.fields.length; column += 1) {
        const field = table.fields[column];
        if (field === undefined) continue;
        row[field.name] = columns[column]?.[index];
      }
      const parsedRow = query.rowSchema.safeParse(row);
      if (!parsedRow.success) return { status: 'unavailable', reason: 'invalid_response' };
      rows.push(parsedRow.data);
    }
    return { status: 'ok', rows };
  };
}
