import { integerOption, parseCommandArgs, stringifyForDisplay } from './args.mjs';
import internalReadProxyCliContract from '../../packages/sts-contracts/src/internal-read-proxy-cli.json' with { type: 'json' };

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
    path: internalReadProxyCliContract.paths.sentryProjectsList,
    flags: ['cursor'],
    result: 'projects',
    columns: ['id', 'slug', 'name', 'platform', 'status', 'dateCreated'],
  },
  issues: {
    path: internalReadProxyCliContract.paths.sentryIssuesList,
    flags: ['project', 'query', 'sort', 'period', 'cursor', 'limit'],
    result: 'issues',
    columns: ISSUE_COLUMNS,
  },
  issue: {
    path: internalReadProxyCliContract.paths.sentryIssuesGet,
    flags: [],
    id: '<id|short-id>',
    result: 'issue',
    columns: ISSUE_COLUMNS,
  },
  events: {
    path: internalReadProxyCliContract.paths.sentryIssuesEvents,
    flags: ['cursor', 'limit'],
    id: '<issue-id>',
    result: 'events',
    columns: EVENT_COLUMNS,
  },
  event: {
    path: internalReadProxyCliContract.paths.sentryEventsGet,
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
  sort: { type: 'string' },
  period: { type: 'string' },
  cursor: { type: 'string' },
  limit: { type: 'string' },
  json: { type: 'boolean' },
  table: { type: 'boolean' },
  origin: { type: 'string' },
  service: { type: 'string' },
};

// Negative Sentry short IDs such as `-WEB-1` look like flags but are positional IDs.
const SENTRY_SHORT_ID = /^-[A-Z0-9_-]{0,99}-[A-Z0-9]{1,24}$/;

function parseSentryArgs(args, defaultOrigin) {
  const { values, positionals, origin } = parseCommandArgs(args, defaultOrigin, {
    options: SENTRY_OPTIONS,
    isPositionalToken: token => SENTRY_SHORT_ID.test(token),
  });
  const [input, ...ids] = positionals;
  if (!Object.hasOwn(ACTIONS, input)) {
    throw new Error(`Specify a Sentry subcommand:\n${SENTRY_USAGE.join('\n')}`);
  }
  const action = ACTIONS[input];
  if (values.json && values.table) {
    throw new Error('--json and --table cannot be used together.');
  }
  for (const flag of ['project', 'query', 'sort', 'period', 'cursor', 'limit']) {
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
  if (values.sort !== undefined) params.sort = values.sort;
  if (values.period !== undefined) params.statsPeriod = values.period;

  if (values.cursor !== undefined) params.cursor = values.cursor;
  if (values.limit !== undefined) {
    params.limit = integerOption(values.limit, 'limit', {
      min: internalReadProxyCliContract.bounds.sentry.minLimit,
      max: internalReadProxyCliContract.bounds.sentry.maxLimit,
    });
  }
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
    origin,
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
      const body = await client.post(action.path, opts.params);
      if (opts.format === 'json') {
        stdout.write(`${stringifyForDisplay(body, stdout)}\n`);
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
        new RegExp(internalReadProxyCliContract.cursors.sentry).test(body.nextCursor)
      ) {
        stdout.write(`Next page: --cursor ${body.nextCursor}\n`);
      }
    },
  },
};
