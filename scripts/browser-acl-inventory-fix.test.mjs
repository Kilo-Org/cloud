import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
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

function run(root, args) {
  return spawnSync(process.execPath, [fixer, ...args], { cwd: root, encoding: 'utf8' });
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
]) {
  test(`refuses a new source with ${label}`, () => {
    const root = createRepo({ 'source.sql': source }, '');
    assertRefused(root, /NEEDS REVIEW: source\.sql \(unrecognized ACL source syntax\)/);
  });
}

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
