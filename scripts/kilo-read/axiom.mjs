import { formatCsv, formatTable, readQueryText } from '../kilo-read.mjs';

const HOUR_MS = 60 * 60 * 1000;
const SINCE_MS = { '1h': HOUR_MS, '24h': 24 * HOUR_MS, '7d': 168 * HOUR_MS };
const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/;
const USAGE =
  'kilo-read apl "<apl>" [--since 1h|24h|7d | --start ISO --end ISO] [--max-rows N] [--timeout-ms N] [--json|--csv|--table]';

function timeRange({ since, start, end }) {
  if (start !== undefined || end !== undefined) {
    if (since !== undefined || !start || !end) {
      throw new Error('Use either --since or both --start and --end.');
    }
    const spanMs = Date.parse(end) - Date.parse(start);
    if (!UTC_ISO.test(start) || !UTC_ISO.test(end) || !(spanMs > 0) || spanMs > SINCE_MS['7d']) {
      throw new Error(
        '--start and --end must be increasing UTC ISO timestamps at most 7 days apart.'
      );
    }
    return { startTime: start, endTime: end };
  }
  const interval = since ?? '1h';
  if (!Object.hasOwn(SINCE_MS, interval)) throw new Error('--since must be 1h, 24h, or 7d.');
  const now = Date.now();
  return {
    startTime: new Date(now - SINCE_MS[interval]).toISOString(),
    endTime: new Date(now).toISOString(),
  };
}

export const AXIOM_COMMANDS = {
  apl: {
    service: 'axiom',
    usage: [USAGE],
    clientTimeoutMs({ timeoutMs = 15_000 }) {
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 30_000) {
        throw new Error('--timeout-ms must be an integer from 1000 through 30000.');
      }
      return timeoutMs + 30_000;
    },
    async run(opts, client, stdout) {
      const { maxRows, timeoutMs } = opts;
      if (maxRows !== undefined && (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > 1_000)) {
        throw new Error('--max-rows must be an integer from 1 through 1000.');
      }
      const range = timeRange(opts);
      const apl = await readQueryText(opts, USAGE);
      const body = await client.post('/v1/axiom/apl', { apl, ...range, maxRows, timeoutMs });
      if (opts.format === 'json') {
        stdout.write(`${JSON.stringify(body, null, 2)}\n`);
      } else if (opts.format === 'csv') {
        stdout.write(`${formatCsv(body.columns, body.rows)}\n`);
      } else {
        stdout.write(`${formatTable(body.columns, body.rows)}\n`);
      }
      if (body.truncated) {
        process.stderr.write(`(truncated at ${body.rowCount} rows; ${body.durationMs}ms)\n`);
      }
      if (body.isPartial) process.stderr.write('(Axiom returned partial results)\n');
      if (body.isEstimate) process.stderr.write('(Axiom returned estimated results)\n');
    },
  },
};
