import { formatOption, integerOption, parseQueryArgs } from './args.mjs';

const USAGE = 'kilo-read ae "SELECT ..." [--max-rows N] [--timeout-ms N] [--json|--csv|--table]';

export const ANALYTICS_ENGINE_COMMANDS = {
  ae: {
    service: 'analytics-engine',
    usage: [USAGE],
    clientTimeoutMs({ timeoutMs }) {
      return (timeoutMs ?? 15_000) + 30_000;
    },
    parseArgs(args, defaultOrigin) {
      const { values, positionals, origin } = parseQueryArgs(args, defaultOrigin);
      return {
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
