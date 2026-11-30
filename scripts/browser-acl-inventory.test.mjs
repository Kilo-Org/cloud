import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  auditInventory,
  manifest,
  migration,
  readReviews,
  reviewSource,
} from './browser-acl-inventory.mjs';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));

test('revokes PUBLIC and every reviewed broad table reader from both browser tables', () => {
  const manifestPath = join(root, manifest);
  assert(lstatSync(manifestPath).isFile(), `${manifest}: expected regular file`);
  const reviewed = readReviews(readFileSync(manifestPath));
  assert.deepEqual(reviewed.get('services/sts/sql/leases/setup.sql')?.readers, [
    'kilo_lease_replica_read',
  ]);
  assert.deepEqual(reviewed.get('services/uts/migrations/0003_access.sql')?.readers, [
    'uts_reader',
  ]);

  const { missing, stale, migrationSql } = auditInventory(root);
  assert.equal(missing.length, 0, missing.slice(0, 20).join('\n'));
  assert.equal(stale.length, 0, `Stale review rows: ${stale.slice(0, 20).join(', ')}`);

  assert(migrationSql !== undefined, `${migration}: expected tracked migration`);
  const expected = new Set(['public']);
  for (const review of reviewed.values()) {
    for (const reader of review.readers) expected.add(reader);
  }
  const revokes =
    /^\s*REVOKE ALL ON TABLE public\.web_browser_authorities, public\.web_browser_continuations FROM ([a-z_][a-z0-9_]*) RESTRICT;\s*$/gim;
  assert.deepEqual(
    [...migrationSql.matchAll(revokes)].map(([, name]) => name.toLowerCase()).sort(),
    [...expected].sort()
  );
});

const keyword = 'GR' + 'ANT';

for (const [label, source] of [
  ['whitespace', `EXECUTE format('  ${keyword} %s', clause);`],
  ['E-string', `EXECUTE format(E'${keyword} %s', clause);`],
  ['fragments', `EXECUTE 'GR' || 'ANT ' || clause; /* ${keyword} fragment */`],
  ['quoted dblink call', `SELECT "dblink_exec"('fixture', '${keyword} ' || clause);`],
  ['double-quoted host string', `sql = "  ${keyword} " + clause`],
  ['app client call', `await client.query(\`${keyword} \${clause}\`);`],
  ['substring and mixed case', 'status=prefixgRa' + 'Ntedsuffix'],
  ['multiline default', 'ALTER DEFAULT\n' + '\tPRIVILEGES FROM example;'],
]) {
  test(`requires review for ${label} in a tracked source of any extension`, () => {
    assert.throws(
      () => reviewSource('fixture.unknown-extension', Buffer.from(source), new Map()),
      /unreviewed ACL source/
    );
  });
}

test('does not skip a marker in UTF-16 text or a file containing NUL bytes', () => {
  const utf16 = Buffer.from(`\uFEFF${keyword}`, 'utf16le');
  const nul = Buffer.from(`\0${keyword}`);
  for (const source of [utf16, nul]) {
    assert.throws(() => reviewSource('fixture', source, new Map()), /unreviewed ACL source/);
  }
});

test('accepts a reviewed fingerprint, not changed bytes at the same path', () => {
  const file = `fixture/${keyword.toLowerCase()}`;
  const source = Buffer.from(`docs: ${keyword}`);
  const sha256 = createHash('sha256').update(source).digest('hex');
  const reviewed = readReviews(Buffer.from(`fixture/%67rant\t${sha256}\tinert\n`));
  assert.deepEqual(reviewSource(file, source, reviewed)?.readers, []);
  assert.throws(
    () => reviewSource(file, Buffer.concat([source, Buffer.from('\n')]), reviewed),
    /changed ACL source/
  );
});

test('checks symlink text and target bytes without treating the path as an extension filter', () => {
  const file = 'fixture-link';
  const link = Buffer.from(`relative/${keyword}`);
  const source = Buffer.from('no marker in this target');
  const sha256 = createHash('sha256').update(link).update('\0').update(source).digest('hex');
  const reviewed = readReviews(Buffer.from(`${file}\t${sha256}\tnone\n`));
  assert.deepEqual(reviewSource(file, source, reviewed, link)?.readers, []);
  assert.throws(
    () => reviewSource(file, Buffer.from('target bytes changed'), reviewed, link),
    /changed ACL source/
  );
  assert.throws(
    () => reviewSource(file, Buffer.from(keyword), new Map(), Buffer.from('relative/db')),
    /unreviewed ACL source/
  );
});

test('has no executable-code coverage when the complete source contains neither marker', () => {
  const source = Buffer.from("EXECUTE 'GR' || 'ANT ' || clause;");
  assert.equal(reviewSource('fixture.sql', source, new Map()), undefined);
});
