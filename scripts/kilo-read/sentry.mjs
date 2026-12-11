import { parseArgs } from 'node:util';

const ISSUE_COLUMNS = ['id', 'shortId', 'title', 'level', 'status', 'count', 'lastSeen'];
const EVENT_COLUMNS = [
  'eventID',
  'dateCreated',
  'title',
  'message',
  'platform',
  'release',
  'environment',
];
const ACTIONS = {
  projects: {
    path: 'projects/list',
    flags: ['cursor'],
    result: 'projects',
    columns: ['id', 'slug', 'name', 'platform', 'status', 'dateCreated'],
  },
  issues: {
    path: 'issues/list',
    flags: ['project', 'query', 'period', 'cursor', 'limit'],
    result: 'issues',
    columns: ISSUE_COLUMNS,
  },
  issue: {
    path: 'issues/get',
    flags: [],
    id: '<id|short-id>',
    result: 'issue',
    columns: ISSUE_COLUMNS,
  },
  events: {
    path: 'issues/events',
    flags: ['cursor', 'limit'],
    id: '<issue-id>',
    result: 'events',
    columns: EVENT_COLUMNS,
  },
  event: {
    path: 'events/get',
    flags: ['project'],
    id: '<event-id>',
    result: 'event',
    columns: EVENT_COLUMNS,
  },
};

const SENTRY_USAGE = Object.entries(ACTIONS).map(([name, action]) => {
  const id = action.id ? ` ${action.id}` : '';
  const flags = action.flags.map(flag => {
    const arg = `--${flag} <${flag}>`;
    return name === 'event' ? ` ${arg}` : ` [${arg}]`;
  });
  return `kilo-read sentry ${name}${id}${flags.join('')} [--json|--table]`;
});

const SENTRY_OPTIONS = {
  project: { type: 'string' },
  query: { type: 'string' },
  period: { type: 'string' },
  cursor: { type: 'string' },
  limit: { type: 'string' },
  json: { type: 'boolean' },
  table: { type: 'boolean' },
  origin: { type: 'string' },
  service: { type: 'string' },
};

function integerOption(name, value, min, max) {
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`--${name} must be an integer from ${min} to ${max}.`);
  }
  return parsed;
}

function parseSentryArgs(args, defaultOrigin) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: SENTRY_OPTIONS,
  });
  const [input, ...ids] = positionals;
  if (!Object.hasOwn(ACTIONS, input)) {
    throw new Error(`Specify a Sentry subcommand:\n${SENTRY_USAGE.join('\n')}`);
  }
  const action = ACTIONS[input];
  if (values.json && values.table) {
    throw new Error('--json and --table cannot be used together.');
  }
  for (const flag of ['project', 'query', 'period', 'cursor', 'limit']) {
    if (values[flag] !== undefined && !action.flags.includes(flag)) {
      throw new Error(`Unknown option for sentry ${input}: --${flag}`);
    }
  }
  if (ids.length !== (action.id ? 1 : 0)) {
    throw new Error(
      action.id
        ? `sentry ${input} requires exactly one ${action.id}`
        : `sentry ${input} takes no positional arguments`
    );
  }
  const params = {};
  if (values.project !== undefined) params.project = values.project;
  if (values.query !== undefined) params.query = values.query;
  if (values.period !== undefined) params.statsPeriod = values.period;
  if (values.cursor !== undefined) params.cursor = values.cursor;
  if (values.limit !== undefined) params.limit = integerOption('limit', values.limit, 1, 100);
  const [id] = ids;
  if (input === 'issue') params[/^\d+$/.test(id) ? 'issueId' : 'shortId'] = id;
  if (input === 'events') params.issueId = id;
  if (input === 'event') {
    if (!params.project) throw new Error('sentry event requires --project');
    params.eventId = id;
  }
  return {
    service: values.service,
    format: values.json ? 'json' : 'table',
    origin: (values.origin ?? defaultOrigin).replace(/\/+$/, ''),
    input,
    params,
  };
}

export const SENTRY_COMMANDS = {
  sentry: {
    service: 'sentry',
    usage: SENTRY_USAGE,
    clientTimeoutMs: () => 45_000,
    parseArgs: parseSentryArgs,
    async run(opts, client, stdout, { formatTable }) {
      const action = ACTIONS[opts.input];
      const body = await client.post(`/v1/sentry/${action.path}`, opts.params);
      if (opts.format === 'json') {
        stdout.write(`${JSON.stringify(body, null, 2)}\n`);
        return;
      }
      const records = body[action.result];
      const rows = Array.isArray(records) ? records : [records];
      const columns = action.columns.map(name => ({ name }));
      stdout.write(
        `${formatTable(
          columns,
          rows.map(row => action.columns.map(name => row[name]))
        )}\n`
      );
      if (
        typeof body.nextCursor === 'string' &&
        /^\d{1,20}:\d{1,20}:[01]$/.test(body.nextCursor)
      ) {
        stdout.write(`Next page: --cursor ${body.nextCursor}\n`);
      }
    },
  },
};
