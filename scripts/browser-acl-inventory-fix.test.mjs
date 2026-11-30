import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  auditInventory,
  encodeManifestPath,
  hasAclMarker,
  manifest,
  migration,
  readReviews,
} from './browser-acl-inventory.mjs';

const keyword = 'GR' + 'ANT';
const defaults = 'ALTER DEFAULT ' + 'PRIVILEGES';
const revocation = `${defaults} REVOKE SELECT ON TABLES FROM PUBLIC;\n`;
const roots = [];
after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const fixer = fileURLToPath(new URL('./browser-acl-inventory-fix.mjs', import.meta.url));

function createRepo(sources, rows, links = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'browser-acl-inventory-')));
  roots.push(root);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'inventory@example.com']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Inventory']);
  for (const [file, content] of Object.entries(sources)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  for (const [file, target] of Object.entries(links)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    symlinkSync(target, join(root, file));
  }
  mkdirSync(dirname(join(root, manifest)), { recursive: true });
  writeFileSync(join(root, manifest), `# Reviewed browser ACL inventory\n${rows}`);
  execFileSync('git', ['-C', root, 'add', '-A']);
  return root;
}

function run(root, args, { nodeArgs = [], env = process.env } = {}) {
  return spawnSync(process.execPath, [...nodeArgs, fixer, ...args], {
    cwd: root,
    encoding: 'utf8',
    env,
  });
}

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function commit(root) {
  execFileSync('git', [
    '-C',
    root,
    '-c',
    'core.hooksPath=/dev/null',
    'commit',
    '--no-gpg-sign',
    '-qam',
    'fixture',
  ]);
}

function assertRefused(root, reason) {
  const path = join(root, manifest);
  const before = readFileSync(path);
  const result = run(root, ['--fix']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, reason);
  assert.deepEqual(readFileSync(path), before);
}

function changeManifestAfterRead(root, next) {
  const path = join(root, manifest);
  const hook = join(root, 'switch-manifest.mjs');
  writeFileSync(
    hook,
    `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const read = fs.readFileSync;
let switched = false;
fs.readFileSync = (path, ...args) => {
  const bytes = read(path, ...args);
  if (path === ${JSON.stringify(path)} && !switched) {
    switched = true;
    fs.writeFileSync(path, ${JSON.stringify(next)});
  }
  return bytes;
};
syncBuiltinESMExports();\n`
  );
  return hook;
}

test('renews a prose-only change relative to the pinned historical version', () => {
  const source = 'services/demo/setup.sql';
  const pinned = `${keyword} SELECT ON TABLE public.accounts TO demo_reader;\n`;
  const root = createRepo({ [source]: pinned }, `${source}\t${sha256(pinned)}\tdemo_reader\n`);
  commit(root);
  writeFileSync(join(root, source), `-- Earliest documentation update.\n${pinned}`);
  commit(root);
  const content = `-- Clarify the approved access.\n${pinned}`;
  writeFileSync(join(root, source), content);

  const result = run(root, ['--fix']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readReviews(readFileSync(join(root, manifest))).get(source)?.readers, [
    'demo_reader',
  ]);
  assert.match(
    readFileSync(join(root, manifest), 'utf8'),
    new RegExp(`^${source}\\t${sha256(content)}\\tdemo_reader$`, 'm')
  );
  assert.deepEqual(auditInventory(root).missing, []);
  assert.deepEqual(auditInventory(root).stale, []);
  assert.equal(run(root, []).status, 0, 'the fixed manifest passes the check');
});

test('looks up pinned versions for multiple paths in one Git batch', () => {
  const content = `-- Old wording.\n${revocation}`;
  const files = ['one.sql', 'two.sql'];
  const sources = Object.fromEntries(files.map(file => [file, content]));
  const rows = files.map(file => `${file}\t${sha256(content)}\tnone\n`).join('');
  const root = createRepo(sources, rows);
  commit(root);
  for (const file of files) writeFileSync(join(root, file), `-- New wording.\n${revocation}`);

  const trace = join(root, 'git-trace');
  const result = run(root, ['--fix'], { env: { ...process.env, GIT_TRACE: trace } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(readFileSync(trace, 'utf8').match(/built-in: git cat-file[^\n]*/g), [
    'built-in: git cat-file --batch -Z',
  ]);
  assert.deepEqual(auditInventory(root).missing, []);
});

function assertHistoryBudget(signed) {
  const files = ['a.sql', 'b.sql', 'c.sql'];
  const version = n => `-- Documentation version ${n}.\n${revocation}`;
  const sources = Object.fromEntries(files.map(file => [file, version(101)]));
  const pinned = sha256(version(1));
  const rows = files.map(file => `${file}\t${pinned}\tnone\n`).join('');
  const root = createRepo(sources, rows);
  const history = [];
  for (let n = 1; n <= (signed ? 99 : 100); n++) {
    history.push(
      `commit refs/heads/history\ncommitter Fixture <fixture@example.com> ${n} +0000\ndata 7\nfixture\n`
    );
    for (const file of files) {
      const sql = version(n);
      history.push(`M 100644 inline ${file}\ndata ${Buffer.byteLength(sql)}\n${sql}\n`);
    }
    history.push('\n');
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: root, input: history.join('') });
  execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/history'], { cwd: root });
  if (signed) {
    for (const file of files) writeFileSync(join(root, file), version(100));
    execFileSync('git', ['add', '--', ...files], { cwd: root });
    const key = join(root, '.git', 'fixture-signing-key');
    const allowed = join(root, '.git', 'allowed-signers');
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    writeFileSync(allowed, `inventory@example.com ${readFileSync(`${key}.pub`, 'utf8')}`);
    for (const [name, value] of [
      ['gpg.format', 'ssh'],
      ['gpg.ssh.allowedSignersFile', allowed],
      ['user.signingkey', key],
      ['log.showSignature', 'true'],
    ]) {
      execFileSync('git', ['config', '--local', name, value], { cwd: root });
    }
    const args = ['-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-S', '-m', 'signed fixture'];
    execFileSync('git', args, { cwd: root });
    const rawLog = execFileSync('git', ['log', '-1', '--format=%H'], {
      cwd: root,
      encoding: 'utf8',
    });
    assert(
      rawLog.trim().includes('\n'),
      'Git really emits signature output in addition to the hash'
    );
    for (const file of files) writeFileSync(join(root, file), version(101));
  }

  const result = run(root, ['--fix']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /NEEDS REVIEW: c\.sql \(git history budget exhausted\)/);
  const reviews = readReviews(readFileSync(join(root, manifest)));
  assert.equal(reviews.get('a.sql')?.sha256, sha256(version(101)));
  assert.equal(reviews.get('b.sql')?.sha256, sha256(version(101)));
  assert.equal(reviews.get('c.sql')?.sha256, pinned);
}

test('limits historical blob lookups across all changed paths', () => {
  assertHistoryBudget(false);
});

test('preserves the history budget with log.showSignature enabled', () => {
  assertHistoryBudget(true);
});

test('times out a slow history walk and leaves the row unchanged', () => {
  const file = 'slow.sql';
  const root = createRepo({ [file]: revocation }, `${file}\t${sha256(revocation)}\tnone\n`);
  commit(root);
  writeFileSync(join(root, file), `-- New wording.\n${revocation}`);
  const ref = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const hook = join(root, 'slow-history.mjs');
  const delayed = `setTimeout(() => process.stdout.write(${JSON.stringify(ref)}), 4000)`;
  writeFileSync(
    hook,
    `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
for (const method of ['spawnSync', 'execFileSync']) {
  const execute = child[method];
  child[method] = (command, args, options) =>
    command === 'git' && args.includes('--format=%H')
      ? execute(process.execPath, ['-e', ${JSON.stringify(delayed)}], options)
      : execute(command, args, options);
}
syncBuiltinESMExports();\n`
  );

  const before = readFileSync(join(root, manifest));
  const result = run(root, ['--fix'], { nodeArgs: ['--import', hook] });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /NEEDS REVIEW: slow\.sql \(git history budget exhausted\)/);
  assert.deepEqual(readFileSync(join(root, manifest)), before);
});

test('a reviewed source adding a reader stays rejected after fixing', () => {
  const source = 'services/demo/setup.sql';
  const pinned = `${keyword} SELECT ON TABLE public.accounts TO demo_reader;\n`;
  const root = createRepo({ [source]: pinned }, `${source}\t${sha256(pinned)}\tdemo_reader\n`);
  commit(root);
  writeFileSync(
    join(root, source),
    `${pinned}${keyword} SELECT ON TABLE public.accounts TO another_reader;\n`
  );

  assertRefused(
    root,
    /NEEDS REVIEW: services\/demo\/setup\.sql \(database access statements changed\)/
  );
  assert.match(auditInventory(root).missing[0], /changed ACL source/);
});

test('a pinned source absent from git history cannot renew a fingerprint', () => {
  const source = 'services/demo/setup.sql';
  const root = createRepo({ [source]: revocation }, `${source}\t${'0'.repeat(64)}\tnone\n`);
  commit(root);
  assertRefused(
    root,
    /NEEDS REVIEW: services\/demo\/setup\.sql \(pinned source not found in git history\)/
  );
});

test('a recognized new version cannot renew a fingerprint pinned to unrecognized syntax', () => {
  const source = 'services/demo/setup.sql';
  const pinned = `-- prose with ${keyword}\n${revocation}`;
  const root = createRepo({ [source]: pinned }, `${source}\t${sha256(pinned)}\tnone\n`);
  commit(root);
  writeFileSync(join(root, source), revocation);
  assertRefused(
    root,
    /NEEDS REVIEW: services\/demo\/setup\.sql \(unrecognized pinned ACL source syntax\)/
  );
});

test('appends a none row for a new access-free file', () => {
  const source = 'services/demo/remove-default-access.sql';
  const root = createRepo({ [source]: revocation }, '');

  const result = run(root, ['--fix']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readReviews(readFileSync(join(root, manifest))).get(source)?.readers, []);
  assert.deepEqual(auditInventory(root).missing, []);
  assert.equal(run(root, []).status, 0, 'the appended row passes the check');
});

test('reports NEEDS REVIEW for a new file that holds a database access statement', () => {
  const sqlFile = 'services/demo/setup.sql';
  const root = createRepo(
    {
      [sqlFile]: `${keyword} SELECT ON TABLE public.accounts TO demo_reader;\n`,
      'services/demo/remove-default-access.sql': revocation,
    },
    ''
  );

  const result = run(root, ['--fix']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`NEEDS REVIEW: ${sqlFile}`));
  const reviews = readReviews(readFileSync(join(root, manifest)));
  assert.equal(reviews.has(sqlFile), false, 'a database access statement is never guessed');
  assert.deepEqual(reviews.get('services/demo/remove-default-access.sql')?.readers, []);
});

for (const [label, source] of [
  ['comment between tokens', `${keyword} /* role setup */ SELECT ON TABLE public.t TO r;`],
  ['dynamic SQL', `EXECUTE format('${keyword} %s', clause);`],
  ['prose marker', `Plain prose mentioning ${keyword.toLowerCase()} on its own.`],
  ['marker outside a recognized statement', `${revocation}-- mentions ${keyword}\n`],
  ['inline migration breakpoint', `${revocation}--> statement-breakpoint SELECT 1;\n`],
]) {
  test(`refuses a new source with ${label}`, () => {
    const root = createRepo({ 'source.sql': source }, '');
    assertRefused(root, /NEEDS REVIEW: source\.sql \(unrecognized ACL source syntax\)/);
  });
}

test('refuses a renewal after SQL is added after a migration breakpoint on the same line', () => {
  const file = 'source.sql';
  const root = createRepo({ [file]: revocation }, `${file}\t${sha256(revocation)}\tnone\n`);
  commit(root);
  writeFileSync(join(root, file), `${revocation}--> statement-breakpoint SELECT 1;\n`);
  assertRefused(root, /NEEDS REVIEW: source\.sql \(unrecognized ACL source syntax\)/);
});

test('keeps trailing blank lines out of the middle of an append', () => {
  const file = 'new.sql';
  const root = createRepo({ [file]: revocation }, '\n\n');
  const result = run(root, ['--fix']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(run(root, []).status, 0);
  assert.equal(
    readReviews(readFileSync(join(root, manifest))).get(file)?.sha256,
    sha256(revocation)
  );
});

test('does not write serialized output that the manifest parser rejects', () => {
  const root = createRepo({}, '');
  const path = join(root, manifest);
  const before = `deleted.sql\t${'0'.repeat(64)}\tnone\n`;
  writeFileSync(path, before);
  const result = run(root, ['--fix', '--prune']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /malformed review row/);
  assert.doesNotMatch(result.stdout, /removed row|wrote/);
  assert.equal(readFileSync(path, 'utf8'), before);
});

test('refuses to overwrite a manifest edited during the scan', () => {
  const root = createRepo({ 'new.sql': revocation }, '');
  const next = '# Concurrently edited manifest\n';
  const hook = changeManifestAfterRead(root, next);
  const result = run(root, ['--fix'], { nodeArgs: ['--import', hook] });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /changed during inventory scan/);
  assert.doesNotMatch(result.stdout, /added row|wrote/);
  assert.equal(readFileSync(join(root, manifest), 'utf8'), next);
});

test('replaces the manifest atomically rather than truncating open readers', () => {
  const root = createRepo({ 'new.sql': revocation }, '');
  const path = join(root, manifest);
  const before = readFileSync(path);
  const fd = openSync(path, 'r');
  try {
    const result = run(root, ['--fix']);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(readFileSync(fd), before);
    assert.ok(readReviews(readFileSync(path)).has('new.sql'));
  } finally {
    closeSync(fd);
  }
});

test('reports a row for a deleted file and removes it only with --prune', () => {
  const removed = 'docs/removed.md';
  const root = createRepo(
    { 'docs/keep.md': 'plain prose\n' },
    `${removed}\t${'1'.repeat(64)}\tnone\n`
  );

  const kept = run(root, ['--fix']);
  assert.equal(kept.status, 1);
  assert.match(kept.stderr, new RegExp(`DELETED: ${removed}`));
  assert.ok(
    readReviews(readFileSync(join(root, manifest))).has(removed),
    'a row survives without --prune'
  );

  const pruned = run(root, ['--fix', '--prune']);
  assert.equal(pruned.status, 0, pruned.stderr);
  assert.equal(readReviews(readFileSync(join(root, manifest))).has(removed), false);
  assert.deepEqual(auditInventory(root).stale, []);
});

test('reports and prunes an unstaged deletion of a tracked source', () => {
  const removed = 'docs/removed.sql';
  const root = createRepo({ [removed]: revocation }, `${removed}\t${sha256(revocation)}\tnone\n`);
  commit(root);
  unlinkSync(join(root, removed));
  assert.equal(
    execFileSync('git', ['ls-files', '--', removed], { cwd: root, encoding: 'utf8' }).trim(),
    removed
  );

  const kept = run(root, ['--fix']);
  assert.equal(kept.status, 1, kept.stdout + kept.stderr);
  assert.match(kept.stderr, /DELETED: docs\/removed\.sql is not in the checkout/);
  assert.ok(readReviews(readFileSync(join(root, manifest))).has(removed));

  const pruned = run(root, ['--fix', '--prune']);
  assert.equal(pruned.status, 0, pruned.stderr);
  assert.match(pruned.stdout, /removed row: docs\/removed\.sql/);
  assert.equal(readReviews(readFileSync(join(root, manifest))).has(removed), false);

  mkdirSync(join(root, removed));
  const replaced = run(root, ['--fix', '--prune']);
  assert.equal(replaced.status, 1);
  assert.match(replaced.stderr, /docs\/removed\.sql: tracked type does not match checkout/);
});

test('--prune requires --fix and does not claim to remove rows', () => {
  const root = createRepo({}, `docs/removed.md\t${'1'.repeat(64)}\tnone\n`);
  const before = readFileSync(join(root, manifest));
  const result = run(root, ['--prune']);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /--prune requires --fix/);
  assert.doesNotMatch(result.stdout, /removed row|up to date/);
  assert.deepEqual(readFileSync(join(root, manifest)), before);
});

test('refuses a staged manifest symlink without changing its target', () => {
  const target = 'packages/db/src/copy.tsv';
  const before = '# Review rows\n';
  const root = createRepo({ [target]: before, 'new.sql': revocation }, '');
  unlinkSync(join(root, manifest));
  symlinkSync('copy.tsv', join(root, manifest));
  execFileSync('git', ['-C', root, 'add', '--', manifest]);

  const result = run(root, ['--fix']);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /expected tracked regular file/);
  assert.equal(readFileSync(join(root, target), 'utf8'), before);
});

test('uses one manifest snapshot when checking fingerprints and revoked readers', () => {
  const leases = 'services/sts/sql/leases/setup.sql';
  const uts = 'services/uts/migrations/0003_access.sql';
  const readers = ['public', 'kilo_lease_replica_read', 'uts_reader'];
  const acl = `${keyword} SELECT ON TABLE public.t TO fixture_reader;\n`;
  const fixedRows = `${leases}\t${sha256(acl)}\tkilo_lease_replica_read\n${uts}\t${sha256(acl)}\tuts_reader\n`;
  const header = '# Reviewed browser ACL inventory\n';
  const before = `${header}${fixedRows}changed.sql\t${'0'.repeat(64)}\tnone\n`;
  const next = `${header}${fixedRows}changed.sql\t${sha256(acl)}\tnew_reader\n`;
  const root = createRepo(
    {
      [leases]: acl,
      [uts]: acl,
      'changed.sql': acl,
      [migration]: readers
        .map(
          reader =>
            `REVOKE ALL ON TABLE public.web_browser_authorities, public.web_browser_continuations FROM ${reader} RESTRICT;\n`
        )
        .join(''),
    },
    before.slice(header.length)
  );
  const path = join(root, manifest);
  const scripts = join(root, 'scripts');
  mkdirSync(scripts);
  for (const name of ['browser-acl-inventory.mjs', 'browser-acl-inventory.test.mjs']) {
    copyFileSync(new URL(name, import.meta.url), join(scripts, name));
  }
  const hook = changeManifestAfterRead(root, next);
  const result = spawnSync(
    process.execPath,
    ['--import', hook, join(scripts, 'browser-acl-inventory.test.mjs')],
    { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } }
  );
  assert.equal(readFileSync(path, 'utf8'), next, 'manifest changed after its first read');
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /changed\.sql: changed ACL source/);
});

test('appends a marker-bearing path percent-escaped and decodes back', () => {
  const file = `docs/brief/${'default ' + 'privileges'} explained.md`;
  const encoded = encodeManifestPath(file);
  assert.equal(hasAclMarker(Buffer.from(encoded)), false);
  const reviews = readReviews(Buffer.from(`${encoded}\t${'2'.repeat(64)}\tnone\n`));
  assert.deepEqual([...reviews.keys()], [file]);
});

for (const [file, escaped] of [
  ['#notes.sql', '%23notes.sql'],
  ['docs/with\ttab.sql', 'docs/with%09tab.sql'],
  ['docs/with\nnewline.sql', 'docs/with%0anewline.sql'],
  ['docs/with\rcarriage.sql', 'docs/with%0dcarriage.sql'],
]) {
  test(`round-trips the path ${JSON.stringify(file)} through the CLI`, () => {
    const root = createRepo({ [file]: revocation }, '');
    const fixed = run(root, ['--fix']);
    assert.equal(fixed.status, 0, fixed.stderr);
    const checked = run(root, []);
    assert.equal(checked.status, 0, checked.stderr);
    const written = readFileSync(join(root, manifest));
    assert(written.includes(`${escaped}\t`), 'the record delimiter is percent-escaped');
    const reviews = readReviews(written);
    assert.deepEqual([...reviews.keys()], [file]);
    assert.equal(reviews.get(file)?.sha256, sha256(revocation));
  });
}

test('recognizes static privilege, membership, and default access statements', () => {
  const root = createRepo(
    {
      'column.sql': `${keyword} SELECT (a), UPDATE (b) ON TABLE public.t TO r;`,
      'membership.sql': `${keyword} parent_role TO child_role WITH ADMIN OPTION;`,
      'defaults.sql': `${defaults} FOR ROLE x ${keyword} SELECT ON TABLES TO y;`,
    },
    ''
  );
  const result = run(root, ['--fix']);
  assert.equal(result.status, 1);
  for (const file of ['column', 'membership', 'defaults']) {
    assert(
      result.stderr.includes(`NEEDS REVIEW: ${file}.sql (contains a database access statement)`)
    );
  }
  assert.equal(readReviews(readFileSync(join(root, manifest))).size, 0);
});

test('gives a symlink alias its own row over the link bytes and target bytes', () => {
  const target = 'docs/target.md';
  const body = revocation;
  const root = createRepo({ [target]: body }, '', { 'docs/alias.md': 'target.md' });

  const result = run(root, ['--fix']);
  assert.equal(result.status, 0, result.stderr);
  const digest = createHash('sha256')
    .update(Buffer.from('target.md'))
    .update('\0')
    .update(Buffer.from(body))
    .digest('hex');
  assert.match(
    readFileSync(join(root, manifest), 'utf8'),
    new RegExp(`^docs/alias\\.md\\t${digest}\\tnone$`, 'm')
  );
  assert.deepEqual(auditInventory(root).missing, []);
  assert.deepEqual(auditInventory(root).stale, []);
});
