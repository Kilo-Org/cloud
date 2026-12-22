import { formatOption, integerOption, parseQueryArgs } from './args.mjs';
import internalReadProxyCliContract from '../../packages/sts-contracts/src/internal-read-proxy-cli.json' with { type: 'json' };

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
            : integerOption(values['max-rows'], 'max-rows', {
                min: internalReadProxyCliContract.bounds.analyticsEngine.minMaxRows,
                max: internalReadProxyCliContract.bounds.maxResultRows,
              }),
        timeoutMs:
          values['timeout-ms'] === undefined
            ? undefined
            : integerOption(values['timeout-ms'], 'timeout-ms', {
                min: internalReadProxyCliContract.bounds.analyticsEngine.minTimeoutMs,
                max: internalReadProxyCliContract.bounds.analyticsEngine.maxTimeoutMs,
              }),
        file: values.file,
        positional: positionals,
      };
    },
    async run(opts, client, stdout, { readQueryText, writeTabularResult }) {
      const sql = await readQueryText(opts, USAGE);
      const body = await client.post(internalReadProxyCliContract.paths.analyticsEngineSql, {
        sql,
        maxRows: opts.maxRows,
        timeoutMs: opts.timeoutMs,
      });
      writeTabularResult(body, opts, stdout);
    },
  },
};
