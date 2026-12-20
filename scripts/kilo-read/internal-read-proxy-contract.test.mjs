import assert from 'node:assert/strict';
import test from 'node:test';
import InternalReadProxyContract from '../../packages/sts-contracts/src/internal-read-proxy-contract.json' with { type: 'json' };
import { COMMANDS } from '../kilo-read.mjs';
import { AXIOM_COMMANDS } from './axiom.mjs';
import { ANALYTICS_ENGINE_COMMANDS } from './analytics-engine.mjs';
import { POSTHOG_COMMANDS } from './posthog.mjs';
import { PYLON_COMMANDS } from './pylon.mjs';
import { R2_COMMANDS } from './r2.mjs';
import { SENTRY_COMMANDS } from './sentry.mjs';

const ORIGIN = 'https://example.test';
const NOW = Date.parse('2026-12-17T20:00:00.000Z');
const BOUNDS = InternalReadProxyContract.bounds;
const PATHS = InternalReadProxyContract.paths;

const allCommands = {
  ...COMMANDS,
  ...AXIOM_COMMANDS,
  ...ANALYTICS_ENGINE_COMMANDS,
  ...POSTHOG_COMMANDS,
  ...PYLON_COMMANDS,
  ...R2_COMMANDS,
  ...SENTRY_COMMANDS,
};

function fakeClient(response = { status: 'ok' }) {
  const calls = [];
  return {
    calls,
    client: {
      async post(path, payload) {
        calls.push({ path, payload });
        return response;
      },
    },
  };
}

function captureStdout() {
  let text = '';
  return {
    output: () => text,
    stdout: {
      isTTY: false,
      write(chunk) {
        text += chunk;
        return true;
      },
    },
  };
}

const runHelpers = {
  formatTable: () => '',
  readQueryText: async () => 'SELECT 1',
  writeTabularResult: () => {},
};

async function runCommand(name, args, response, parseOverride) {
  const entry = allCommands[name];
  const opts = parseOverride ? parseOverride(args, ORIGIN) : entry.parseArgs(args, ORIGIN, NOW);
  const { client, calls } = fakeClient(response);
  const { stdout, output } = captureStdout();
  await entry.run(opts, client, stdout, runHelpers);
  return { calls, output: output() };
}

test('CLI command paths all point at the shared contract paths', async () => {
  const ok = { status: 'ok' };
  const columns = {
    status: 'ok',
    columns: [],
    rows: [],
    rowCount: 0,
    truncated: false,
    durationMs: 1,
  };
  const cases = [
    ['sql', ['SELECT 1'], PATHS.dbQuery, { status: 'ok', plan: {} }],
    ['explain', ['SELECT 1'], PATHS.dbExplain, { status: 'ok', plan: {} }],
    ['apl', ['["vercel"] | count', '--since', '1h'], PATHS.axiomApl, columns],
    ['ae', ['SELECT 1'], PATHS.analyticsEngineSql, columns],
    ['r2', ['ls', 'cloud-agent-runtime'], PATHS.r2List, ok],
    ['r2', ['head', 'cloud-agent-runtime', 'key'], PATHS.r2Head, ok],
    [
      'r2',
      ['get', 'cloud-agent-runtime', 'key'],
      PATHS.r2Get,
      { ...ok, offset: 0, size: 1, length: 1, bodyBase64: 'YQ==' },
    ],
    ['sentry', ['projects'], PATHS.sentryProjectsList, { ...ok, projects: [] }],
    ['sentry', ['issues'], PATHS.sentryIssuesList, { ...ok, issues: [] }],
    ['sentry', ['issue', '1'], PATHS.sentryIssuesGet, { ...ok, issue: {} }],
    ['sentry', ['events', '1'], PATHS.sentryIssuesEvents, { ...ok, events: [] }],
    [
      'sentry',
      ['event', 'a'.repeat(32), '--project', 'web'],
      PATHS.sentryEventsGet,
      { ...ok, event: {} },
    ],
    ['posthog', ['flags'], PATHS.posthogFlagsList, { ...ok, flags: [] }],
    ['posthog', ['flag', '1'], PATHS.posthogFlagsGet, { ...ok, flag: {} }],
    ['posthog', ['status', '1'], PATHS.posthogFlagsStatus, { ...ok, flagStatus: {} }],
    ['posthog', ['dependents', '1'], PATHS.posthogFlagsDependents, { ...ok, dependents: [] }],
    [
      'posthog',
      ['scheduled-changes', '1'],
      PATHS.posthogFlagsScheduledChanges,
      { ...ok, scheduledChanges: [] },
    ],
    ['pylon', ['search'], PATHS.pylonIssuesSearch, { ...ok, issues: [] }],
    ['pylon', ['get', '1'], PATHS.pylonIssuesGet, { ...ok, issue: {} }],
    ['pylon', ['messages', '1'], PATHS.pylonIssuesMessages, { ...ok, messages: [] }],
  ];
  for (const [name, args, expectedPath, response] of cases) {
    const { calls, output } = await runCommand(name, args, response);
    assert.equal(calls.length, 1, `${name} ${args.join(' ')}`);
    assert.equal(calls[0].path, expectedPath, `${name} ${args.join(' ')}`);
    assert.ok(output !== undefined);
  }
});

test('CLI parsers accept the shared maximums and reject one past them', () => {
  const pylon = PYLON_COMMANDS.pylon.parseArgs(
    [
      'search',
      '--days',
      String(BOUNDS.pylon.maxWindowDays),
      '--limit',
      String(BOUNDS.pylon.searchMaxLimit),
    ],
    ORIGIN,
    NOW
  );
  assert.equal(pylon.params.limit, BOUNDS.pylon.searchMaxLimit);
  assert.throws(() =>
    PYLON_COMMANDS.pylon.parseArgs(
      ['search', '--days', String(BOUNDS.pylon.maxWindowDays + 1)],
      ORIGIN,
      NOW
    )
  );
  assert.throws(() =>
    PYLON_COMMANDS.pylon.parseArgs(
      ['search', '--limit', String(BOUNDS.pylon.searchMaxLimit + 1)],
      ORIGIN,
      NOW
    )
  );
  assert.throws(() =>
    PYLON_COMMANDS.pylon.parseArgs(
      ['messages', '1', '--limit', String(BOUNDS.pylon.messagesMaxLimit + 1)],
      ORIGIN,
      NOW
    )
  );
  assert.equal(
    PYLON_COMMANDS.pylon.parseArgs(
      ['messages', '1', '--limit', String(BOUNDS.pylon.messagesMaxLimit)],
      ORIGIN,
      NOW
    ).params.limit,
    BOUNDS.pylon.messagesMaxLimit
  );

  assert.equal(
    SENTRY_COMMANDS.sentry.parseArgs(['issues', '--limit', String(BOUNDS.sentry.maxLimit)], ORIGIN)
      .params.limit,
    BOUNDS.sentry.maxLimit
  );
  assert.throws(() =>
    SENTRY_COMMANDS.sentry.parseArgs(
      ['issues', '--limit', String(BOUNDS.sentry.maxLimit + 1)],
      ORIGIN
    )
  );

  assert.equal(
    R2_COMMANDS.r2.parseArgs(
      ['ls', 'cloud-agent-runtime', '--limit', String(BOUNDS.r2.listMaxLimit)],
      ORIGIN
    ).payload.limit,
    BOUNDS.r2.listMaxLimit
  );
  assert.throws(() =>
    R2_COMMANDS.r2.parseArgs(
      ['ls', 'cloud-agent-runtime', '--limit', String(BOUNDS.r2.listMaxLimit + 1)],
      ORIGIN
    )
  );
  assert.equal(
    R2_COMMANDS.r2.parseArgs(
      ['get', 'cloud-agent-runtime', 'key', '--length', String(BOUNDS.r2.maxGetLength)],
      ORIGIN
    ).payload.length,
    BOUNDS.r2.maxGetLength
  );
  assert.throws(() =>
    R2_COMMANDS.r2.parseArgs(
      ['get', 'cloud-agent-runtime', 'key', '--length', String(BOUNDS.r2.maxGetLength + 1)],
      ORIGIN
    )
  );

  assert.equal(
    AXIOM_COMMANDS.apl.parseArgs(
      [
        '["vercel"]',
        '--max-rows',
        String(BOUNDS.axiom.maxRows),
        '--timeout-ms',
        String(BOUNDS.axiom.maxTimeoutMs),
      ],
      ORIGIN
    ).maxRows,
    BOUNDS.axiom.maxRows
  );
  assert.throws(() =>
    AXIOM_COMMANDS.apl.parseArgs(
      ['["vercel"]', '--max-rows', String(BOUNDS.axiom.maxRows + 1)],
      ORIGIN
    )
  );
  assert.throws(() =>
    AXIOM_COMMANDS.apl.parseArgs(
      ['["vercel"]', '--timeout-ms', String(BOUNDS.axiom.maxTimeoutMs + 1)],
      ORIGIN
    )
  );
  const spanStart = 0;
  const iso = ms => `${new Date(ms).toISOString().slice(0, 19)}Z`;
  assert.equal(
    AXIOM_COMMANDS.apl.parseArgs(
      ['["vercel"]', '--start', iso(spanStart), '--end', iso(spanStart + BOUNDS.axiom.maxSpanMs)],
      ORIGIN
    ).endTime,
    iso(spanStart + BOUNDS.axiom.maxSpanMs)
  );
  assert.throws(() =>
    AXIOM_COMMANDS.apl.parseArgs(
      [
        '["vercel"]',
        '--start',
        iso(spanStart),
        '--end',
        iso(spanStart + BOUNDS.axiom.maxSpanMs + 1000),
      ],
      ORIGIN
    )
  );

  assert.equal(
    ANALYTICS_ENGINE_COMMANDS.ae.parseArgs(
      ['SELECT 1', '--max-rows', String(BOUNDS.analyticsEngine.maxRows)],
      ORIGIN
    ).maxRows,
    BOUNDS.analyticsEngine.maxRows
  );
  assert.throws(() =>
    ANALYTICS_ENGINE_COMMANDS.ae.parseArgs(
      ['SELECT 1', '--max-rows', String(BOUNDS.analyticsEngine.maxRows + 1)],
      ORIGIN
    )
  );
  assert.throws(() =>
    ANALYTICS_ENGINE_COMMANDS.ae.parseArgs(
      ['SELECT 1', '--timeout-ms', String(BOUNDS.analyticsEngine.maxTimeoutMs + 1)],
      ORIGIN
    )
  );

  assert.equal(
    POSTHOG_COMMANDS.posthog.parseArgs(
      [
        'flags',
        '--limit',
        String(BOUNDS.posthog.maxLimit),
        '--offset',
        String(BOUNDS.posthog.maxOffset),
      ],
      ORIGIN
    ).params.offset,
    BOUNDS.posthog.maxOffset
  );
  assert.throws(() =>
    POSTHOG_COMMANDS.posthog.parseArgs(
      ['flags', '--limit', String(BOUNDS.posthog.maxLimit + 1)],
      ORIGIN
    )
  );
  assert.throws(() =>
    POSTHOG_COMMANDS.posthog.parseArgs(
      ['flags', '--offset', String(BOUNDS.posthog.maxOffset + 1)],
      ORIGIN
    )
  );
  assert.equal(
    POSTHOG_COMMANDS.posthog.parseArgs(['flag', String(BOUNDS.posthog.maxFlagId)], ORIGIN).params
      .flagId,
    BOUNDS.posthog.maxFlagId
  );
  assert.throws(() =>
    POSTHOG_COMMANDS.posthog.parseArgs(['flag', String(BOUNDS.posthog.maxFlagId + 1)], ORIGIN)
  );
});

test('CLI next-page cursor hints stay in parity with the shared cursor patterns', async () => {
  const pylonPattern = new RegExp(InternalReadProxyContract.cursors.pylon);
  const sentryPattern = new RegExp(InternalReadProxyContract.cursors.sentry);
  const pylonSamples = ['abc=', 'a b', 'x'.repeat(1025), 'A0+/=_~.%-'];
  for (const sample of pylonSamples) {
    const { output } = await runCommand(
      'pylon',
      ['search'],
      { status: 'ok', issues: [], nextCursor: sample },
      PYLON_COMMANDS.pylon.parseArgs
    );
    assert.equal(output.includes('Next page: --cursor'), pylonPattern.test(sample), sample);
  }
  const sentrySamples = ['0:10:0', '0:10:2', 'a:1:0', '0:10'];
  for (const sample of sentrySamples) {
    const { output } = await runCommand(
      'sentry',
      ['projects'],
      { status: 'ok', projects: [], nextCursor: sample },
      SENTRY_COMMANDS.sentry.parseArgs
    );
    assert.equal(output.includes('Next page: --cursor'), sentryPattern.test(sample), sample);
  }
});
