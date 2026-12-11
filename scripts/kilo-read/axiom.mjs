import { parseArgs } from 'node:util';

const HOUR_MS = 60 * 60 * 1000;
const SINCE_MS = { '1h': HOUR_MS, '24h': 24 * HOUR_MS, '7d': 168 * HOUR_MS };
const UTC_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z$/;
const USAGE =
  'kilo-read apl "<apl>" [--since 1h|24h|7d | --start ISO --end ISO] [--max-rows N] [--timeout-ms N] [--json|--csv|--table]';

function parseUtcTime(value) {
  if (!UTC_ISO.test(value)) return NaN;
  const date = new Date(value);
  const ms = date.getTime();
  return Number.isFinite(ms) && date.toISOString().slice(0, 10) === value.slice(0, 10) ? ms : NaN;
}

function timeRange({ since, start, end }) {
  if (start !== undefined || end !== undefined) {
    if (since !== undefined || !start || !end) {
      throw new Error('Use either --since or both --start and --end.');
    }
    const spanMs = parseUtcTime(end) - parseUtcTime(start);
    if (!(spanMs > 0) || spanMs > SINCE_MS['7d']) {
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

function integerOption(name, value, min, max) {
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}.`);
  }
  return parsed;
}

function formatOption(values) {
  const selected = ['json', 'csv', 'table'].filter(name => values[name]);
  if (selected.length > 1) {
    throw new Error('--json, --csv, and --table cannot be used together.');
  }
  return selected[0] ?? 'table';
}

export const AXIOM_COMMANDS = {
  apl: {
    service: 'axiom',
    usage: [USAGE],
    clientTimeoutMs({ timeoutMs }) {
      return (timeoutMs ?? 15_000) + 30_000;
    },
    parseArgs(args, defaultOrigin) {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
          since: { type: 'string' },
          start: { type: 'string' },
          end: { type: 'string' },
          'max-rows': { type: 'string' },
          'timeout-ms': { type: 'string' },
          json: { type: 'boolean' },
          csv: { type: 'boolean' },
          table: { type: 'boolean' },
          file: { type: 'string', short: 'f' },
          origin: { type: 'string' },
          service: { type: 'string' },
        },
      });
      const opts = {
        service: values.service,
        format: formatOption(values),
        origin: (values.origin ?? defaultOrigin).replace(/\/+$/, ''),
        params: [],
        maxRows:
          values['max-rows'] === undefined
            ? undefined
            : integerOption('max-rows', values['max-rows'], 1, 1000),
        timeoutMs:
          values['timeout-ms'] === undefined
            ? undefined
            : integerOption('timeout-ms', values['timeout-ms'], 1000, 30_000),
        file: values.file,
        positional: positionals,
        since: values.since,
        start: values.start,
        end: values.end,
      };
      // Validate the time window at parse time, before any token lookup or dispatch.
      timeRange(opts);
      return opts;
    },
    async run(opts, client, stdout, { readQueryText, writeTabularResult }) {
      const { maxRows, timeoutMs } = opts;
      const range = timeRange(opts);
      const apl = await readQueryText(opts, USAGE);
      const body = await client.post('/v1/axiom/apl', { apl, ...range, maxRows, timeoutMs });
      writeTabularResult(body, opts, stdout);
      if (
        body.truncated === true &&
        !(Number.isSafeInteger(body.rowCount) && Number.isSafeInteger(body.durationMs))
      ) {
        process.stderr.write('(Axiom returned truncated results)\n');
      }
      if (body.isPartial === true) process.stderr.write('(Axiom returned partial results)\n');
      if (body.isEstimate === true) process.stderr.write('(Axiom returned estimated results)\n');
    },
  },
};
