const USAGE = 'kilo-read ae "SELECT ..." [--max-rows N] [--timeout-ms N] [--json|--csv|--table]';

function validateIntegerOption(value, option, min, max) {
  if (value !== undefined && (!Number.isInteger(value) || value < min || value > max)) {
    throw new Error(`${option} must be an integer from ${min} to ${max}.`);
  }
}

export const ANALYTICS_ENGINE_COMMANDS = {
  ae: {
    service: 'analytics-engine',
    usage: [USAGE],
    clientTimeoutMs({ maxRows, timeoutMs }) {
      validateIntegerOption(maxRows, '--max-rows', 1, 1_000);
      validateIntegerOption(timeoutMs, '--timeout-ms', 1_000, 30_000);
      return (timeoutMs ?? 15_000) + 30_000;
    },
    async run(opts, client, stdout, { formatCsv, formatTable, readQueryText }) {
      if (opts.params.length > 0) throw new Error('kilo-read ae does not accept --param.');
      const sql = await readQueryText(opts, USAGE);
      const body = await client.post('/v1/analytics-engine/sql', {
        sql,
        maxRows: opts.maxRows,
        timeoutMs: opts.timeoutMs,
      });
      const output =
        opts.format === 'json'
          ? JSON.stringify(body, null, 2)
          : opts.format === 'csv'
            ? formatCsv(body.columns, body.rows, { sanitize: Boolean(stdout.isTTY) })
            : formatTable(body.columns, body.rows);
      stdout.write(`${output}\n`);
      if (
        body.truncated === true &&
        Number.isSafeInteger(body.rowCount) &&
        Number.isSafeInteger(body.durationMs)
      ) {
        process.stderr.write(`(truncated at ${body.rowCount} rows; ${body.durationMs}ms)\n`);
      }
    },
  },
};
