import assert from 'node:assert/strict';
import test from 'node:test';
import { COMMANDS, SUPPORTED_SERVICES, TOKEN_PATTERN } from '../kilo-read.mjs';
import internalReadProxyCliContract from '../../packages/sts-contracts/src/internal-read-proxy-cli.ts';

const ORIGIN = 'https://example.test';
const { bounds, cursors, paths } = internalReadProxyCliContract;

function parse(command, args, nowMs) {
  return COMMANDS[command].parseArgs(args, ORIGIN, nowMs);
}

async function run(command, opts, response, helpers = {}) {
  const calls = [];
  const writes = [];
  const client = {
    async post(path, payload) {
      calls.push({ path, payload });
      return response;
    },
  };
  await COMMANDS[command].run(
    opts,
    client,
    { write: text => writes.push(text) },
    {
      formatTable: () => '',
      writeTabularResult: () => {},
      readQueryText: async () => 'SELECT 1',
      ...helpers,
    }
  );
  return { calls, writes: writes.join('') };
}

test('CLI query bounds match the shared internal-read-proxy contract', () => {
  const pylon = bounds.pylon;
  assert.doesNotThrow(() => parse('pylon', ['search', '--days', String(pylon.maxWindowDays)]));
  assert.throws(() => parse('pylon', ['search', '--days', String(pylon.maxWindowDays + 1)]));
  assert.throws(() => parse('pylon', ['search', '--days', String(pylon.minWindowDays - 1)]));
  assert.doesNotThrow(() => parse('pylon', ['search', '--limit', String(pylon.searchMaxLimit)]));
  assert.throws(() => parse('pylon', ['search', '--limit', String(pylon.searchMaxLimit + 1)]));
  assert.doesNotThrow(() =>
    parse('pylon', ['messages', '1', '--limit', String(pylon.messagesMaxLimit)])
  );
  assert.throws(() =>
    parse('pylon', ['messages', '1', '--limit', String(pylon.messagesMaxLimit + 1)])
  );

  const sentry = bounds.sentry;
  assert.doesNotThrow(() => parse('sentry', ['issues', '--limit', String(sentry.maxLimit)]));
  assert.throws(() => parse('sentry', ['issues', '--limit', String(sentry.maxLimit + 1)]));
  assert.throws(() => parse('sentry', ['issues', '--limit', String(sentry.minLimit - 1)]));

  const posthog = bounds.posthog;
  assert.doesNotThrow(() => parse('posthog', ['flag', String(posthog.maxFlagId)]));
  assert.throws(() => parse('posthog', ['flag', String(posthog.maxFlagId + 1)]));
  assert.throws(() => parse('posthog', ['flag', String(posthog.minFlagId - 1)]));
  assert.doesNotThrow(() => parse('posthog', ['flags', '--limit', String(posthog.maxLimit)]));
  assert.throws(() => parse('posthog', ['flags', '--limit', String(posthog.maxLimit + 1)]));
  assert.doesNotThrow(() => parse('posthog', ['flags', '--offset', String(posthog.maxOffset)]));
  assert.throws(() => parse('posthog', ['flags', '--offset', String(posthog.maxOffset + 1)]));

  const r2 = bounds.r2;
  assert.doesNotThrow(() => parse('r2', ['ls', 'bucket', '--limit', String(r2.maxListLimit)]));
  assert.throws(() => parse('r2', ['ls', 'bucket', '--limit', String(r2.maxListLimit + 1)]));
  assert.doesNotThrow(() =>
    parse('r2', ['get', 'bucket', 'key', '--length', String(r2.maxGetLength)])
  );
  assert.throws(() =>
    parse('r2', ['get', 'bucket', 'key', '--length', String(r2.maxGetLength + 1)])
  );

  const axiom = bounds.axiom;
  assert.doesNotThrow(() => parse('apl', ['--max-rows', String(bounds.maxResultRows), 'x']));
  assert.throws(() => parse('apl', ['--max-rows', String(bounds.maxResultRows + 1), 'x']));
  assert.doesNotThrow(() => parse('apl', ['--timeout-ms', String(axiom.maxTimeoutMs), 'x']));
  assert.throws(() => parse('apl', ['--timeout-ms', String(axiom.maxTimeoutMs + 1), 'x']));
  assert.doesNotThrow(() => parse('apl', ['--since', `${axiom.maxWindowDays}d`, 'x']));
  assert.doesNotThrow(() =>
    parse('apl', [
      '--start',
      '2026-01-01T00:00:00Z',
      '--end',
      `2026-01-${String(axiom.maxWindowDays + 1).padStart(2, '0')}T00:00:00Z`,
      'x',
    ])
  );
  assert.throws(() =>
    parse('apl', [
      '--start',
      '2026-01-01T00:00:00Z',
      '--end',
      `2026-01-${String(axiom.maxWindowDays + 1).padStart(2, '0')}T00:00:00.001Z`,
      'x',
    ])
  );

  const ae = bounds.analyticsEngine;
  assert.doesNotThrow(() => parse('ae', ['--max-rows', String(bounds.maxResultRows), 'SELECT 1']));
  assert.throws(() => parse('ae', ['--max-rows', String(bounds.maxResultRows + 1), 'SELECT 1']));
  assert.doesNotThrow(() => parse('ae', ['--timeout-ms', String(ae.maxTimeoutMs), 'SELECT 1']));
  assert.throws(() => parse('ae', ['--timeout-ms', String(ae.maxTimeoutMs + 1), 'SELECT 1']));

  const db = bounds.db;
  assert.doesNotThrow(() => parse('sql', ['--max-rows', String(db.maxMaxRows), 'SELECT 1']));
  assert.throws(() => parse('sql', ['--max-rows', String(db.maxMaxRows + 1), 'SELECT 1']));
  assert.doesNotThrow(() => parse('sql', ['--timeout-ms', String(db.maxTimeoutMs), 'SELECT 1']));
  assert.throws(() => parse('sql', ['--timeout-ms', String(db.maxTimeoutMs + 1), 'SELECT 1']));
  assert.doesNotThrow(() =>
    parse('explain', ['--timeout-ms', String(db.maxTimeoutMs), 'SELECT 1'])
  );
  assert.throws(() => parse('explain', ['--timeout-ms', String(db.maxTimeoutMs + 1), 'SELECT 1']));
});

test('CLI commands post to the shared contract paths', async () => {
  const cases = [
    [
      'pylon',
      parse('pylon', ['search']),
      { status: 'ok', issues: [], nextCursor: null },
      paths.pylonIssuesSearch,
    ],
    ['pylon', parse('pylon', ['get', '1']), { status: 'ok', issue: {} }, paths.pylonIssuesGet],
    [
      'pylon',
      parse('pylon', ['messages', '1']),
      { status: 'ok', messages: [], nextCursor: null },
      paths.pylonIssuesMessages,
    ],
    [
      'sentry',
      parse('sentry', ['projects']),
      { status: 'ok', projects: [] },
      paths.sentryProjectsList,
    ],
    ['sentry', parse('sentry', ['issues']), { status: 'ok', issues: [] }, paths.sentryIssuesList],
    ['sentry', parse('sentry', ['issue', '1']), { status: 'ok', issue: {} }, paths.sentryIssuesGet],
    [
      'sentry',
      parse('sentry', ['events', '1']),
      { status: 'ok', events: [] },
      paths.sentryIssuesEvents,
    ],
    [
      'sentry',
      parse('sentry', ['event', '--project', 'kilocode-web', `${'a'.repeat(32)}`]),
      { status: 'ok', event: {} },
      paths.sentryEventsGet,
    ],
    [
      'posthog',
      parse('posthog', ['flags']),
      { status: 'ok', flags: [], count: 0, nextOffset: null },
      paths.posthogFlagsList,
    ],
    ['posthog', parse('posthog', ['flag', '1']), { status: 'ok', flag: {} }, paths.posthogFlagsGet],
    [
      'posthog',
      parse('posthog', ['status', '1']),
      { status: 'ok', flagStatus: {} },
      paths.posthogFlagsStatus,
    ],
    [
      'posthog',
      parse('posthog', ['dependents', '1']),
      { status: 'ok', dependents: [] },
      paths.posthogFlagsDependents,
    ],
    [
      'posthog',
      parse('posthog', ['scheduled-changes', '1']),
      { status: 'ok', scheduledChanges: [] },
      paths.posthogFlagsScheduledChanges,
    ],
    [
      'r2',
      parse('r2', ['ls', 'bucket']),
      { status: 'ok', objects: [], prefixes: [] },
      paths.r2List,
    ],
    ['r2', parse('r2', ['head', 'bucket', 'key']), { status: 'ok' }, paths.r2Head],
    ['r2', parse('r2', ['get', 'bucket', 'key']), { status: 'ok' }, paths.r2Get],
    ['apl', parse('apl', ['x']), { status: 'ok' }, paths.axiomApl],
    ['ae', parse('ae', ['SELECT 1']), { status: 'ok' }, paths.analyticsEngineSql],
    ['sql', parse('sql', ['SELECT 1']), { status: 'ok' }, paths.dbQuery],
    ['explain', parse('explain', ['SELECT 1']), { status: 'ok', plan: {} }, paths.dbExplain],
  ];
  for (const [command, opts, response, expectedPath] of cases) {
    const { calls } = await run(command, opts, response);
    assert.equal(calls.length, 1, command);
    assert.equal(calls[0].path, expectedPath, command);
  }
});

test('CLI validates Pylon time fields and PostHog active filters from the shared contract', () => {
  for (const timeField of internalReadProxyCliContract.pylonTimeFields) {
    assert.doesNotThrow(() => parse('pylon', ['search', '--time-field', timeField]));
  }
  assert.throws(() => parse('pylon', ['search', '--time-field', 'closed_at']));
  for (const active of internalReadProxyCliContract.posthogActiveValues) {
    assert.doesNotThrow(() => parse('posthog', ['flags', '--active', active]));
  }
  assert.throws(() => parse('posthog', ['flags', '--active', 'yes']));
  assert.deepEqual(SUPPORTED_SERVICES, [...internalReadProxyCliContract.services]);
  assert.equal(TOKEN_PATTERN.source, internalReadProxyCliContract.tokenPattern);
});

test('CLI next-page hints accept only cursors allowed by the shared regexes', async () => {
  const pylonValid = parse('pylon', ['search']);
  const validPylon = await run('pylon', pylonValid, {
    status: 'ok',
    issues: [],
    nextCursor: 'page~2.a%3D',
  });
  assert.match(validPylon.writes, /Next page: --cursor page~2\.a%3D/);
  const invalidPylon = await run('pylon', pylonValid, {
    status: 'ok',
    issues: [],
    nextCursor: 'a b',
  });
  assert.doesNotMatch(invalidPylon.writes, /Next page/);

  const sentryOpts = parse('sentry', ['projects']);
  const validSentry = await run('sentry', sentryOpts, {
    status: 'ok',
    projects: [],
    nextCursor: '123:456:1',
  });
  assert.match(validSentry.writes, /Next page: --cursor 123:456:1/);
  const invalidSentry = await run('sentry', sentryOpts, {
    status: 'ok',
    projects: [],
    nextCursor: '123:456:2',
  });
  assert.doesNotMatch(invalidSentry.writes, /Next page/);

  assert.equal(new RegExp(cursors.pylon).test('page~2.a%3D'), true);
  assert.equal(new RegExp(cursors.sentry).test('123:456:1'), true);
});
