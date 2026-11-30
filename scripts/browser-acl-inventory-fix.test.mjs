import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  auditInventory,
  encodeManifestPath,
  hasAclMarker,
  hasDatabaseAccess,
  manifest,
  readReviews,
} from './browser-acl-inventory.mjs';

const keyword = 'GR' + 'ANT';

const fixer = fileURLToPath(new URL('./browser-acl-inventory-fix.mjs', import.meta.url));

function createRepo(sources, rows, links = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'browser-acl-inventory-')));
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

test('rewrites a stale hash and preserves the existing disposition', () => {
  const content = `This note mentions ${keyword.toLowerCase()} on its own.\n`;
  const source = 'docs/notes.md';
  const root = createRepo({ [source]: content }, `${source}\t${'0'.repeat(64)}\tinert\n`);

  const result = run(root, ['--fix']);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readReviews(readFileSync(join(root, manifest))).get(source)?.readers, []);
  assert.match(
    readFileSync(join(root, manifest), 'utf8'),
    new RegExp(`^${source}\\t${sha256(content)}\\tinert$`, 'm')
  );
  assert.deepEqual(auditInventory(root).missing, []);
  assert.deepEqual(auditInventory(root).stale, []);
  assert.equal(run(root, []).status, 0, 'the fixed manifest passes the check');
});

test('appends a none row for a new access-free file', () => {
  const source = 'docs/new-page.md';
  const root = createRepo(
    { [source]: `Plain prose about a ${keyword.toLowerCase()} bundle.\n` },
    ''
  );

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
      'docs/plain.md': `Plain prose about a ${keyword.toLowerCase()}.\n`,
    },
    ''
  );

  const result = run(root, ['--fix']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(`NEEDS REVIEW: ${sqlFile}`));
  const reviews = readReviews(readFileSync(join(root, manifest)));
  assert.equal(reviews.has(sqlFile), false, 'a database access statement is never guessed');
  assert.deepEqual(reviews.get('docs/plain.md')?.readers, []);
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

test('appends a marker-bearing path percent-escaped and decodes back', () => {
  const file = `docs/brief/${'default ' + 'privileges'} explained.md`;
  const encoded = encodeManifestPath(file);
  assert.equal(hasAclMarker(Buffer.from(encoded)), false);
  const reviews = readReviews(Buffer.from(`${encoded}\t${'2'.repeat(64)}\tnone\n`));
  assert.deepEqual([...reviews.keys()], [file]);
});

test('separates prose mentions from database access statements', () => {
  assert.equal(
    hasDatabaseAccess(Buffer.from('This workflow allows only id-token access.\n')),
    false
  );
  assert.equal(
    hasDatabaseAccess(Buffer.from(`${keyword} SELECT ON TABLE public.t TO reader;\n`)),
    true
  );
  assert.equal(
    hasDatabaseAccess(Buffer.from(`${keyword} SELECT (a), UPDATE (b) ON TABLE public.t TO r;\n`)),
    true
  );
  assert.equal(
    hasDatabaseAccess(
      Buffer.from(
        `ALTER ${'DEFAULT ' + 'PRIVILEGES'} FOR ROLE x ${keyword} SELECT ON TABLES TO y;\n`
      )
    ),
    true
  );
});

test('gives a symlink alias its own row over the link bytes and target bytes', () => {
  const target = 'docs/target.md';
  const body = `This page mentions ${keyword.toLowerCase()}.\n`;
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
