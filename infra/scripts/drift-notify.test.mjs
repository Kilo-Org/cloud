import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { sanitizeAddress } from './check-plan-no-destroy.mjs';
import { readLimitedBody } from './drift-notify.mjs';

const SCRIPT = fileURLToPath(new URL('./drift-notify.mjs', import.meta.url));
const PLAN_REPORT = fileURLToPath(new URL('./plan-report.mjs', import.meta.url));
const CANARY = 'CANARY_DRIFT_VALUE_9b2e7f4a';
const LABEL = 'repo';
const ROOT = 'root/a';
const OTHER_ROOT = 'root/b';
const CLEAN_REPORT = cleanReport();

function attributeNamesHash(names) {
  return createHash('sha256')
    .update([...names].sort().join('\n'))
    .digest('hex')
    .slice(0, 16);
}

function reportFingerprint({ root = ROOT, state, stage = null, changes = [], failures = [] }) {
  if (state === 'unchecked') {
    const seen = new Map();
    for (const failure of failures) {
      const entry = { address: failure.address ?? null, error: failure.error };
      seen.set(`${entry.address ?? ''}\u0000${entry.error}`, entry);
    }
    return {
      root,
      state,
      stage,
      changes: [],
      failures: [...seen.values()].sort(
        (a, b) => (a.address ?? '').localeCompare(b.address ?? '') || a.error.localeCompare(b.error)
      ),
    };
  }
  return {
    root,
    state,
    stage,
    changes: [...changes]
      .sort(
        (a, b) =>
          a.address.localeCompare(b.address) ||
          a.actions.join(',').localeCompare(b.actions.join(',')) ||
          (a.attributes ?? '').localeCompare(b.attributes ?? '')
      )
      .map(change => ({
        address: change.address,
        actions: change.actions,
        attributes:
          change.attributes !== undefined
            ? change.attributes
            : change.attrs !== undefined && change.attrs !== ''
              ? attributeNamesHash(
                  String(change.attrs)
                    .split(',')
                    .map(name => name.trim())
                    .filter(Boolean)
                )
              : null,
      })),
    failures: [],
  };
}

function reportFingerprints(reports) {
  const sorted = [...reports].sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
  const payload = sorted.length === 1 ? sorted[0] : sorted;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

const CLEAN_FINGERPRINT = createHash('sha256')
  .update(JSON.stringify({ state: 'clean' }))
  .digest('hex');

function cleanFingerprint() {
  return CLEAN_FINGERPRINT;
}

function driftFingerprint(changes, root = ROOT) {
  return reportFingerprints([reportFingerprint({ root, state: 'drift', changes })]);
}

function uncheckedFingerprint({ root = ROOT, stage = 'plan', failures }) {
  return reportFingerprints([reportFingerprint({ root, state: 'unchecked', stage, failures })]);
}

function cleanReport(root = ROOT) {
  return `root: ${root}\nstate: clean\ncounts: import=0 create=0 update=0 delete=0 replace=0 forget=0 move=0\n`;
}

function driftReport(changes, root = ROOT) {
  const categories = ['import', 'create', 'update', 'delete', 'replace', 'forget', 'move'];
  const counts = Object.fromEntries(categories.map(category => [category, 0]));
  for (const change of changes) {
    for (const action of change.actions) if (Object.hasOwn(counts, action)) counts[action] += 1;
  }
  const countLine = categories.map(category => `${category}=${counts[category]}`).join(' ');
  const lines = changes.map(change => {
    const attrs =
      change.attributes !== undefined
        ? ` [attributes=${change.attributes}]`
        : change.attrs
          ? ` [${change.attrs}]`
          : '';
    return `${change.address}: ${change.actions.join(',')}${attrs}`;
  });
  return `root: ${root}\nstate: drift\ncounts: ${countLine}\n${lines.join('\n')}\n`;
}

function uncheckedReport({ root = ROOT, stage = 'plan', failures }) {
  const lines = [`root: ${root}`, 'state: unchecked', `stage: ${stage}`];
  for (const failure of failures) {
    if (failure.address) lines.push(`resource: ${failure.address}`);
    lines.push(`error: ${failure.error}`);
  }
  return `${lines.join('\n')}\n`;
}

function artifact(name, extra = {}) {
  return { name, expired: false, created_at: '2026-12-20T06:00:00Z', ...extra };
}

function scheduleRun(id, extra = {}) {
  return {
    id,
    event: 'schedule',
    head_branch: 'main',
    status: 'completed',
    path: '.github/workflows/infra-apply.yml',
    created_at: '2026-12-20T06:00:00Z',
    ...extra,
  };
}

function realisticRun(id, createdAt, extra = {}) {
  return {
    ...scheduleRun(id, { created_at: createdAt, ...extra }),
    repository: { full_name: 'example/repo', description: 'r'.repeat(6000) },
    head_repository: { full_name: 'example/repo', description: 'h'.repeat(6000) },
  };
}

function realisticRuns(count, start = '2026-12-21T06:00:00Z') {
  const end = Date.parse(start);
  return Array.from({ length: count }, (_, index) =>
    realisticRun(1000 - index, new Date(end - index * 24 * 60 * 60 * 1000).toISOString())
  );
}

function makeServer({
  runs = [],
  artifacts = {},
  slackStatus = 200,
  stsStatus = 200,
  oidcStatus = 200,
  oidcValue = 'oidc-jwt',
  bundleOverrides = {},
  runsStatus = 200,
  artifactsStatus = 200,
  artifactErrors = [],
  ignorePaging = false,
} = {}) {
  const state = {
    runs,
    artifacts,
    slackStatus,
    stsStatus,
    oidcStatus,
    oidcValue,
    bundleOverrides,
    runsStatus,
    artifactsStatus,
    artifactErrors: new Set(artifactErrors.map(String)),
    ignorePaging,
    slackPosts: [],
    runsRequests: [],
    counts: { oidc: 0, sts: 0, slack: 0, runs: 0, artifacts: 0 },
  };
  const handler = async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname === '/oidc') {
      state.counts.oidc += 1;
      if (state.oidcStatus !== 200) {
        res.writeHead(state.oidcStatus, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ value: state.oidcValue }));
      return;
    }
    if (url.pathname === '/v1/bundle' && req.method === 'POST') {
      state.counts.sts += 1;
      if (state.stsStatus !== 200) {
        res.writeHead(state.stsStatus, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const bundle = {
        status: 'ok',
        etag: 'etag-1',
        fetchedAt: '2026-12-20T06:00:00Z',
        stale: false,
        missing: [],
        environment: 'production',
        workload: 'ci-infra-byok-apply',
        secrets: {
          KWF_SLACK_ALERT_WEBHOOK_URL: {
            value: `http://${req.headers.host}/services/T/B/X`,
            version: 1,
          },
        },
        ...state.bundleOverrides,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(bundle));
      return;
    }
    if (url.pathname.startsWith('/services/')) {
      state.counts.slack += 1;
      let payload = null;
      try {
        payload = JSON.parse(body);
      } catch {
        payload = body;
      }
      state.slackPosts.push(payload);
      res.writeHead(state.slackStatus, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    if (url.pathname.endsWith('/actions/workflows/infra-apply.yml/runs')) {
      state.counts.runs += 1;
      const perPage = Number(url.searchParams.get('per_page') || '30');
      const page = Number(url.searchParams.get('page') || '1');
      state.runsRequests.push({
        per_page: url.searchParams.get('per_page'),
        page: url.searchParams.get('page'),
      });
      if (state.runsStatus !== 200) {
        res.writeHead(state.runsStatus, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      const workflowRuns = state.ignorePaging
        ? state.runs
        : state.runs.slice((page - 1) * perPage, page * perPage);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ workflow_runs: workflowRuns }));
      return;
    }
    const artifactsMatch = /\/actions\/runs\/(\d+)\/artifacts$/.exec(url.pathname);
    if (artifactsMatch) {
      state.counts.artifacts += 1;
      if (state.artifactsStatus !== 200) {
        res.writeHead(state.artifactsStatus, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      if (state.artifactErrors.has(artifactsMatch[1])) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ artifacts: state.artifacts[artifactsMatch[1]] ?? [] }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end('{}');
  };
  return { state, handler };
}

async function withServer(options, fn) {
  const { state, handler } = makeServer(options);
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    return await fn({ base, state });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const key of [
    'GITHUB_ACTIONS',
    'ACTIONS_ID_TOKEN_REQUEST_URL',
    'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
    'GITHUB_OUTPUT',
    'GITHUB_API_URL',
    'GITHUB_REPOSITORY',
    'GITHUB_RUN_ID',
    'GITHUB_RUN_ATTEMPT',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'GITHUB_SERVER_URL',
    'DRIFT_NOTIFY_TEST',
    'DRIFT_NOTIFY_NOW',
    'DRIFT_NOTIFY_LABEL',
    'DRIFT_NOTIFY_WEBHOOK_ENV',
    'DRIFT_NOTIFY_STS_WORKLOAD',
    'DRIFT_NOTIFY_STS_SECRET',
    'DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL',
    'STS_URL',
  ]) {
    delete env[key];
  }
  return { ...env, ...extra };
}

function makeFixture(reportText, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'drift-notify-test-'));
  const report = join(dir, 'plan-report.txt');
  if (reportText !== undefined) writeFileSync(report, reportText);
  for (const [name, text] of Object.entries(extra)) {
    writeFileSync(join(dir, name), text);
  }
  return {
    dir,
    report,
    marker: join(dir, 'fingerprint.txt'),
    output: join(dir, 'github-output.txt'),
    file: name => join(dir, name),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function runNotify({ base, fixture, now = '2026-12-22T06:00:00Z', env = {}, args }) {
  return new Promise(resolve => {
    const child = spawn(
      process.execPath,
      [
        SCRIPT,
        ...(args ?? [
          '--label',
          LABEL,
          '--webhook-env',
          'DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL',
          '--root',
          ROOT,
          '--report',
          fixture.report,
          '--marker',
          fixture.marker,
        ]),
      ],
      {
        env: cleanEnv({
          DRIFT_NOTIFY_TEST: '1',
          STS_URL: base,
          ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/oidc?existing=1`,
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'request-token',
          GITHUB_API_URL: base,
          GITHUB_SERVER_URL: 'https://github.com',
          GITHUB_REPOSITORY: 'example/repo',
          GITHUB_RUN_ID: '999',
          GITHUB_TOKEN: 'gh-token',
          GITHUB_OUTPUT: fixture.output,
          DRIFT_NOTIFY_NOW: now,
          DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL: `${base}/services/T/B/X`,
          ...env,
        }),
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.on('close', code => {
      const output = existsSync(fixture.output) ? readFileSync(fixture.output, 'utf8') : '';
      resolve({ code, stdout, stderr, output });
    });
  });
}

function slackText(state, index = 0) {
  let text = state.slackPosts[index].text;
  for (const [escaped, raw] of [
    ['&lt;', '<'],
    ['&gt;', '>'],
    ['&amp;', '&'],
    ['＊', '*'],
    ['＿', '_'],
    ['～', '~'],
    ['｀', '`'],
  ]) {
    text = text.replaceAll(escaped, raw);
  }
  return text;
}

function assertNoCanary(result, state) {
  assert.equal(result.stdout.includes(CANARY), false, `stdout leaked canary:\n${result.stdout}`);
  assert.equal(result.stderr.includes(CANARY), false, `stderr leaked canary:\n${result.stderr}`);
  for (const post of state.slackPosts) {
    assert.equal(JSON.stringify(post).includes(CANARY), false, `payload leaked canary:\n${post}`);
  }
}

test('new drift posts one message with addresses and actions and never attribute values', async () => {
  const clean = cleanFingerprint();
  const changes = [
    { address: 'google_storage_bucket.state', actions: ['create'] },
    { address: 'google_kms_crypto_key.state', actions: ['update'], attrs: `name, ${CANARY}` },
  ];
  const fixture = makeFixture(driftReport(changes));
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${clean}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.counts.oidc, 0);
        assert.equal(state.counts.sts, 0);
        assert.equal(state.counts.slack, 1);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.ok(text.startsWith(`bot: ${LABEL} infra drift: state=drift`), text);
        assert.match(text, /state=drift/);
        assert.match(text, /root: root\/a/);
        assert.match(text, /google_kms_crypto_key\.state: update/);
        assert.match(text, /google_storage_bucket\.state: create/);
        assert.equal(text.includes(CANARY), false);
        const expected = driftFingerprint(changes);
        assert.match(result.stdout, new RegExp(`"posted":true`));
        assert.equal(result.output, `post=true\nfingerprint=${expected}\n`);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${expected}\n`);
        assertNoCanary(result, state);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('unchanged drift skips Slack and webhook fetch', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const expected = driftFingerprint(changes);
  const fixture = makeFixture(driftReport(changes));
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${expected}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          env: { DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL: '' },
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.counts.oidc, 0);
        assert.equal(state.counts.sts, 0);
        assert.equal(state.counts.slack, 0);
        assert.equal(result.output, 'post=false\n');
        assert.equal(existsSync(fixture.marker), false);
        assert.match(result.stdout, /"posted":false/);
        assert.match(result.stdout, /"reason":"unchanged"/);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('a re-run uses its own newer marker and skips an unchanged repeat', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const current = driftFingerprint(changes);
  const fixture = makeFixture(driftReport(changes));
  try {
    await withServer(
      {
        runs: [scheduleRun(100, { created_at: '2026-12-20T06:00:00Z' })],
        artifacts: {
          999: [
            artifact(`infra-drift-reported-${current}`, { created_at: '2026-12-21T06:00:00Z' }),
          ],
          100: [
            artifact(`infra-drift-reported-${cleanFingerprint()}`, {
              created_at: '2026-12-20T06:00:00Z',
            }),
          ],
        },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture, env: { GITHUB_RUN_ATTEMPT: '2' } });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.counts.runs, 1);
        assert.equal(state.counts.slack, 0);
        assert.equal(state.counts.oidc, 0);
        assert.equal(result.output, 'post=false\n');
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('a re-run uses the newest marker across own and older runs', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const current = driftFingerprint(changes);
  const fixture = makeFixture(driftReport(changes));
  try {
    await withServer(
      {
        runs: [scheduleRun(100, { created_at: '2026-12-21T06:00:00Z' })],
        artifacts: {
          999: [
            artifact(`infra-drift-reported-${cleanFingerprint()}`, {
              created_at: '2026-12-20T06:00:00Z',
            }),
          ],
          100: [
            artifact(`infra-drift-reported-${current}`, { created_at: '2026-12-21T06:00:00Z' }),
          ],
        },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture, env: { GITHUB_RUN_ATTEMPT: '2' } });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.counts.slack, 0);
        assert.equal(result.output, 'post=false\n');
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('a re-run uses its own newer drift marker and posts one clean message', async () => {
  const drift = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const fixture = makeFixture(CLEAN_REPORT);
  try {
    await withServer(
      {
        runs: [scheduleRun(100, { created_at: '2026-12-20T06:00:00Z' })],
        artifacts: {
          999: [
            artifact(`infra-drift-reported-${driftFingerprint(drift)}`, {
              created_at: '2026-12-21T06:00:00Z',
            }),
          ],
          100: [
            artifact(`infra-drift-reported-${cleanFingerprint()}`, {
              created_at: '2026-12-20T06:00:00Z',
            }),
          ],
        },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture, env: { GITHUB_RUN_ATTEMPT: '2' } });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.counts.runs, 1);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /state=clean/);
        assert.equal(text.includes('resolved'), false);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${cleanFingerprint()}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('realistically large run objects page to the previous fingerprint', async () => {
  const runs = realisticRuns(13);
  assert.ok(runs.every(run => JSON.stringify(run).length > 12000));
  assert.ok(JSON.stringify({ workflow_runs: runs }).length > 65536);
  const clean = cleanFingerprint();
  const fixture = makeFixture(CLEAN_REPORT);
  try {
    await withServer(
      {
        runs,
        artifacts: { [runs.at(-1).id]: [artifact(`infra-drift-reported-${clean}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.counts.runs, 5);
        assert.deepEqual(
          new Set(state.runsRequests.map(request => request.per_page)),
          new Set(['3'])
        );
        assert.deepEqual(
          state.runsRequests.map(request => request.page),
          ['1', '2', '3', '4', '5']
        );
        assert.equal(state.counts.slack, 0);
        assert.equal(state.counts.oidc, 0);
        assert.equal(result.output, 'post=false\n');
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('drift on an older realistically sized page still posts a clean message', async () => {
  const runs = realisticRuns(7);
  assert.ok(JSON.stringify({ workflow_runs: runs }).length > 65536);
  const drift = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const fixture = makeFixture(CLEAN_REPORT);
  try {
    await withServer(
      {
        runs,
        artifacts: {
          [runs.at(-1).id]: [artifact(`infra-drift-reported-${driftFingerprint(drift)}`)],
        },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.counts.runs, 3);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /state=clean/);
        assert.equal(text.includes('resolved'), false);
        assert.equal(text.includes('unreadable'), false);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${cleanFingerprint()}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('oversized or unreadable GitHub responses post with an unreadable note', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  for (const scenario of [
    { runs: realisticRuns(8), ignorePaging: true },
    { runs: [scheduleRun(100)], runsStatus: 500 },
    { runs: [scheduleRun(100)], artifactsStatus: 500 },
  ]) {
    const fixture = makeFixture(driftReport(changes));
    try {
      await withServer(scenario, async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /note: previous fingerprint unreadable; posting anyway/);
        assert.match(text, /state=drift/);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${driftFingerprint(changes)}\n`);
      });
    } finally {
      fixture.cleanup();
    }
  }
});

test('an unreadable artifact list posts instead of using an older fingerprint', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const current = driftFingerprint(changes);
  const fixture = makeFixture(driftReport(changes));
  try {
    await withServer(
      {
        runs: [
          scheduleRun(200, { created_at: '2026-12-21T06:00:00Z' }),
          scheduleRun(100, { created_at: '2026-12-20T06:00:00Z' }),
        ],
        artifacts: { 100: [artifact(`infra-drift-reported-${current}`)] },
        artifactErrors: [200],
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /note: previous fingerprint unreadable; posting anyway/);
        assert.match(text, /state=drift/);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${current}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('changed drift posts with a new fingerprint', async () => {
  const before = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const after = [
    { address: 'google_kms_crypto_key.state', actions: ['update'] },
    { address: 'google_storage_bucket.state', actions: ['create'] },
  ];
  const fixture = makeFixture(driftReport(after));
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${driftFingerprint(before)}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        assert.match(slackText(state), /google_storage_bucket\.state: create/);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${driftFingerprint(after)}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('drift returning clean posts exactly one neutral clean message', async () => {
  const drift = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const fixture = makeFixture(CLEAN_REPORT);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${driftFingerprint(drift)}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.ok(text.startsWith('bot: '), text);
        assert.match(text, /state=clean/);
        assert.equal(text.includes('resolved'), false);
        assert.equal(text.includes('google_kms_crypto_key'), false);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${cleanFingerprint()}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('adding a root while clean keeps the clean fingerprint and posts nothing', async () => {
  const fixture = makeFixture(undefined, {
    'a.txt': cleanReport(ROOT),
    'b.txt': cleanReport(OTHER_ROOT),
  });
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: multiArgs(fixture, [
            { root: ROOT, file: 'a.txt' },
            { root: OTHER_ROOT, file: 'b.txt' },
          ]),
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 0);
        assert.equal(result.output, 'post=false\n');
        assert.equal(existsSync(fixture.marker), false);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('removing a drifting root posts a neutral clean message without resolved', async () => {
  const previous = reportFingerprints([
    reportFingerprint({
      root: ROOT,
      state: 'drift',
      changes: [{ address: 'google_kms_crypto_key.state', actions: ['update'] }],
    }),
    reportFingerprint({ root: OTHER_ROOT, state: 'clean' }),
  ]);
  const fixture = makeFixture(undefined, { 'b.txt': cleanReport(OTHER_ROOT) });
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${previous}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: multiArgs(fixture, [{ root: OTHER_ROOT, file: 'b.txt' }]),
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.ok(text.startsWith(`bot: ${LABEL} infra drift: state=clean`), text);
        assert.match(text, new RegExp(`^root: ${OTHER_ROOT} state=clean$`, 'm'));
        assert.equal(text.includes(`root: ${ROOT}`), false);
        assert.equal(text.includes('resolved'), false);
        assert.equal(result.output, `post=true\nfingerprint=${cleanFingerprint()}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('an unchanged unchecked root posts on every scheduled run', async () => {
  const failures = [
    {
      address: 'google_kms_crypto_key.state',
      error: 'http_403 permission=cloudkms.cryptoKeyVersions.useToDecrypt',
    },
  ];
  const fingerprint = uncheckedFingerprint({ stage: 'plan', failures });
  const fixture = makeFixture(uncheckedReport({ stage: 'plan', failures }));
  try {
    await withServer(
      {
        runs: [scheduleRun(100, { created_at: '2026-12-21T06:00:00Z' })],
        artifacts: { 100: [artifact(`infra-drift-reported-${fingerprint}`)] },
      },
      async ({ base, state }) => {
        const first = await runNotify({ base, fixture });
        assert.equal(first.code, 0, first.stderr);
        const second = await runNotify({ base, fixture });
        assert.equal(second.code, 0, second.stderr);
        assert.equal(state.slackPosts.length, 2);
        assert.match(slackText(state, 0), /state=unchecked/);
        assert.match(slackText(state, 0), /stage: plan/);
        assert.match(slackText(state), /state=unchecked/);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${fingerprint}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('unchecked and unchanged drifting roots share one message', async () => {
  const failures = [
    {
      address: 'google_kms_crypto_key.state',
      error: 'http_403 permission=cloudkms.cryptoKeyVersions.useToDecrypt',
    },
  ];
  const changes = [{ address: 'google_storage_bucket.state', actions: ['create'] }];
  const previous = reportFingerprints([
    reportFingerprint({ root: ROOT, state: 'unchecked', stage: 'plan', failures }),
    reportFingerprint({
      root: OTHER_ROOT,
      state: 'drift',
      changes: [{ address: 'google_storage_bucket.state', actions: ['create'] }],
    }),
  ]);
  const fixture = makeFixture(undefined, {
    'a.txt': uncheckedReport({ root: ROOT, stage: 'plan', failures }),
    'b.txt': driftReport(changes, OTHER_ROOT),
  });
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${previous}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: multiArgs(fixture, [
            { root: ROOT, file: 'a.txt' },
            { root: OTHER_ROOT, file: 'b.txt' },
          ]),
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /root: root\/a state=unchecked/);
        assert.match(text, /root: root\/b state=drift/);
        assert.match(text, /stage: plan/);
        assert.match(text, /google_storage_bucket\.state: create/);
        assert.match(result.stdout, /"reason":"unchecked"/);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('a long message keeps states and run link first and ends with a count', async () => {
  const roots = Array.from({ length: 5 }, (_, index) => `root/${String.fromCharCode(97 + index)}`);
  const files = {};
  for (const [index, root] of roots.entries()) {
    const changes = Array.from({ length: 25 }, (_, item) => ({
      address: `cloudflare_queue.all["${'a'.repeat(400)}-${index}-${item}"]`,
      actions: ['update'],
    }));
    assert.ok(changes.every(change => change.address.length <= 512));
    files[`root-${index}.txt`] = driftReport(changes, root);
  }
  const fixture = makeFixture(undefined, files);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: multiArgs(
            fixture,
            roots.map((root, index) => ({ root, file: `root-${index}.txt` }))
          ),
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = state.slackPosts[0].text;
        assert.ok(text.length <= 40_000, `message length ${text.length}`);
        const lines = text.split('\n');
        assert.match(lines[0], /^bot: repo infra drift: state=drift$/);
        assert.equal(lines[1], 'run: https://github.com/example/repo/actions/runs/999');
        for (const root of roots) assert.ok(text.includes(`root: ${root} state=drift`));
        const firstChange = text.indexOf('cloudflare＿queue.all[');
        assert.notEqual(firstChange, -1);
        for (const root of roots) {
          assert.ok(text.indexOf(`root: ${root} state=drift`) < firstChange, root);
        }
        assert.match(text, /\.\.\. and \d+ more$/);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('unchecked report posts one unchecked state with stage and error', async () => {
  const fixture = makeFixture(
    uncheckedReport({
      stage: 'plan',
      failures: [
        {
          address: 'google_kms_crypto_key.state',
          error: 'http_403 permission=storage.buckets.get',
        },
        { error: 'plan_failed' },
      ],
    })
  );
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /state=unchecked/);
        assert.match(text, /stage: plan/);
        assert.match(
          text,
          /google_kms_crypto_key\.state: http_403 permission=storage\.buckets\.get/
        );
        assert.match(text, /error: plan_failed/);
        assert.equal(
          readFileSync(fixture.marker, 'utf8'),
          `${uncheckedFingerprint({
            stage: 'plan',
            failures: [
              {
                address: 'google_kms_crypto_key.state',
                error: 'http_403 permission=storage.buckets.get',
              },
              { error: 'plan_failed' },
            ],
          })}\n`
        );
        assertNoCanary(result, state);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('unchecked report accepts both permission error forms plan-report prints', async () => {
  const fixture = makeFixture(
    uncheckedReport({
      stage: 'plan',
      failures: [
        { address: 'google_storage_bucket.state', error: 'permission=storage.objects.list' },
        {
          address: 'google_kms_crypto_key.state',
          error: 'http_403 permission=cloudkms.cryptoKeyVersions.useToDecrypt',
        },
      ],
    })
  );
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /state=unchecked/);
        assert.match(text, /stage: plan/);
        assert.match(text, /google_storage_bucket\.state: permission=storage\.objects\.list/);
        assert.match(
          text,
          /google_kms_crypto_key\.state: http_403 permission=cloudkms\.cryptoKeyVersions\.useToDecrypt/
        );
        assert.equal(text.includes('malformed_report'), false);
        assertNoCanary(result, state);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('Monday reminder is skipped when a marker was already posted today', async () => {
  const fixture = makeFixture(CLEAN_REPORT);
  try {
    await withServer(
      {
        runs: [scheduleRun(100, { created_at: '2026-12-21T06:00:00Z' })],
        artifacts: {
          100: [
            artifact(`infra-drift-reported-${cleanFingerprint()}`, {
              created_at: '2026-12-21T06:00:00Z',
            }),
          ],
        },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture, now: '2026-12-21T12:00:00Z' });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 0);
        assert.equal(result.output, 'post=false\n');
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('Monday posts an unchanged clean result as a reminder', async () => {
  const fixture = makeFixture(CLEAN_REPORT);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture, now: '2026-12-21T06:00:00Z' });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.ok(text.startsWith('bot: '), text);
        assert.match(text, /state=clean/);
        assert.match(text, /weekly reminder/);
        assert.equal(result.output, `post=true\nfingerprint=${cleanFingerprint()}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('missing plan output posts unchecked missing_report', async () => {
  const fixture = makeFixture(undefined);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /state=unchecked/);
        assert.match(text, /stage: report/);
        assert.match(text, /error: missing_report/);
        const expected = reportFingerprints([
          reportFingerprint({
            root: ROOT,
            state: 'unchecked',
            stage: 'report',
            failures: [{ address: null, error: 'missing_report' }],
          }),
        ]);
        assert.equal(result.output, `post=true\nfingerprint=${expected}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('failed Slack post is red, writes no fingerprint, and retries the next day', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const fixture = makeFixture(driftReport(changes));
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
        slackStatus: 500,
      },
      async ({ base, state }) => {
        const failed = await runNotify({ base, fixture });
        assert.notEqual(failed.code, 0);
        assert.match(failed.stderr, /slack_post_failed/);
        assert.equal(state.slackPosts.length, 1);
        assert.equal(failed.output, '');
        assert.equal(existsSync(fixture.marker), false);

        state.slackStatus = 200;
        const retried = await runNotify({ base, fixture, now: '2026-12-23T06:00:00Z' });
        assert.equal(retried.code, 0, retried.stderr);
        assert.equal(state.slackPosts.length, 2);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${driftFingerprint(changes)}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('failed direct webhook config exits red and never posts or records a fingerprint', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  for (const value of ['', 'not-a-url', 'https://example.com/wrong-path']) {
    const fixture = makeFixture(driftReport(changes));
    try {
      await withServer(
        {
          runs: [scheduleRun(100)],
          artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
        },
        async ({ base, state }) => {
          const result = await runNotify({
            base,
            fixture,
            env: { DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL: value },
          });
          assert.notEqual(result.code, 0);
          assert.match(result.stderr, /webhook_fetch_failed/);
          assert.match(result.stderr, /webhook_unprovisioned/);
          assert.equal(state.counts.slack, 0);
          assert.equal(result.output, '');
          assert.equal(existsSync(fixture.marker), false);
        }
      );
    } finally {
      fixture.cleanup();
    }
  }
});

const STS_ARGS = fixture => [
  '--label',
  'other',
  '--sts-workload',
  'ci-infra-byok-apply',
  '--sts-secret',
  'KWF_SLACK_ALERT_WEBHOOK_URL',
  '--root',
  ROOT,
  '--report',
  fixture.report,
  '--marker',
  fixture.marker,
];

test('STS webhook source accepts a configured workload and secret', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const fixture = makeFixture(driftReport(changes));
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: STS_ARGS(fixture),
          env: { DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL: '' },
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.counts.oidc, 1);
        assert.equal(state.counts.sts, 1);
        assert.equal(state.counts.slack, 1);
        const text = slackText(state);
        assert.ok(text.startsWith('bot: other infra drift: state=drift'), text);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${driftFingerprint(changes)}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('failed STS webhook fetch exits red and never posts or records a fingerprint', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  for (const scenario of [
    { stsStatus: 401, reason: 'sts_identity_rejected' },
    {
      bundleOverrides: { missing: ['KWF_SLACK_ALERT_WEBHOOK_URL'] },
      reason: 'webhook_unprovisioned',
    },
    { oidcStatus: 500, reason: 'oidc_request_failed' },
  ]) {
    const fixture = makeFixture(driftReport(changes));
    try {
      await withServer(
        {
          runs: [scheduleRun(100)],
          artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
          ...scenario,
        },
        async ({ base, state }) => {
          const result = await runNotify({ base, fixture, args: STS_ARGS(fixture) });
          assert.notEqual(result.code, 0);
          assert.match(result.stderr, /webhook_fetch_failed/);
          assert.match(result.stderr, new RegExp(scenario.reason));
          assert.equal(state.counts.slack, 0);
          assert.equal(result.output, '');
          assert.equal(existsSync(fixture.marker), false);
        }
      );
    } finally {
      fixture.cleanup();
    }
  }
});

test('foreign artifacts and non-schedule runs are ignored when finding the previous fingerprint', async () => {
  const changes = [{ address: 'google_kms_crypto_key.state', actions: ['update'] }];
  const current = driftFingerprint(changes);
  const clean = cleanFingerprint();
  const fixture = makeFixture(driftReport(changes));
  try {
    await withServer(
      {
        runs: [
          {
            id: 300,
            event: 'pull_request',
            head_branch: 'main',
            status: 'completed',
            path: '.github/workflows/infra-apply.yml',
            created_at: '2026-12-23T06:00:00Z',
          },
          scheduleRun(301, { head_branch: 'feature/other', created_at: '2026-12-23T05:00:00Z' }),
          scheduleRun(302, { status: 'in_progress', created_at: '2026-12-23T04:00:00Z' }),
          scheduleRun(303, {
            path: '.github/workflows/other.yml',
            created_at: '2026-12-23T03:00:00Z',
          }),
          scheduleRun(304, { created_at: '2026-12-23T02:00:00Z' }),
          scheduleRun(305, { created_at: '2026-12-23T01:00:00Z' }),
          scheduleRun(100, { created_at: '2026-12-20T06:00:00Z' }),
        ],
        artifacts: {
          300: [artifact(`infra-drift-reported-${current}`)],
          301: [artifact(`infra-drift-reported-${current}`)],
          302: [artifact(`infra-drift-reported-${current}`)],
          303: [artifact(`infra-drift-reported-${current}`)],
          304: [artifact('infra-drift-reported-not-a-fingerprint')],
          305: [artifact(`infra-drift-reported-${current}`, { expired: true })],
          100: [artifact(`infra-drift-reported-${clean}`)],
        },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        assert.match(slackText(state), /state=drift/);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${current}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('Slack message lists at most 20 addresses, then a count', async () => {
  const changes = Array.from({ length: 25 }, (_, index) => ({
    address: `google_storage_bucket.bucket_${String(index).padStart(2, '0')}`,
    actions: ['update'],
  }));
  const fixture = makeFixture(driftReport(changes));
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        const text = slackText(state);
        assert.match(text, /google_storage_bucket\.bucket_00: update/);
        assert.match(text, /google_storage_bucket\.bucket_19: update/);
        assert.equal(text.includes('google_storage_bucket.bucket_20'), false);
        assert.match(text, /\.\.\. and 5 more/);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${driftFingerprint(changes)}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

function realPlanReportOutput() {
  const base = mkdtempSync(join(tmpdir(), 'drift-plan-report-'));
  const root = join(base, 'root', 'b');
  const bin = join(base, 'bin');
  const runnerTemp = join(base, 'runner');
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  writeFileSync(
    join(root, 'main.tf'),
    `provider "vercel" {}
resource "vercel_project" "app" {}
resource "vercel_project_domain" "all" {}
locals {
  id     = "prj_declared"
  domain = "docs.example.test"
}
`
  );
  const tofu = join(bin, 'tofu');
  writeFileSync(
    tofu,
    `#!/usr/bin/env bash
set -u
case "\${1:-}" in
  init) exit 0 ;;
  plan)
    cat >&2 <<'EOF'
Error: Error reading project

Could not get project team_${CANARY} prj_declared, unexpected error: unable to get project:
forbidden - Not authorized ${CANARY}

Error: Error reading project domain configuration

Could not get DNS configuration for domain docs.example.test and project prj_declared, unexpected
error: unable to get domain config: forbidden - Not authorized ${CANARY}
EOF
    exit 1
    ;;
  *) exit 97 ;;
esac
`,
    { mode: 0o755 }
  );
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: runnerTemp };
  for (const name of Object.keys(env)) {
    if (name.startsWith('TF_LOG') || name === 'TOFU_BIN') delete env[name];
  }
  const result = spawnSync(
    process.execPath,
    [PLAN_REPORT, 'plan', '--root', OTHER_ROOT, '--plan-dir', join(base, 'plan')],
    { cwd: base, encoding: 'utf8', env }
  );
  assert.equal(result.status, 1, result.stderr);
  return {
    output: result.stdout,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test('feeds real plan-report Vercel failure addresses into the notifier', async () => {
  const report = realPlanReportOutput();
  const fixture = makeFixture(report.output);
  const expected = uncheckedFingerprint({
    root: OTHER_ROOT,
    stage: 'plan',
    failures: [
      { address: 'vercel_project (prj_declared)', error: 'http_403' },
      { address: 'vercel_project_domain (docs.example.test)', error: 'http_403' },
    ],
  });
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint(OTHER_ROOT)}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: [
            '--label',
            LABEL,
            '--webhook-env',
            'DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL',
            '--root',
            OTHER_ROOT,
            '--report',
            fixture.report,
            '--marker',
            fixture.marker,
          ],
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /state=unchecked/);
        assert.match(text, /stage: plan/);
        assert.match(text, /root: root\/b/);
        assert.match(text, /vercel_project \(prj_declared\): http_403/);
        assert.match(text, /vercel_project_domain \(docs\.example\.test\): http_403/);
        assert.equal(text.includes('malformed_report'), false);
        assert.equal(text.includes(CANARY), false);
        assert.equal(result.output, `post=true\nfingerprint=${expected}\n`);
      }
    );
  } finally {
    fixture.cleanup();
    report.cleanup();
  }
});

function realPlanReportDriftedOutput() {
  const base = mkdtempSync(join(tmpdir(), 'drift-plan-report-'));
  const root = join(base, 'root', 'a');
  const bin = join(base, 'bin');
  const runnerTemp = join(base, 'runner');
  mkdirSync(root, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  writeFileSync(join(root, 'main.tf'), 'resource "terraform_data" "main" {}\n');
  const planJson = join(base, 'plan.json');
  writeFileSync(
    planJson,
    JSON.stringify({
      format_version: '1.2',
      terraform_version: '1.9.1',
      planned_values: { root_module: {} },
      resource_changes: [
        {
          address: 'terraform_data.main',
          mode: 'managed',
          type: 'terraform_data',
          name: 'main',
          change: {
            actions: ['update'],
            before: { beta: 'old', alpha: 'old' },
            after: { beta: 'new', alpha: 'new' },
            after_unknown: {},
            before_sensitive: false,
            after_sensitive: false,
          },
        },
      ],
      errored: false,
      complete: true,
    })
  );
  const tofu = join(bin, 'tofu');
  writeFileSync(
    tofu,
    `#!/usr/bin/env bash
set -u
case "\${1:-}" in
  init) exit 0 ;;
  plan)
    out=""
    for arg in "$@"; do
      case "$arg" in -out=*) out="\${arg#-out=}" ;; esac
    done
    cp "$FAKE_PLAN_JSON" "$out"
    exit 2
    ;;
  show) cat "$FAKE_PLAN_JSON" ;;
  *) exit 97 ;;
esac
`,
    { mode: 0o755 }
  );
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    RUNNER_TEMP: runnerTemp,
    FAKE_PLAN_JSON: planJson,
  };
  for (const name of Object.keys(env)) {
    if (name.startsWith('TF_LOG') || name === 'TOFU_BIN') delete env[name];
  }
  const result = spawnSync(
    process.execPath,
    [PLAN_REPORT, 'plan', '--root', ROOT, '--plan-dir', join(base, 'plan'), '--hash-attributes'],
    { cwd: base, encoding: 'utf8', env }
  );
  assert.equal(result.status, 2, result.stderr);
  return {
    output: result.stdout,
    hash: attributeNamesHash(['alpha', 'beta']),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test('real plan-report hashed attributes enter the fingerprint and never Slack', async () => {
  const report = realPlanReportDriftedOutput();
  assert.match(
    report.output,
    new RegExp(`^terraform_data\\.main: update \\[attributes=${report.hash}\\]$`, 'm')
  );
  assert.equal(report.output.includes('alpha'), false);
  assert.equal(report.output.includes('beta'), false);
  const fixture = makeFixture(report.output);
  const expected = driftFingerprint([
    { address: 'terraform_data.main', actions: ['update'], attributes: report.hash },
  ]);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /terraform_data\.main: update/);
        assert.equal(text.includes('attributes='), false);
        assert.equal(text.includes(report.hash), false);
        assert.equal(text.includes('alpha'), false);
        assert.equal(text.includes('beta'), false);
        assert.equal(result.output, `post=true\nfingerprint=${expected}\n`);
      }
    );
  } finally {
    fixture.cleanup();
    report.cleanup();
  }
});

test('attribute list and attribute hash reports share one fingerprint', async () => {
  const hash = attributeNamesHash(['alpha', 'beta']);
  const hashedFixture = makeFixture(
    driftReport([{ address: 'terraform_data.main', actions: ['update'], attributes: hash }])
  );
  const listedFixture = makeFixture(
    driftReport([{ address: 'terraform_data.main', actions: ['update'], attrs: 'beta, alpha' }])
  );
  const expected = driftFingerprint([
    { address: 'terraform_data.main', actions: ['update'], attributes: hash },
  ]);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const first = await runNotify({ base, fixture: hashedFixture });
        assert.equal(first.code, 0, first.stderr);
        assert.equal(first.output, `post=true\nfingerprint=${expected}\n`);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.equal(text.includes('attributes='), false);
        assert.equal(text.includes(hash), false);
      }
    );
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${expected}`)] },
      },
      async ({ base, state }) => {
        const second = await runNotify({ base, fixture: listedFixture });
        assert.equal(second.code, 0, second.stderr);
        assert.equal(second.output, 'post=false\n');
        assert.equal(state.slackPosts.length, 0);
      }
    );
  } finally {
    hashedFixture.cleanup();
    listedFixture.cleanup();
  }
});

test('a new attribute on an already drifting resource posts a changed alert', async () => {
  const before = [{ address: 'cloudflare_r2_bucket.main', actions: ['update'], attrs: 'labels' }];
  const after = [
    {
      address: 'cloudflare_r2_bucket.main',
      actions: ['update'],
      attrs: 'labels, public_access_prevention',
    },
  ];
  const fixture = makeFixture(driftReport(after));
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${driftFingerprint(before)}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /cloudflare_r2_bucket\.main: update/);
        assert.equal(text.includes('public_access_prevention'), false);
        assert.equal(text.includes('attributes='), false);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${driftFingerprint(after)}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('a changed failure error on an unchecked root posts a changed alert', async () => {
  const before = {
    stage: 'plan',
    failures: [
      { address: 'google_kms_crypto_key.state', error: 'http_403 permission=storage.buckets.get' },
    ],
  };
  const after = {
    stage: 'plan',
    failures: [
      { address: 'google_kms_crypto_key.state', error: 'http_403 permission=storage.objects.list' },
    ],
  };
  const fixture = makeFixture(uncheckedReport(after));
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${uncheckedFingerprint(before)}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        assert.match(
          slackText(state),
          /google_kms_crypto_key\.state: http_403 permission=storage\.objects\.list/
        );
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${uncheckedFingerprint(after)}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('an empty attempt with no reports marks every root unchecked', async () => {
  const fixture = makeFixture(undefined);
  const expected = reportFingerprints([
    reportFingerprint({
      root: ROOT,
      state: 'unchecked',
      stage: 'report',
      failures: [{ address: null, error: 'missing_report' }],
    }),
    reportFingerprint({
      root: OTHER_ROOT,
      state: 'unchecked',
      stage: 'report',
      failures: [{ address: null, error: 'missing_report' }],
    }),
  ]);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: multiArgs(fixture, [
            { root: ROOT, file: 'missing-a.txt' },
            { root: OTHER_ROOT, file: 'missing-b.txt' },
          ]),
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /state=unchecked/);
        assert.match(text, /root: root\/a state=unchecked/);
        assert.match(text, /root: root\/b state=unchecked/);
        assert.equal((text.match(/error: missing_report/g) ?? []).length, 2);
        assert.equal(result.output, `post=true\nfingerprint=${expected}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('accepts sanitizeAddress output with punctuation and escapes Slack text', async () => {
  const key = 'a,b@c=d() & <!channel> <http://evil|label> *bold* _it_ ~strike~ `code`';
  const raw = `cloudflare_queue.jobs[${JSON.stringify(key)}]`;
  const sanitized = sanitizeAddress(raw, new Set([key]));
  assert.equal(sanitized, raw);
  const fixture = makeFixture(driftReport([{ address: sanitized, actions: ['update'] }]));
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = state.slackPosts[0].text;
        assert.match(text, /state=drift/);
        assert.equal(text.includes('malformed_report'), false);
        assert.equal(
          text.includes(
            'cloudflare＿queue.jobs["a,b@c=d() &amp; &lt;!channel&gt; &lt;http://evil|label&gt; ＊bold＊ ＿it＿ ～strike～ ｀code｀"]: update'
          ),
          true,
          text
        );
        for (const char of ['<', '>', '*', '_', '~', '`']) {
          assert.equal(text.includes(char), false, `unsafe Slack character ${char} in ${text}`);
        }
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('Slack text and fingerprint artifact name never include state-only keys', async () => {
  const stateOnlyKey = 'state-only-key-7c41f';
  const changes = [
    {
      address: 'cloudflare_queue.all["<redacted>"]',
      actions: ['update'],
      attrs: `${stateOnlyKey}, name`,
    },
  ];
  const fixture = makeFixture(driftReport(changes));
  const expected = driftFingerprint(changes);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /cloudflare_queue\.all\["<redacted>"\]: update/);
        assert.equal(text.includes(stateOnlyKey), false);
        assert.equal(result.stdout.includes(stateOnlyKey), false);
        assert.equal(result.stderr.includes(stateOnlyKey), false);
        assert.equal(result.output.includes(stateOnlyKey), false);
        assert.equal(`infra-drift-reported-${expected}`.includes(stateOnlyKey), false);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${expected}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('malformed report with a canary never leaks it', async () => {
  const fixture = makeFixture(`root: ${ROOT}\nstate: drift\nbefore: ${CANARY}\n`);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({ base, fixture });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.match(text, /state=unchecked/);
        assert.match(text, /malformed_report/);
        assertNoCanary(result, state);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('clean and drift reports require counts, changes, zero clean counts, and the expected root', async () => {
  const cases = [
    { name: 'clean without counts', text: `root: ${ROOT}\nstate: clean\n` },
    {
      name: 'drift without counts',
      text: `root: ${ROOT}\nstate: drift\ngoogle_kms_crypto_key.state: update\n`,
    },
    {
      name: 'drift without changes',
      text: `root: ${ROOT}\nstate: drift\ncounts: import=0 create=1 update=0 delete=0 replace=0 forget=0 move=0\n`,
    },
    {
      name: 'clean with nonzero counts',
      text: `root: ${ROOT}\nstate: clean\ncounts: import=0 create=1 update=0 delete=0 replace=0 forget=0 move=0\n`,
    },
    {
      name: 'root mismatch',
      text: `root: ${OTHER_ROOT}\nstate: clean\ncounts: import=0 create=0 update=0 delete=0 replace=0 forget=0 move=0\n`,
    },
    {
      name: 'counts missing category',
      text: `root: ${ROOT}\nstate: drift\ncounts: create=0 update=1 delete=0 replace=0 forget=0 move=0\nfoo: update\n`,
    },
    {
      name: 'counts unknown category',
      text: `root: ${ROOT}\nstate: drift\ncounts: import=0 create=0 update=1 delete=0 replace=0 forget=0 move=0 extra=1\nfoo: update\n`,
    },
    {
      name: 'counts disagree with change lines',
      text: `root: ${ROOT}\nstate: drift\ncounts: import=0 create=0 update=2 delete=0 replace=0 forget=0 move=0\nfoo: update\n`,
    },
  ];
  for (const { name, text } of cases) {
    const fixture = makeFixture(text);
    try {
      await withServer(
        {
          runs: [scheduleRun(100)],
          artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
        },
        async ({ base, state }) => {
          const result = await runNotify({ base, fixture });
          assert.equal(result.code, 0, `${name}: ${result.stderr}`);
          assert.equal(state.slackPosts.length, 1, name);
          const body = slackText(state);
          assert.match(body, /state=unchecked/, name);
          assert.match(body, /stage: report/, name);
          assert.match(body, /malformed_report/, name);
          assert.equal(body.includes('state=clean'), false, name);
          assert.equal(body.includes('state=drift'), false, name);
        }
      );
    } finally {
      fixture.cleanup();
    }
  }
});

function multiArgs(fixture, roots) {
  const args = ['--label', LABEL, '--webhook-env', 'DEPLOY_NOTIFY_SLACK_WEBHOOK_CI_URL'];
  for (const { root, file } of roots) args.push('--root', root, '--report', fixture.file(file));
  args.push('--marker', fixture.marker);
  return args;
}

test('one root clean and one drifting posts one message with both root states', async () => {
  const changes = [{ address: 'vercel_project.app', actions: ['update'] }];
  const fixture = makeFixture(undefined, {
    'a.txt': cleanReport(ROOT),
    'b.txt': driftReport(changes, OTHER_ROOT),
  });
  const reports = [
    reportFingerprint({ root: ROOT, state: 'clean' }),
    reportFingerprint({
      root: OTHER_ROOT,
      state: 'drift',
      changes: [{ address: 'vercel_project.app', actions: ['update'] }],
    }),
  ];
  const expected = reportFingerprints(reports);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${reportFingerprints([reports[0]])}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: multiArgs(fixture, [
            { root: ROOT, file: 'a.txt' },
            { root: OTHER_ROOT, file: 'b.txt' },
          ]),
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.ok(text.startsWith(`bot: ${LABEL} infra drift: state=drift`), text);
        assert.match(text, /root: root\/a state=clean/);
        assert.match(text, /root: root\/b state=drift/);
        assert.match(text, /vercel_project\.app: update/);
        assert.equal(result.output, `post=true\nfingerprint=${expected}\n`);
        assert.equal(readFileSync(fixture.marker, 'utf8'), `${expected}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('one root unchecked and one clean posts one message with the unchecked failure', async () => {
  const failures = [
    {
      address: 'google_kms_crypto_key.state',
      error: 'http_403 permission=cloudkms.cryptoKeyVersions.useToDecrypt',
    },
    { error: 'plan_failed' },
  ];
  const fixture = makeFixture(undefined, {
    'a.txt': uncheckedReport({ root: ROOT, stage: 'plan', failures }),
    'b.txt': cleanReport(OTHER_ROOT),
  });
  const expected = reportFingerprints([
    reportFingerprint({ root: ROOT, state: 'unchecked', stage: 'plan', failures }),
    reportFingerprint({ root: OTHER_ROOT, state: 'clean' }),
  ]);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: {
          100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)],
        },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: multiArgs(fixture, [
            { root: ROOT, file: 'a.txt' },
            { root: OTHER_ROOT, file: 'b.txt' },
          ]),
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.ok(text.startsWith(`bot: ${LABEL} infra drift: state=unchecked`), text);
        assert.match(text, /root: root\/a state=unchecked/);
        assert.match(text, /root: root\/b state=clean/);
        assert.match(text, /stage: plan/);
        assert.match(
          text,
          /google_kms_crypto_key\.state: http_403 permission=cloudkms\.cryptoKeyVersions\.useToDecrypt/
        );
        assert.match(text, /error: plan_failed/);
        assert.equal(result.output, `post=true\nfingerprint=${expected}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('a missing root report counts as unchecked while the other root is reported', async () => {
  const fixture = makeFixture(undefined, {
    'b.txt': cleanReport(OTHER_ROOT),
  });
  const expected = reportFingerprints([
    reportFingerprint({
      root: ROOT,
      state: 'unchecked',
      stage: 'report',
      failures: [{ address: null, error: 'missing_report' }],
    }),
    reportFingerprint({ root: OTHER_ROOT, state: 'clean' }),
  ]);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const result = await runNotify({
          base,
          fixture,
          args: multiArgs(fixture, [
            { root: ROOT, file: 'missing-a.txt' },
            { root: OTHER_ROOT, file: 'b.txt' },
          ]),
        });
        assert.equal(result.code, 0, result.stderr);
        assert.equal(state.slackPosts.length, 1);
        const text = slackText(state);
        assert.ok(text.startsWith(`bot: ${LABEL} infra drift: state=unchecked`), text);
        assert.match(text, /root: root\/a state=unchecked/);
        assert.match(text, /root: root\/b state=clean/);
        assert.match(text, /stage: report/);
        assert.match(text, /error: missing_report/);
        assert.equal(result.output, `post=true\nfingerprint=${expected}\n`);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('root order never changes the fingerprint or message', async () => {
  const changes = [{ address: 'vercel_project.app', actions: ['update'] }];
  const fixture = makeFixture(undefined, {
    'a.txt': cleanReport(ROOT),
    'b.txt': driftReport(changes, OTHER_ROOT),
  });
  const argsAB = multiArgs(fixture, [
    { root: ROOT, file: 'a.txt' },
    { root: OTHER_ROOT, file: 'b.txt' },
  ]);
  const argsBA = multiArgs(fixture, [
    { root: OTHER_ROOT, file: 'b.txt' },
    { root: ROOT, file: 'a.txt' },
  ]);
  try {
    await withServer(
      {
        runs: [scheduleRun(100)],
        artifacts: { 100: [artifact(`infra-drift-reported-${cleanFingerprint()}`)] },
      },
      async ({ base, state }) => {
        const first = await runNotify({ base, fixture, args: argsAB });
        assert.equal(first.code, 0, first.stderr);
        const firstDiff = /fingerprint=([0-9a-f]{64})/.exec(first.output)?.[1];
        assert.ok(firstDiff);
        const message = slackText(state);
        const marker = readFileSync(fixture.marker, 'utf8');
        const second = await runNotify({ base, fixture, args: argsBA });
        assert.equal(second.code, 0, second.stderr);
        const secondDiff = /fingerprint=([0-9a-f]{64})/.exec(second.output)?.[1];
        assert.equal(secondDiff, firstDiff);
        assert.equal(readFileSync(fixture.marker, 'utf8'), marker);
        assert.equal(slackText(state, 1), message);
        assert.equal(
          message.indexOf(`root: ${ROOT} state=clean`) <
            message.indexOf(`root: ${OTHER_ROOT} state=drift`),
          true
        );
        // The reversed order still matches the stored fingerprint and skips Slack.
        state.artifacts[101] = [artifact(`infra-drift-reported-${firstDiff}`)];
        state.runs.push(scheduleRun(101, { created_at: '2026-12-23T06:00:00Z' }));
        const third = await runNotify({ base, fixture, args: argsBA });
        assert.equal(third.code, 0, third.stderr);
        assert.equal(third.output.split('\n').filter(Boolean).at(-1), 'post=false');
        assert.equal(state.slackPosts.length, 2);
      }
    );
  } finally {
    fixture.cleanup();
  }
});

test('oversized response bodies are cancelled at the byte cap', async () => {
  let cancelled = false;
  let pulls = 0;
  const stream = new ReadableStream({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(32 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const result = await readLimitedBody(stream, 65536);
  assert.equal(result.body, null);
  assert.equal(result.tooLarge, true);
  assert.equal(result.failed, false);
  assert.equal(cancelled, true);
  assert.ok(pulls < 10, `pulled ${pulls} chunks`);
});
