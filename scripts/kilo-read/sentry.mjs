const VALUE_FLAGS = new Map([
  ['--project', 'project'],
  ['--query', 'query'],
  ['--period', 'statsPeriod'],
  ['--cursor', 'cursor'],
  ['--limit', 'limit'],
]);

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
    flags: ['--cursor'],
    result: 'projects',
    columns: ['id', 'slug', 'name', 'platform', 'status', 'dateCreated'],
  },
  issues: {
    path: 'issues/list',
    flags: ['--project', '--query', '--period', '--cursor', '--limit'],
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
    flags: ['--cursor', '--limit'],
    id: '<issue-id>',
    result: 'events',
    columns: EVENT_COLUMNS,
  },
  event: {
    path: 'events/get',
    flags: ['--project'],
    id: '<event-id>',
    result: 'event',
    columns: EVENT_COLUMNS,
  },
};

const SENTRY_USAGE = Object.entries(ACTIONS).map(([name, action]) => {
  const id = action.id ? ` ${action.id}` : '';
  const flags = action.flags.map(flag => {
    const arg = `${flag} <${flag.slice(2)}>`;
    return name === 'event' ? ` ${arg}` : ` [${arg}]`;
  });
  return `kilo-read sentry ${name}${id}${flags.join('')} [--json|--table]`;
});

function parseAction(input, action, args) {
  const params = {};
  const ids = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      ids.push(...args.slice(i + 1));
      break;
    }
    if (
      !arg.startsWith('-') ||
      (input === 'issue' && /^-[A-Z0-9_-]{0,99}-[A-Z0-9]{1,24}$/.test(arg))
    ) {
      ids.push(arg);
      continue;
    }
    if (!action.flags.includes(arg)) throw new Error(`Unknown option for sentry ${input}: ${arg}`);
    const key = VALUE_FLAGS.get(arg);
    const value = args[++i];
    if (value === undefined) throw new Error(`${arg} requires a value`);
    if (Object.hasOwn(params, key)) throw new Error(`${arg} can only be used once`);
    if (key === 'limit') {
      const limit = Number(value);
      if (!/^\d+$/.test(value) || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new Error('--limit must be an integer from 1 to 100');
      }
      params.limit = limit;
    } else {
      params[key] = value;
    }
  }
  if (ids.length !== (action.id ? 1 : 0)) {
    throw new Error(
      action.id
        ? `sentry ${input} requires exactly one ${action.id}`
        : `sentry ${input} takes no positional arguments`
    );
  }
  const [id] = ids;
  if (input === 'issue') params[/^\d+$/.test(id) ? 'issueId' : 'shortId'] = id;
  if (input === 'events') params.issueId = id;
  if (input === 'event') {
    if (!params.project) throw new Error('sentry event requires --project');
    params.eventId = id;
  }
  return params;
}

export function sentryCommands(formatTable) {
  return {
    sentry: {
      service: 'sentry',
      usage: SENTRY_USAGE,
      clientTimeoutMs: () => 45_000,
      valueFlags: VALUE_FLAGS,
      async run(opts, client, stdout) {
        const [input, ...args] = opts.positional;
        if (!Object.hasOwn(ACTIONS, input)) {
          throw new Error(`Specify a Sentry subcommand:\n${SENTRY_USAGE.join('\n')}`);
        }
        if (opts.format === 'csv') throw new Error('Sentry supports --json or --table');
        const action = ACTIONS[input];
        const body = await client.post(
          `/v1/sentry/${action.path}`,
          parseAction(input, action, args)
        );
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
}
