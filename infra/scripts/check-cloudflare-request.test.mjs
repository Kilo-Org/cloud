import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  checkCloudflareRequest,
  parseStrictJson,
  POLICY_PATH,
  REQUEST_PATH,
  validatePolicy,
} from './check-cloudflare-request.mjs';

const script = fileURLToPath(new URL('./check-cloudflare-request.mjs', import.meta.url));
const realPolicy = JSON.parse(
  readFileSync(new URL('../change-policy.json', import.meta.url), 'utf8')
);

const policyWith = enabledArea =>
  structuredClone({
    ...realPolicy,
    areas: { ...realPolicy.areas, ...enabledArea },
  });

const d1Policy = policyWith({
  d1: {
    enabled: true,
    attributes: realPolicy.areas.d1.attributes,
    resources: {
      'approved-replica-pilot': {
        type: 'cloudflare_d1_database',
        address: 'cloudflare_d1_database.all["demo_pilot_db"]',
        identity: {
          id: '00000000-0000-4000-8000-000000000001',
          account_id: '11111111111111111111111111111111',
          name: 'demo-pilot-db',
        },
      },
    },
  },
});

const queuePolicy = policyWith({
  queue: {
    enabled: true,
    attributes: realPolicy.areas.queue.attributes,
    resources: {
      'long-retention': {
        type: 'cloudflare_queue',
        address: 'cloudflare_queue.all["demo-pilot-queue"]',
        identity: {
          queue_name: 'demo-pilot-queue',
          account_id: '11111111111111111111111111111111',
        },
      },
    },
  },
});

const d1Request = {
  resource: 'approved-replica-pilot',
  attribute: 'read_replication.mode',
  from: 'disabled',
  to: 'auto',
};

const retentionRequest = {
  resource: 'long-retention',
  attribute: 'settings.message_retention_period',
  from: 345600,
  to: 1209600,
};

const delayRequest = {
  resource: 'long-retention',
  attribute: 'settings.delivery_delay',
  from: 0,
  to: 60,
};

const requestText = value => JSON.stringify(value);
const admit = ({ base = null, head = null, changedPaths = [REQUEST_PATH], policy = d1Policy }) =>
  checkCloudflareRequest({
    base: base === null ? null : Buffer.from(base),
    head: head === null ? null : Buffer.from(head),
    changedPaths,
    policy,
  });

test('the repository policy is valid, empty and covers D1 and Queue only', () => {
  assert.deepEqual(validatePolicy(realPolicy), { ok: true });
  assert.deepEqual(Object.keys(realPolicy.areas).sort(), ['d1', 'queue']);
  for (const name of ['d1', 'queue']) {
    assert.equal(realPolicy.areas[name].enabled, false);
    assert.deepEqual(realPolicy.areas[name].resources, {});
  }
});

test('absent and empty request files pass and every real request is refused as not switched on', () => {
  assert.equal(admit({ policy: realPolicy }).ok, true);
  assert.equal(admit({ base: '', head: ' \n', policy: realPolicy }).ok, true);
  assert.equal(admit({ base: '{}', head: null, policy: realPolicy }).ok, true);
  for (const [request, area] of [
    [d1Request, 'd1'],
    [retentionRequest, 'queue'],
  ]) {
    const result = admit({ head: requestText(request), policy: realPolicy });
    assert.equal(result.ok, false);
    assert.match(result.error, new RegExp(`${area} is not switched on yet`));
  }
});

test('admits D1 and Queue requests with exact types, bounds and increase-only retention', () => {
  const d1 = admit({ head: requestText(d1Request) });
  assert.equal(d1.ok, true, d1.error);
  assert.match(d1.summary, /approved-replica-pilot read_replication\.mode "disabled" -> "auto"/);

  assert.equal(admit({ head: requestText(retentionRequest), policy: queuePolicy }).ok, true);
  const delay = admit({ head: requestText(delayRequest), policy: queuePolicy });
  assert.equal(delay.ok, true, delay.error);

  const refusals = [
    [{ ...retentionRequest, from: 1209600, to: 345600 }, queuePolicy, /must increase/],
    [{ ...retentionRequest, to: retentionRequest.from }, queuePolicy, /must change/],
    [{ ...retentionRequest, from: 59, to: 1209600 }, queuePolicy, /outside the allowed range/],
    [{ ...retentionRequest, from: '345600', to: 1209600 }, queuePolicy, /whole numbers/],
    [{ ...delayRequest, to: 86401 }, queuePolicy, /outside the allowed range/],
    [{ ...d1Request, to: 'replica' }, d1Policy, /not allowed/],
    [{ ...d1Request, from: 'auto', to: 'auto' }, d1Policy, /must change/],
    [{ ...d1Request, extra: true }, d1Policy, /exactly resource, attribute, from and to/],
    [
      { resource: 'approved-replica-pilot', attribute: 'read_replication.mode' },
      d1Policy,
      /exactly/,
    ],
    [{ ...d1Request, resource: 'bad_alias' }, d1Policy, /alias is invalid/],
    [{ ...d1Request, attribute: 'unknown.attr' }, d1Policy, /not in the change policy/],
    [{ ...d1Request, resource: 'long-retention' }, d1Policy, /not approved/],
  ];
  for (const [request, policy, pattern] of refusals) {
    const result = admit({ head: requestText(request), policy });
    assert.equal(result.ok, false, JSON.stringify(request));
    assert.match(result.error, pattern);
  }
});

test('strict JSON rejects escaped duplicates, controls and unsafe integers', () => {
  const escapedDuplicate =
    '{"resource":"approved-replica-pilot","\\u0072esource":"approved-replica-pilot","attribute":"read_replication.mode","from":"disabled","to":"auto"}';
  assert.match(admit({ head: escapedDuplicate }).error, /duplicate key/);

  const escapedControl =
    '{"resource":"approved-replica-pilot","attribute":"read_replication.mode","from":"disabled","to":"auto\\u0007"}';
  assert.match(admit({ head: escapedControl }).error, /control character/);

  const unsafe =
    '{"resource":"long-retention","attribute":"settings.delivery_delay","from":0,"to":9007199254740992}';
  assert.match(admit({ head: unsafe, policy: queuePolicy }).error, /not a safe integer/);
  assert.match(parseStrictJson('{"a":1.5}').error, /not a safe integer/);
  assert.match(parseStrictJson('{"a\\bb":1}').error, /control character/);
  assert.match(parseStrictJson('{"long":1}', { maxStringLength: 3 }).error, /too long/);
  assert.equal(parseStrictJson('{"a":1,"a":2}').ok, false);
  assert.equal(parseStrictJson('{"a":"\\t"}').ok, false);
  assert.equal(parseStrictJson('01').ok, false);
});

test('a UTF-8 byte order mark is refused', () => {
  const bomRequest = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(requestText(d1Request)),
  ]);
  const result = checkCloudflareRequest({
    base: null,
    head: bomRequest,
    changedPaths: [REQUEST_PATH],
    policy: d1Policy,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /Invalid JSON/);
});

test('a raw U+007F DEL character is refused', () => {
  const rawDel = `{"resource":"approved-replica-pilot","attribute":"read_replication.mode","from":"disabled","to":"auto\u007f"}`;
  const result = admit({ head: rawDel });
  assert.equal(result.ok, false);
  assert.match(result.error, /control character/);
});

test('bounds reject oversized and deeply nested requests before they can be parsed', () => {
  const padded = `${' '.repeat(5000)}${requestText(d1Request)}`;
  const oversized = admit({ head: padded });
  assert.equal(oversized.ok, false);
  assert.match(oversized.error, /too large/);

  const deep = parseStrictJson('[[[[[[["x"]]]]]]]', { maxDepth: 4 });
  assert.equal(deep.ok, false);
  assert.match(deep.error, /deeply nested/);

  const deepRequest =
    '{"resource":"approved-replica-pilot","attribute":"read_replication.mode","from":"disabled","to":[[[[[[[["auto"]]]]]]]]}';
  assert.match(admit({ head: deepRequest }).error, /deeply nested/);
  assert.equal(parseStrictJson(`"${'x'.repeat(20)}"`, { maxStringLength: 10 }).ok, false);
});

test('a request must be the only changed file and a second pending request is refused', () => {
  const mixed = admit({
    head: requestText(d1Request),
    changedPaths: [REQUEST_PATH, 'infra/.terraform.lock.hcl'],
  });
  assert.equal(mixed.ok, false);
  assert.match(mixed.error, /only changed file/);

  const second = admit({
    base: requestText({ ...d1Request, resource: 'approved-replica-pilot' }),
    head: requestText({ ...d1Request, from: 'auto', to: 'disabled' }),
  });
  assert.equal(second.ok, false);
  assert.match(second.error, /already pending/);

  const unchanged = admit({ base: requestText(d1Request), head: requestText(d1Request) });
  assert.equal(unchanged.ok, true);
  assert.match(unchanged.summary, /unchanged/);

  const removed = admit({ base: requestText(d1Request), head: null });
  assert.equal(removed.ok, true);
  assert.match(removed.summary, /No Cloudflare change request is pending/);
});

test('admission errors never quote request content', () => {
  const sentinel = 'sentinel-secret-value';
  const result = admit({
    head: requestText({ ...d1Request, [`${sentinel}-key`]: sentinel }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.includes(sentinel), false);
});

const git = (repo, args, input) =>
  spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', input });

const freshRepo = () => {
  const repo = mkdtempSync(join(tmpdir(), 'cf-request-'));
  assert.equal(git(repo, ['init', '-q']).status, 0);
  assert.equal(git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/main']).status, 0);
  assert.equal(git(repo, ['config', 'user.name', 'Test']).status, 0);
  assert.equal(git(repo, ['config', 'user.email', 'test@example.com']).status, 0);
  return repo;
};

const writeFiles = (repo, files) => {
  for (const [path, content] of Object.entries(files)) {
    const full = join(repo, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
};

const commitAll = (repo, message) => {
  assert.equal(git(repo, ['add', '-A']).status, 0);
  assert.equal(git(repo, ['commit', '-q', '-m', message]).status, 0);
  return git(repo, ['rev-parse', 'HEAD']).stdout.trim();
};

const runCli = (repo, base, head, extra = []) =>
  spawnSync(
    process.execPath,
    [script, '--repo', repo, '--base', base, '--head', head, '--trusted-rev', base, ...extra],
    { encoding: 'utf8' }
  );

const addHeadTreeEntry = (repo, base, path, mode, buffer) => {
  const hash = spawnSync('git', ['-C', repo, 'hash-object', '-w', '--stdin'], {
    input: buffer,
    encoding: 'utf8',
  });
  assert.equal(hash.status, 0, hash.stderr);
  const blob = hash.stdout.trim();
  assert.equal(git(repo, ['read-tree', base]).status, 0);
  assert.equal(
    git(repo, ['update-index', '--add', '--cacheinfo', `${mode},${blob},${path}`]).status,
    0
  );
  const tree = git(repo, ['write-tree']).stdout.trim();
  const commit = spawnSync('git', ['-C', repo, 'commit-tree', tree, '-p', base, '-m', 'head'], {
    encoding: 'utf8',
  });
  assert.equal(commit.status, 0, commit.stderr);
  return commit.stdout.trim();
};

test('CLI admits a fork-independent request from exact Git blobs and rejects mixed changes', () => {
  const repo = freshRepo();
  try {
    writeFiles(repo, {
      [POLICY_PATH]: JSON.stringify(d1Policy),
      'infra/.terraform.lock.hcl': 'version = 1\n',
    });
    const base = commitAll(repo, 'base');
    const absent = runCli(repo, base, base);
    assert.equal(absent.status, 0, absent.stderr);
    assert.match(absent.stdout, /No Cloudflare change request/);

    writeFiles(repo, { [REQUEST_PATH]: JSON.stringify(d1Request) });
    const head = commitAll(repo, 'request');
    const accepted = runCli(repo, base, head);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.match(accepted.stdout, /Cloudflare change request admitted/);

    // The trusted policy is the base revision, not anything the PR adds to it.
    writeFiles(repo, {
      'infra/.terraform.lock.hcl': 'version = 2\n',
      [POLICY_PATH]: JSON.stringify(realPolicy),
    });
    const mixed = commitAll(repo, 'mixed');
    const mixedResult = runCli(repo, base, mixed);
    assert.equal(mixedResult.status, 1);
    assert.match(mixedResult.stderr, /only changed file/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('CLI rejects symlink, invalid UTF-8, extra files and a second pending request', () => {
  const repo = freshRepo();
  try {
    writeFiles(repo, { [POLICY_PATH]: JSON.stringify(d1Policy) });
    const base = commitAll(repo, 'base');

    const symlinkHead = addHeadTreeEntry(
      repo,
      base,
      REQUEST_PATH,
      120000,
      JSON.stringify(d1Request)
    );
    const symlink = runCli(repo, base, symlinkHead);
    assert.equal(symlink.status, 1);
    assert.match(symlink.stderr, /regular Git blob/);

    const invalidUtf8 = Buffer.concat([
      Buffer.from(
        '{"resource":"approved-replica-pilot","attribute":"read_replication.mode","from":"disabled","to":"'
      ),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    const invalidHead = addHeadTreeEntry(repo, base, REQUEST_PATH, 100644, invalidUtf8);
    const invalid = runCli(repo, base, invalidHead);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /valid UTF-8/);

    writeFiles(repo, {
      [REQUEST_PATH]: JSON.stringify(d1Request),
      'infra/other.txt': 'x\n',
    });
    const extraHead = commitAll(repo, 'extra');
    const extra = runCli(repo, base, extraHead);
    assert.equal(extra.status, 1);
    assert.match(extra.stderr, /only changed file/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('CLI trusts the base policy and refuses a second pending request', () => {
  const repo = freshRepo();
  try {
    writeFiles(repo, { [POLICY_PATH]: JSON.stringify(realPolicy) });
    const disabledBase = commitAll(repo, 'base');
    writeFiles(repo, { [REQUEST_PATH]: JSON.stringify(d1Request) });
    const requestHead = commitAll(repo, 'request');
    const refused = runCli(repo, disabledBase, requestHead);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /d1 is not switched on yet/);

    // A second repository holds one pending request on its base.
    const repo2 = freshRepo();
    try {
      writeFiles(repo2, {
        [POLICY_PATH]: JSON.stringify(d1Policy),
        [REQUEST_PATH]: JSON.stringify(d1Request),
      });
      const pending = commitAll(repo2, 'pending');
      writeFiles(repo2, {
        [REQUEST_PATH]: JSON.stringify({ ...d1Request, from: 'auto', to: 'disabled' }),
      });
      const second = commitAll(repo2, 'second');
      const result = runCli(repo2, pending, second);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /already pending/);
      const removed = runCli(repo2, pending, pending);
      assert.equal(removed.status, 0, removed.stderr);
      assert.match(removed.stdout, /unchanged/);
    } finally {
      rmSync(repo2, { recursive: true, force: true });
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

const workflow = readFileSync(
  new URL('../../.github/workflows/infra-plan.yml', import.meta.url),
  'utf8'
);
const stepScript = (() => {
  const marker = '      - name: Check Cloudflare change request\n';
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1);
  const tail = workflow.slice(start + marker.length);
  const runMarker = '        run: |\n';
  const runStart = tail.indexOf(runMarker);
  assert.notEqual(runStart, -1);
  const body = tail.slice(runStart + runMarker.length);
  const next = body.search(/\n      - name: /);
  const raw = next === -1 ? body : body.slice(0, next);
  return raw.replace(/^          /gm, '');
})();

const runWorkflowStep = (repo, headSha) => {
  const runnerTemp = mkdtempSync(join(tmpdir(), 'cf-step-'));
  const summaryPath = join(runnerTemp, 'summary.md');
  writeFileSync(summaryPath, '');
  try {
    const result = spawnSync('bash', ['-c', stepScript], {
      cwd: repo,
      encoding: 'utf8',
      env: {
        ...process.env,
        HEAD_SHA: headSha,
        RUNNER_TEMP: runnerTemp,
        GITHUB_STEP_SUMMARY: summaryPath,
        GITHUB_WORKSPACE: repo,
      },
    });
    return { ...result, summary: readFileSync(summaryPath, 'utf8') };
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true });
  }
};

const scriptSource = readFileSync(
  new URL('./check-cloudflare-request.mjs', import.meta.url),
  'utf8'
);
const commitFiles = (repo, files, message) => {
  writeFiles(repo, files);
  return commitAll(repo, message);
};
const baseFiles = extra => ({
  [POLICY_PATH]: JSON.stringify(d1Policy),
  'infra/scripts/check-cloudflare-request.mjs': scriptSource,
  'infra/other.txt': 'base\n',
  ...extra,
});

test('workflow compares current main with the merge result when main moved on', () => {
  const repo = freshRepo();
  try {
    commitFiles(repo, baseFiles(), 'base');
    assert.equal(git(repo, ['checkout', '-q', '-b', 'pr']).status, 0);
    const headBranch = commitFiles(repo, { [REQUEST_PATH]: JSON.stringify(d1Request) }, 'request');
    assert.equal(git(repo, ['checkout', '-q', 'main']).status, 0);
    const main = commitFiles(repo, { 'infra/other.txt': 'main moved on\n' }, 'main moved');
    const merge = git(repo, ['merge', '--no-ff', '--no-edit', '-m', 'merge pr', 'pr']);
    assert.equal(merge.status, 0, merge.stderr);
    assert.equal(git(repo, ['rev-parse', 'HEAD^1']).stdout.trim(), main);
    assert.equal(git(repo, ['rev-parse', 'HEAD^2']).stdout.trim(), headBranch);

    const result = runWorkflowStep(repo, headBranch);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.summary, /Cloudflare change request admitted/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('workflow keeps main-pending request unchanged for an older unrelated branch', () => {
  const repo = freshRepo();
  try {
    commitFiles(repo, baseFiles(), 'base');
    assert.equal(git(repo, ['checkout', '-q', '-b', 'old-branch']).status, 0);
    const branch = commitFiles(repo, { 'infra/other.txt': 'branch change\n' }, 'branch change');
    assert.equal(git(repo, ['checkout', '-q', 'main']).status, 0);
    const main = commitFiles(
      repo,
      { [REQUEST_PATH]: JSON.stringify(d1Request) },
      'pending request'
    );
    const merge = git(repo, ['merge', '--no-ff', '--no-edit', '-m', 'merge old', 'old-branch']);
    assert.equal(merge.status, 0, merge.stderr);

    const result = runWorkflowStep(repo, branch);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.summary, /Cloudflare change request is unchanged/);
    assert.equal(
      git(repo, ['show', `HEAD:${REQUEST_PATH}`]).stdout,
      JSON.stringify(d1Request),
      `request stays in merge result; base main was ${main}`
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('second request from an old branch conflicts on the request file and is refused', () => {
  const repo = freshRepo();
  try {
    commitFiles(repo, baseFiles(), 'base');
    assert.equal(git(repo, ['checkout', '-q', '-b', 'old-second']).status, 0);
    const branch = commitFiles(
      repo,
      { [REQUEST_PATH]: JSON.stringify({ ...d1Request, from: 'auto', to: 'disabled' }) },
      'second request'
    );
    assert.equal(git(repo, ['checkout', '-q', 'main']).status, 0);
    commitFiles(repo, { [REQUEST_PATH]: JSON.stringify(d1Request) }, 'pending request');

    const merge = git(repo, [
      'merge',
      '--no-ff',
      '--no-edit',
      '-m',
      'merge old-second',
      'old-second',
    ]);
    assert.notEqual(merge.status, 0);
    assert.match(`${merge.stdout}${merge.stderr}`, /CONFLICT/);
    const unmerged = git(repo, ['diff', '--name-only', '--diff-filter=U'])
      .stdout.trim()
      .split('\n')
      .filter(Boolean);
    assert.deepEqual(unmerged, [REQUEST_PATH]);

    assert.equal(git(repo, ['checkout', '--theirs', '--', REQUEST_PATH]).status, 0);
    assert.equal(git(repo, ['add', REQUEST_PATH]).status, 0);
    const resolved = git(repo, ['commit', '-q', '--no-edit']);
    assert.equal(resolved.status, 0, resolved.stderr);
    const result = runWorkflowStep(repo, branch);
    assert.equal(result.status, 1);
    assert.match(`${result.stdout}${result.stderr}${result.summary}`, /already pending/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('workflow bootstrap diff compares main with the merge result too', () => {
  const repo = freshRepo();
  try {
    writeFiles(repo, {
      [POLICY_PATH]: JSON.stringify(d1Policy),
      'infra/other.txt': 'base\n',
    });
    commitAll(repo, 'base without validator');
    assert.equal(git(repo, ['checkout', '-q', '-b', 'old-bootstrap']).status, 0);
    const branch = commitFiles(repo, { 'infra/other.txt': 'branch change\n' }, 'branch change');
    assert.equal(git(repo, ['checkout', '-q', 'main']).status, 0);
    commitFiles(repo, { [REQUEST_PATH]: JSON.stringify(d1Request) }, 'pending request');
    const merge = git(repo, [
      'merge',
      '--no-ff',
      '--no-edit',
      '-m',
      'merge old-bootstrap',
      'old-bootstrap',
    ]);
    assert.equal(merge.status, 0, merge.stderr);

    const result = runWorkflowStep(repo, branch);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.summary, /validator is not on the base branch yet and no request changed/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

const commitIndex = (repo, parent, message) => {
  const tree = git(repo, ['write-tree']).stdout.trim();
  const commit = spawnSync('git', ['-C', repo, 'commit-tree', tree, '-p', parent, '-m', message], {
    encoding: 'utf8',
  });
  assert.equal(commit.status, 0, commit.stderr);
  return commit.stdout.trim();
};
const removeFromParent = (repo, parent, path) => {
  assert.equal(git(repo, ['read-tree', parent]).status, 0);
  assert.equal(git(repo, ['update-index', '--force-remove', path]).status, 0);
  return commitIndex(repo, parent, 'remove request');
};

test('removal of a malformed or symlink request on main passes, but a head request checks base', () => {
  const repo = freshRepo();
  try {
    writeFiles(repo, { [POLICY_PATH]: JSON.stringify(d1Policy) });
    const base = commitAll(repo, 'base');

    const malformedBase = addHeadTreeEntry(repo, base, REQUEST_PATH, 100644, '{not json');
    const malformedRemoved = removeFromParent(repo, malformedBase, REQUEST_PATH);
    const removedMalformed = runCli(repo, malformedBase, malformedRemoved);
    assert.equal(removedMalformed.status, 0, removedMalformed.stderr);
    assert.match(removedMalformed.stdout, /No Cloudflare change request is pending/);

    const validHead = addHeadTreeEntry(
      repo,
      malformedBase,
      REQUEST_PATH,
      100644,
      JSON.stringify(d1Request)
    );
    const strictMalformed = runCli(repo, malformedBase, validHead);
    assert.equal(strictMalformed.status, 1);
    assert.match(strictMalformed.stderr, /Invalid Cloudflare change request/);

    const symlinkBase = addHeadTreeEntry(
      repo,
      base,
      REQUEST_PATH,
      120000,
      JSON.stringify(d1Request)
    );
    const symlinkRemoved = removeFromParent(repo, symlinkBase, REQUEST_PATH);
    const removedSymlink = runCli(repo, symlinkBase, symlinkRemoved);
    assert.equal(removedSymlink.status, 0, removedSymlink.stderr);
    assert.match(removedSymlink.stdout, /No Cloudflare change request is pending/);

    const validOverSymlink = addHeadTreeEntry(
      repo,
      symlinkBase,
      REQUEST_PATH,
      100644,
      JSON.stringify(d1Request)
    );
    const strictSymlink = runCli(repo, symlinkBase, validOverSymlink);
    assert.equal(strictSymlink.status, 1);
    assert.match(strictSymlink.stderr, /regular Git blob/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
