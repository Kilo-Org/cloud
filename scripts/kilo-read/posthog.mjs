import { integerOption, parseCommandArgs, stringifyForDisplay } from './args.mjs';
import InternalReadProxyContract from '../../packages/sts-contracts/src/internal-read-proxy-contract.json' with { type: 'json' };

const POSTHOG_BOUNDS = InternalReadProxyContract.bounds.posthog;

const FLAG_COLUMNS = ['id', 'key', 'active', 'status', 'updatedAt', 'lastCalledAt'];
const ACTIONS = {
  flags: {
    path: InternalReadProxyContract.paths.posthogFlagsList,
    flags: ['active', 'search', 'limit', 'offset'],
    result: 'flags',
    columns: FLAG_COLUMNS,
  },
  flag: {
    path: InternalReadProxyContract.paths.posthogFlagsGet,
    flags: [],
    id: '<flag-id>',
    result: 'flag',
    columns: FLAG_COLUMNS,
  },
  status: {
    path: InternalReadProxyContract.paths.posthogFlagsStatus,
    flags: [],
    id: '<flag-id>',
    result: 'flagStatus',
    columns: ['status', 'rollout'],
  },
  dependents: {
    path: InternalReadProxyContract.paths.posthogFlagsDependents,
    flags: [],
    id: '<flag-id>',
    result: 'dependents',
    columns: ['id', 'key', 'active'],
  },
  'scheduled-changes': {
    path: InternalReadProxyContract.paths.posthogFlagsScheduledChanges,
    flags: [],
    id: '<flag-id>',
    result: 'scheduledChanges',
    columns: ['id', 'scheduledAt', 'executedAt', 'isRecurring', 'endDate'],
  },
};
const ACTION_FLAGS = ['active', 'search', 'limit', 'offset'];
const ACTIVE_VALUES = ['true', 'false', 'STALE'];

const POSTHOG_USAGE = Object.entries(ACTIONS).map(([name, action]) => {
  const id = action.id ? ` ${action.id}` : '';
  const flags = action.flags.map(flag => ` [--${flag} <${flag}>]`);
  return `kilo-read posthog ${name}${id}${flags.join('')} [--json|--table]`;
});

const POSTHOG_OPTIONS = {
  active: { type: 'string' },
  search: { type: 'string' },
  limit: { type: 'string' },
  offset: { type: 'string' },
  json: { type: 'boolean' },
  table: { type: 'boolean' },
  origin: { type: 'string' },
  service: { type: 'string' },
};

/** Quotes a value for POSIX shells unless it is made only of shell-inert characters. */
function shellQuote(value) {
  return /^[A-Za-z0-9_.,:=@%+/-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function parsePosthogArgs(args, defaultOrigin) {
  const { values, positionals, origin } = parseCommandArgs(args, defaultOrigin, {
    options: POSTHOG_OPTIONS,
  });
  const [input, ...ids] = positionals;
  if (!Object.hasOwn(ACTIONS, input)) {
    throw new Error(`Specify a PostHog subcommand:\n${POSTHOG_USAGE.join('\n')}`);
  }
  const action = ACTIONS[input];
  if (values.json && values.table) {
    throw new Error('--json and --table cannot be used together.');
  }
  for (const flag of ACTION_FLAGS) {
    if (values[flag] !== undefined && !action.flags.includes(flag)) {
      throw new Error(`Unknown option for posthog ${input}: --${flag}`);
    }
  }
  if (ids.length !== (action.id ? 1 : 0)) {
    throw new Error(
      action.id
        ? `posthog ${input} requires exactly one ${action.id}`
        : `posthog ${input} takes no positional arguments`
    );
  }
  const params = {};
  if (values.active !== undefined) {
    if (!ACTIVE_VALUES.includes(values.active)) {
      throw new Error(`--active must be one of: ${ACTIVE_VALUES.join(', ')}`);
    }
    params.active = values.active;
  }
  if (values.search !== undefined) params.search = values.search;
  if (values.limit !== undefined) {
    params.limit = integerOption(values.limit, 'limit', {
      min: POSTHOG_BOUNDS.minLimit,
      max: POSTHOG_BOUNDS.maxLimit,
    });
  }
  if (values.offset !== undefined) {
    params.offset = integerOption(values.offset, 'offset', {
      min: POSTHOG_BOUNDS.minOffset,
      max: POSTHOG_BOUNDS.maxOffset,
    });
  }
  if (action.id) {
    const raw = ids[0];
    const { minFlagId, maxFlagId } = POSTHOG_BOUNDS;
    const rangeError = `<flag-id> must be an integer from ${minFlagId} to ${maxFlagId}.`;
    if (!/^\d+$/.test(raw)) {
      throw new Error(rangeError);
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < minFlagId || parsed > maxFlagId) {
      throw new Error(rangeError);
    }
    params.flagId = parsed;
  }
  return {
    service: values.service,
    format: values.json ? 'json' : 'table',
    origin,
    input,
    params,
  };
}

export const POSTHOG_COMMANDS = {
  posthog: {
    service: 'posthog',
    usage: POSTHOG_USAGE,
    clientTimeoutMs: () => 45_000,
    parseArgs: parsePosthogArgs,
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
      if (Number.isInteger(body.nextOffset)) {
        // Repeat the active filters so the hint fetches the next page of the same listing.
        const filters = ['active', 'search', 'limit']
          .filter(name => opts.params[name] !== undefined)
          .map(name => `--${name} ${shellQuote(String(opts.params[name]))} `)
          .join('');
        stdout.write(`Next page: ${filters}--offset ${body.nextOffset}\n`);
      }
    },
  },
};
