// Discovery, fingerprint, and review logic shared by the browser ACL inventory
// check and its fix mode. The manifest path and review format are the contract;
// the check trusts nothing else.

import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export const manifest = 'packages/db/src/browser-acl-inventory.tsv';
export const migration = 'packages/db/src/migrations/0392_restrict_web_browser_readers.sql';

const aclMarker = /gr[a]nt|default\s+[p]rivileges/i;
const sqlChunk = /[ \t\r\n\f]+|--[^\r\n]*|([a-z_][a-z_0-9.,()[\] \t\r\n\f]*;)/iy;
const role = '[a-z_][a-z_0-9]*';
const roles = `${role}(?: *, *${role})*`;
const privilege = `${role}(?: *\\([a-z_0-9, ]+\\))?`;
const privilegeList = `(?:all(?: privileges)?|${privilege}(?: *, *${privilege})*)`;
const accessStatement = new RegExp(
  `^gr[a]nt ${privilegeList}(?: on [a-z_0-9.,()[\\] ]+)? to ${roles}(?: with (?:gr[a]nt|admin) option)? *;$`,
  'i'
);
const defaultPrivilegesStatement = new RegExp(
  `^alter default [p]rivileges(?: for (?:role|user) ${roles})?(?: in schema ${roles})? (.+)$`,
  'i'
);
const defaultPrivilegesRevocation = new RegExp(
  `^revoke (?:gr[a]nt option for )?${privilegeList} on (?:schemas|tables|sequences|functions|routines|types) from ${roles}(?: cascade| restrict)? *;$`,
  'i'
);
const generatedDbMetadata =
  /^packages\/db\/src\/migrations\/meta\/(?:\d{4}_snapshot|_journal)\.json$/;

function sourceTexts(source) {
  const utf8 = source.toString('utf8');
  if (!source.includes(0)) return [utf8];
  return [utf8, source.toString('utf16le'), new TextDecoder('utf-16be').decode(source)];
}

export function hasAclMarker(source) {
  return sourceTexts(source).some(text => aclMarker.test(text));
}

// Prove only a standalone SQL script of known ACL statements and marker-free
// line comments. Opaque blocks, strings, and markers in prose require review.
export function extractDatabaseAccess(source) {
  if (source.includes(0) || !isUtf8(source)) return undefined;
  const text = source.toString('utf8');
  const statements = [];
  let hasAccess = false;
  sqlChunk.lastIndex = 0;
  while (sqlChunk.lastIndex < text.length) {
    const chunk = sqlChunk.exec(text);
    if (chunk === null) return undefined;
    const statement = chunk[1];
    if (statement === undefined) {
      if (aclMarker.test(chunk[0])) return undefined;
      continue;
    }
    const flat = statement.replace(/[ \t\r\n\f]+/g, ' ');
    const defaults = defaultPrivilegesStatement.exec(flat);
    if (accessStatement.test(defaults?.[1] ?? flat)) hasAccess = true;
    else if (defaults === null || !defaultPrivilegesRevocation.test(defaults[1])) return undefined;
    statements.push(statement);
  }
  return { statements, hasAccess };
}

export function findPinnedSource(root, file, sha256) {
  const historyLimit = 100;
  let commits;
  try {
    commits = execFileSync(
      'git',
      ['--literal-pathspecs', 'log', `--max-count=${historyLimit}`, '--format=%H', '--', file],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
    ).trim();
  } catch {
    return undefined;
  }
  if (!commits) return undefined;
  for (const commit of commits.split('\n')) {
    let source;
    try {
      source = execFileSync('git', ['cat-file', 'blob', `${commit}:${file}`], {
        cwd: root,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      continue;
    }
    if (fingerprint(source) === sha256) return source;
  }
  return undefined;
}

function fingerprint(source, link) {
  const digest = createHash('sha256');
  if (link !== undefined) digest.update(link).update('\0');
  return digest.update(source).digest('hex');
}

export function readReviews(source) {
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

export function reviewSource(file, source, reviewed, link) {
  if (!hasAclMarker(source) && (link === undefined || !hasAclMarker(link))) return undefined;
  const bytes = fingerprint(source, link);
  const review = reviewed.get(file);
  if (review?.sha256 !== bytes) {
    throw new Error(`${file}: ${review ? 'changed' : 'unreviewed'} ACL source (${bytes})`);
  }
  return review;
}

// Escape record delimiters as well as markers; the reader decodes each path.
export function encodeManifestPath(file) {
  const reserved = new RegExp(`^#|[%\\t\\r\\n]|(?=${aclMarker.source}).`, 'gi');
  return file.replace(reserved, char => `%${char.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

function trackedPaths(root) {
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

function checkoutPath(root, file, checkedDirectories) {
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

function manifestPath(root, tracked, checkedDirectories) {
  const mode = tracked.get(manifest);
  if (mode !== '100644' && mode !== '100755') {
    throw new Error(`${manifest}: expected tracked regular file`);
  }
  const path = checkoutPath(root, manifest, checkedDirectories);
  if (!lstatSync(path).isFile()) throw new Error(`${manifest}: expected regular checkout file`);
  return path;
}

export function writeManifest(root, content) {
  const path = manifestPath(root, trackedPaths(root), new Set());
  const fd = openSync(path, constants.O_WRONLY | constants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${manifest}: expected regular checkout file`);
    ftruncateSync(fd);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

function trackedSymlinks(root, tracked, checkedDirectories) {
  const byTarget = new Map();
  for (const [file, mode] of tracked) {
    if (mode !== '120000') continue;
    const path = checkoutPath(root, file, checkedDirectories);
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

// Scans one source at a time; the fixer only inspects absent or changed rows.
export function auditInventory(root, onUnmatched) {
  const checkedDirectories = new Set();
  const tracked = trackedPaths(root);
  const path = manifestPath(root, tracked, checkedDirectories);
  const original = readFileSync(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
  const reviews = readReviews(original);
  const unseen = new Set(reviews.keys());
  const missing = [];
  function check(file, source, link) {
    unseen.delete(file);
    const review = reviews.get(file);
    const sha256 = fingerprint(source, link);
    if (review?.sha256 === sha256) return;
    missing.push(`${file}: ${review ? 'changed' : 'unreviewed'} ACL source (${sha256})`);
    onUnmatched?.({ file, source, link, sha256, review });
  }
  const symlinks = trackedSymlinks(root, tracked, checkedDirectories);
  let migrationSql;
  for (const [file, mode] of tracked) {
    if (mode === '120000') continue;
    const aliases = symlinks.get(file);
    const excluded =
      file === 'pnpm-lock.yaml' ||
      generatedDbMetadata.test(file) ||
      file.split('/').includes('node_modules');
    if (excluded && aliases === undefined) continue;

    let source = original;
    if (file !== manifest) {
      const path = checkoutPath(root, file, checkedDirectories);
      if (!lstatSync(path).isFile())
        throw new Error(`${file}: tracked type does not match checkout`);
      source = readFileSync(path);
    }
    if (file === migration) migrationSql = source.toString('utf8');
    const marked = hasAclMarker(source);
    if (!excluded && marked) check(file, source);
    if (aliases !== undefined) {
      for (const alias of aliases) {
        if (marked || hasAclMarker(alias.link)) check(alias.file, source, alias.link);
      }
    }
  }
  return { original, reviews, missing, stale: [...unseen], migrationSql };
}
