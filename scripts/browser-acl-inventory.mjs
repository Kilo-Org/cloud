// Discovery, fingerprint, and review logic shared by the browser ACL inventory
// check and its fix mode. The manifest path and review format are the contract;
// the check trusts nothing else.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export const manifest = 'packages/db/src/browser-acl-inventory.tsv';
export const migration = 'packages/db/src/migrations/0392_restrict_web_browser_readers.sql';

const aclMarker = /gr[a]nt|default\s+[p]rivileges/i;
const accessStatement =
  /\bgr[a]nt\s+(?:all(?:\s+privileges)?|[a-z_]+(?:\s*\([^)]*\))?)(?:\s*,\s*[a-z_]+(?:\s*\([^)]*\))?)*\s+(?:on|to)\b/i;
const defaultPrivilegesStatement = /\balter\s+default\s+[p]rivileges\b[^;]*?\bgr[a]nt\b/i;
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

// A file that hands database access to a role needs a human disposition. Only
// closed statement forms count: a privilege list over an object, a role
// membership statement, and a statement inside an ALTER DEFAULT ... PRIVILEGES
// block. Prose such as "allows a token" does not.
export function hasDatabaseAccess(source) {
  return sourceTexts(source).some(
    text => accessStatement.test(text) || defaultPrivilegesStatement.test(text)
  );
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

// The manifest must not contain a marker, so a path row percent-escapes the
// first character of every marker occurrence. readReviews() decodes the row.
export function encodeManifestPath(file) {
  const marker = new RegExp(aclMarker.source, 'gi');
  let encoded = '';
  let offset = 0;
  for (const match of file.matchAll(marker)) {
    encoded += escapePercent(file.slice(offset, match.index));
    encoded += `%${file[match.index].codePointAt(0).toString(16)}`;
    offset = match.index + 1;
  }
  return encoded + escapePercent(file.slice(offset));
}

function escapePercent(text) {
  return text.split('%').join('%25');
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

// Every tracked source that needs a review row, in `git ls-files` order. A
// symlink row follows its target's row.
export function discoverAclSources(root) {
  return scanInventory(root).entries;
}

function scanInventory(root) {
  const checkedDirectories = new Set();
  const tracked = trackedPaths(root);
  const symlinks = trackedSymlinks(root, tracked, checkedDirectories);
  const entries = [];
  let migrationSql;
  for (const [file, mode] of tracked) {
    if (mode === '120000') continue;
    const aliases = symlinks.get(file);
    const excluded =
      file === 'pnpm-lock.yaml' ||
      generatedDbMetadata.test(file) ||
      file.split('/').includes('node_modules');
    if (excluded && aliases === undefined) continue;

    const path = checkoutPath(root, file, checkedDirectories);
    if (!lstatSync(path).isFile()) throw new Error(`${file}: tracked type does not match checkout`);
    const source = readFileSync(path);
    if (file === migration) migrationSql = source.toString('utf8');
    if (!excluded && hasAclMarker(source)) {
      entries.push({ file, source, sha256: fingerprint(source) });
    }
    if (aliases !== undefined) {
      for (const alias of aliases) {
        if (!hasAclMarker(source) && !hasAclMarker(alias.link)) continue;
        entries.push({
          file: alias.file,
          source,
          link: alias.link,
          sha256: fingerprint(source, alias.link),
        });
      }
    }
  }
  return { entries, migrationSql };
}

// What the inventory check compares: detected sources whose row is absent or
// stale, and rows that no longer match a detected source.
export function auditInventory(root) {
  const reviews = readReviews(readFileSync(join(root, manifest)));
  const { entries, migrationSql } = scanInventory(root);
  const missing = [];
  for (const entry of entries) {
    const review = reviews.get(entry.file);
    if (review?.sha256 !== entry.sha256) {
      missing.push(
        `${entry.file}: ${review ? 'changed' : 'unreviewed'} ACL source (${entry.sha256})`
      );
    } else {
      reviews.delete(entry.file);
    }
  }
  return { missing, stale: [...reviews.keys()], migrationSql };
}
