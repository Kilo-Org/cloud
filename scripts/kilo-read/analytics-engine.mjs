import { parseArgs } from 'node:util';

const USAGE = 'kilo-read ae "SELECT ..." [--max-rows N] [--timeout-ms N] [--json|--csv|--table]';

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

export const ANALYTICS_ENGINE_COMMANDS = {
  ae: {
    service: 'analytics-engine',
    usage: [USAGE],
    clientTimeoutMs({ timeoutMs }) {
      return (timeoutMs ?? 15_000) + 30_000;
    },
    parseArgs(args, defaultOrigin) {
      const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: {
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
      return {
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
      };
    },
    async run(opts, client, stdout, { readQueryText, writeTabularResult }) {
      const sql = await readQueryText(opts, USAGE);
      const body = await client.post('/v1/analytics-engine/sql', {
        sql,
        maxRows: opts.maxRows,
        timeoutMs: opts.timeoutMs,
      });
      writeTabularResult(body, opts, stdout);
    },
  },
};
