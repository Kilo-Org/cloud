import { integerOption, parseCommandArgs, stringifyForDisplay } from './args.mjs';
import internalReadProxyCliContract from '../../packages/sts-contracts/src/internal-read-proxy-cli.ts';

const ISSUE_COLUMNS = ['id', 'number', 'updatedAt', 'state', 'type', 'numberOfTouches', 'title'];
const MESSAGE_COLUMNS = ['id', 'timestamp', 'authorRole', 'isPrivate', 'hasAttachments', 'text'];
const DAY_MS = 24 * 60 * 60 * 1000;

const TIME_FIELDS = internalReadProxyCliContract.pylonTimeFields;

const PYLON_USAGE = [
  `kilo-read pylon search [--days N] [--time-field ${TIME_FIELDS.join('|')}] [--cursor <cursor>] [--limit N] [--json|--table]`,
  'kilo-read pylon get <issue-id> [--json|--table]',
  'kilo-read pylon messages <issue-id> [--cursor <cursor>] [--limit N] [--json|--table]',
];

const PYLON_OPTIONS = {
  days: { type: 'string' },
  'time-field': { type: 'string' },
  cursor: { type: 'string' },
  limit: { type: 'string' },
  json: { type: 'boolean' },
  table: { type: 'boolean' },
  origin: { type: 'string' },
  service: { type: 'string' },
};

const SEARCH_ONLY_FLAGS = ['days', 'time-field'];
const GET_DISALLOWED_FLAGS = ['days', 'time-field', 'cursor', 'limit'];
const CURSOR_PATTERN = new RegExp(internalReadProxyCliContract.cursors.pylon);

export function parsePylonArgs(args, defaultOrigin, nowMs = Date.now()) {
  const { values, positionals, origin } = parseCommandArgs(args, defaultOrigin, {
    options: PYLON_OPTIONS,
  });
  const [input, ...ids] = positionals;
  if (input !== 'search' && input !== 'get' && input !== 'messages') {
    throw new Error(`Specify a Pylon subcommand:\n${PYLON_USAGE.join('\n')}`);
  }
  if (values.json && values.table) {
    throw new Error('--json and --table cannot be used together.');
  }
  const params = {};
  if (values.cursor !== undefined) params.cursor = values.cursor;
  if (input === 'get') {
    for (const flag of GET_DISALLOWED_FLAGS) {
      if (values[flag] !== undefined) throw new Error(`Unknown option for pylon get: --${flag}`);
    }
    if (ids.length !== 1) throw new Error('pylon get requires exactly one <issue-id>');
    params.issueId = ids[0];
  } else if (input === 'search') {
    if (ids.length !== 0) throw new Error('pylon search takes no positional arguments');
    const days =
      values.days === undefined
        ? 7
        : integerOption(values.days, 'days', {
            min: internalReadProxyCliContract.bounds.pylon.minWindowDays,
            max: internalReadProxyCliContract.bounds.pylon.maxWindowDays,
          });
    params.startTime = new Date(nowMs - days * DAY_MS).toISOString();
    params.endTime = new Date(nowMs).toISOString();
    const timeField = values['time-field'];
    if (timeField !== undefined) {
      if (!TIME_FIELDS.includes(timeField)) {
        throw new Error(`--time-field must be ${TIME_FIELDS.join(' or ')}.`);
      }
      params.timeField = timeField;
    }
    if (values.limit !== undefined) {
      params.limit = integerOption(values.limit, 'limit', {
        min: internalReadProxyCliContract.bounds.pylon.searchMinLimit,
        max: internalReadProxyCliContract.bounds.pylon.searchMaxLimit,
      });
    }
  } else {
    for (const flag of SEARCH_ONLY_FLAGS) {
      if (values[flag] !== undefined)
        throw new Error(`Unknown option for pylon messages: --${flag}`);
    }
    if (ids.length !== 1) throw new Error('pylon messages requires exactly one <issue-id>');
    params.issueId = ids[0];
    if (values.limit !== undefined) {
      params.limit = integerOption(values.limit, 'limit', {
        min: internalReadProxyCliContract.bounds.pylon.messagesMinLimit,
        max: internalReadProxyCliContract.bounds.pylon.messagesMaxLimit,
      });
    }
  }
  return {
    service: values.service,
    format: values.json ? 'json' : 'table',
    origin,
    input,
    params,
  };
}

export const PYLON_COMMANDS = {
  pylon: {
    service: 'pylon',
    usage: PYLON_USAGE,
    clientTimeoutMs: () => 45_000,
    parseArgs: parsePylonArgs,
    async run(opts, client, stdout, { formatTable }) {
      const path =
        opts.input === 'search'
          ? internalReadProxyCliContract.paths.pylonIssuesSearch
          : opts.input === 'get'
            ? internalReadProxyCliContract.paths.pylonIssuesGet
            : internalReadProxyCliContract.paths.pylonIssuesMessages;
      const body = await client.post(path, opts.params);
      if (opts.format === 'json') {
        stdout.write(`${stringifyForDisplay(body, stdout)}\n`);
        return;
      }
      const columns = opts.input === 'messages' ? MESSAGE_COLUMNS : ISSUE_COLUMNS;
      const rows =
        opts.input === 'search'
          ? (body.issues ?? [])
          : opts.input === 'get'
            ? body.issue
              ? [body.issue]
              : []
            : (body.messages ?? []);
      stdout.write(
        `${formatTable(
          columns.map(name => ({ name })),
          rows.map(row => columns.map(name => row[name]))
        )}\n`
      );
      if (typeof body.nextCursor === 'string' && CURSOR_PATTERN.test(body.nextCursor)) {
        stdout.write(`Next page: --cursor ${body.nextCursor}\n`);
      }
    },
  },
};
