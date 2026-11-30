import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = realpathSync(fileURLToPath(new URL('..', import.meta.url)));
const migration = 'packages/db/src/migrations/0392_restrict_web_browser_readers.sql';
const manifest = 'packages/db/src/browser-acl-inventory.tsv';
const aclMarker = /gr[a]nt|default\s+[p]rivileges/i;
const generatedDbMetadata =
  /^packages\/db\/src\/migrations\/meta\/(?:\d{4}_snapshot|_journal)\.json$/;

function hasAclMarker(source) {
  if (aclMarker.test(source.toString('utf8'))) return true;
  if (!source.includes(0)) return false;
  return (
    aclMarker.test(source.toString('utf16le')) ||
    aclMarker.test(new TextDecoder('utf-16be').decode(source))
  );
}

function readReviews(source) {
  if (hasAclMarker(source)) throw new Error(`${manifest}: encode marker-bearing fields`);
  const reviews = new Map();
  for (const line of source.toString('utf8').trimEnd().split('\n')) {
    if (line.startsWith('#')) continue;
    const fields = line.split('\t');
    const [encodedPath, sha256, decision] = fields;
    if (fields.length !== 3 || !encodedPath || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`${manifest}: malformed review row`);
    }
    const file = decodeURIComponent(encodedPath);
    if (reviews.has(file)) throw new Error(`${manifest}: duplicate review for ${file}`);
    const readers = decision === 'none' || decision === 'inert' ? [] : decision.split(',');
    if (
      new Set(readers).size !== readers.length ||
      readers.some(role => !/^[a-z_][a-z0-9_]*$/.test(role))
    ) {
      throw new Error(`${manifest}: invalid reader list for ${file}`);
    }
    reviews.set(file, { sha256, readers });
  }
  return reviews;
}

function reviewSource(file, source, reviewed, link) {
  if (!hasAclMarker(source) && (link === undefined || !hasAclMarker(link))) return undefined;
  const digest = createHash('sha256');
  if (link !== undefined) digest.update(link).update('\0');
  const bytes = digest.update(source).digest('hex');
  const review = reviewed.get(file);
  if (review?.sha256 !== bytes) {
    throw new Error(`${file}: ${review ? 'changed' : 'unreviewed'} ACL source (${bytes})`);
  }
  return review;
}

function trackedPaths() {
  const paths = new Map();
  const entries = execFileSync('git', ['ls-files', '--stage', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  }).split('\0');
  for (const entry of entries) {
    if (!entry) continue;
    const match = /^(100644|100755|120000) [0-9a-f]+ 0\t([\s\S]+)$/.exec(entry);
    if (match === null) throw new Error('Unmerged or unsupported entry in ACL source inventory');
    paths.set(match[2], match[1]);
  }
  return paths;
}

function checkoutPath(file, checkedDirectories) {
  const path = join(root, file);
  const directory = dirname(path);
  if (!checkedDirectories.has(directory)) {
    if (realpathSync(directory) !== directory) {
      throw new Error(`${file}: tracked parent is not a checkout directory`);
    }
    checkedDirectories.add(directory);
  }
  return path;
}

function trackedSymlinks(tracked, checkedDirectories) {
  const byTarget = new Map();
  for (const [file, mode] of tracked) {
    if (mode !== '120000') continue;
    const path = checkoutPath(file, checkedDirectories);
    if (!lstatSync(path).isSymbolicLink()) {
      throw new Error(`${file}: tracked type does not match checkout`);
    }
    const target = relative(root, realpathSync(path)).split(sep).join('/');
    const targetMode = tracked.get(target);
    if (targetMode !== '100644' && targetMode !== '100755') {
      throw new Error(`${file}: symlink target must be a tracked regular file in this checkout`);
    }
    const alias = { file, link: readlinkSync(path, { encoding: 'buffer' }) };
    const aliases = byTarget.get(target);
    if (aliases === undefined) byTarget.set(target, [alias]);
    else aliases.push(alias);
  }
  return byTarget;
}

test('revokes PUBLIC and every reviewed broad table reader from both browser tables', () => {
  const checkedDirectories = new Set();
  const manifestPath = checkoutPath(manifest, checkedDirectories);
  assert(lstatSync(manifestPath).isFile(), `${manifest}: expected regular file`);
  const manifestBytes = readFileSync(manifestPath);
  const reviewed = readReviews(manifestBytes);
  assert.deepEqual(reviewed.get('services/sts/sql/leases/setup.sql')?.readers, [
    'kilo_lease_replica_read',
  ]);
  assert.deepEqual(reviewed.get('services/uts/migrations/0003_access.sql')?.readers, [
    'uts_reader',
  ]);
  const tracked = trackedPaths();
  const symlinks = trackedSymlinks(tracked, checkedDirectories);
  const expected = new Set(['public']);
  const missing = [];
  function recordReview(file, source, link) {
    try {
      const review = reviewSource(file, source, reviewed, link);
      if (review === undefined) return;
      reviewed.delete(file);
      for (const reader of review.readers) expected.add(reader);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      missing.push(error.message);
    }
  }
  let migrationSql;
  for (const [file, mode] of tracked) {
    if (mode === '120000') continue;
    const aliases = symlinks.get(file);
    const excluded =
      file === 'pnpm-lock.yaml' ||
      generatedDbMetadata.test(file) ||
      file.split('/').includes('node_modules');
    if (excluded && aliases === undefined) continue;

    const path = checkoutPath(file, checkedDirectories);
    if (!lstatSync(path).isFile()) throw new Error(`${file}: tracked type does not match checkout`);
    const source = file === manifest ? manifestBytes : readFileSync(path);
    if (file === migration) migrationSql = source.toString('utf8');
    if (!excluded) recordReview(file, source);
    if (aliases !== undefined) {
      for (const alias of aliases) recordReview(alias.file, source, alias.link);
    }
  }
  assert.equal(missing.length, 0, missing.slice(0, 20).join('\n'));
  assert.equal(
    reviewed.size,
    0,
    `Stale review rows: ${[...reviewed.keys()].slice(0, 20).join(', ')}`
  );

  assert(migrationSql !== undefined, `${migration}: expected tracked migration`);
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
