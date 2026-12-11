import { formatOption, integerOption, parseQueryArgs } from './args.mjs';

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

export const AXIOM_COMMANDS = {
  apl: {
    service: 'axiom',
    usage: [USAGE],
    clientTimeoutMs({ timeoutMs }) {
      return (timeoutMs ?? 15_000) + 30_000;
    },
    parseArgs(args, defaultOrigin) {
      const { values, positionals, origin } = parseQueryArgs(args, defaultOrigin, {
        options: {
          since: { type: 'string' },
          start: { type: 'string' },
          end: { type: 'string' },
        },
      });
      const opts = {
        service: values.service,
        format: formatOption(values),
        origin,
        params: [],
        maxRows:
          values['max-rows'] === undefined
            ? undefined
            : integerOption(values['max-rows'], 'max-rows', { min: 1, max: 1000 }),
        timeoutMs:
          values['timeout-ms'] === undefined
            ? undefined
            : integerOption(values['timeout-ms'], 'timeout-ms', { min: 1000, max: 30_000 }),
        file: values.file,
        positional: positionals,
        since: values.since,
        start: values.start,
        end: values.end,
      };
      // Validate the time window at parse time, before any token lookup or dispatch,
      // and carry it into `run` so it is computed exactly once.
      Object.assign(opts, timeRange(opts));
      return opts;
    },
    async run(opts, client, stdout, { readQueryText, writeTabularResult }) {
      const { maxRows, timeoutMs, startTime, endTime } = opts;
      const apl = await readQueryText(opts, USAGE);
      const body = await client.post('/v1/axiom/apl', {
        apl,
        startTime,
        endTime,
        maxRows,
        timeoutMs,
      });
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
