// Discovery, fingerprint, and review logic shared by the browser ACL inventory
// check and its fix mode. The manifest path and review format are the contract;
// the check trusts nothing else.

import { isUtf8 } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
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
  // The migrator splits this delimiter before PostgreSQL interprets comments.
  if (/--> statement-breakpoint[^\S\r\n]*\S/.test(text)) return undefined;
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

export function findPinnedSources(root, wanted) {
  const deadline = performance.now() + 3000;
  const budgetExhausted = 'git history budget exhausted';
  const notFound = 'pinned source not found in git history';
  const proofs = new Map();
  const queries = [];
  let remaining = 200;
  const timeLeft = () => Math.floor(deadline - performance.now());
  for (const [file, sha256] of wanted) {
    const timeout = timeLeft();
    if (remaining <= 0 || timeout <= 0) {
      proofs.set(file, { reason: budgetExhausted });
      continue;
    }
    const limit = Math.min(100, remaining);
    const log = spawnSync(
      'git',
      [
        '--literal-pathspecs',
        '-c',
        'log.showSignature=false',
        'log',
        '--no-show-signature',
        `--max-count=${limit}`,
        '--format=%H',
        '--',
        file,
      ],
      {
        cwd: root,
        timeout,
        killSignal: 'SIGKILL',
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }
    );
    const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/gm;
    const commits = log.status === 0 ? (log.stdout.match(commitId) ?? []) : [];
    if (commits.length > limit) commits.length = limit;
    // Charge an empty walk too, so missing history cannot start unlimited subprocesses.
    remaining -= Math.max(1, commits.length);
    const stopped = log.error?.code === 'ETIMEDOUT' || (limit < 100 && commits.length === limit);
    proofs.set(file, { reason: stopped ? budgetExhausted : notFound });
    for (const commit of commits) queries.push({ file, sha256, object: `${commit}:${file}` });
  }
  if (queries.length === 0) return proofs;

  const timeout = timeLeft();
  const batch =
    timeout > 0 &&
    spawnSync('git', ['cat-file', '--batch', '-Z'], {
      cwd: root,
      input: `${queries.map(query => query.object).join('\0')}\0`,
      maxBuffer: 16 * 1024 * 1024,
      timeout,
      killSignal: 'SIGKILL',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  if (!batch || batch.status !== 0) {
    const reason =
      !batch || ['ETIMEDOUT', 'ENOBUFS'].includes(batch.error?.code)
        ? budgetExhausted
        : 'could not read pinned blobs from git history';
    for (const { file } of queries) proofs.set(file, { reason });
    return proofs;
  }

  let offset = 0;
  const matched = new Set();
  for (const { file, sha256 } of queries) {
    const headerEnd = batch.stdout.indexOf(0, offset);
    if (headerEnd < 0 || timeLeft() <= 0) break;
    const header = batch.stdout.toString('utf8', offset, headerEnd);
    offset = headerEnd + 1;
    if (header.endsWith(' missing')) continue;
    const entry = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!entry) break;
    const end = offset + Number(entry[2]);
    if (batch.stdout[end] !== 0) break;
    if (entry[1] === 'blob' && !matched.has(file)) {
      const source = batch.stdout.subarray(offset, end);
      if (fingerprint(source) === sha256) {
        const previous = extractDatabaseAccess(source);
        proofs.set(
          file,
          previous ? { previous } : { reason: 'unrecognized pinned ACL source syntax' }
        );
        matched.add(file);
      }
    }
    offset = end + 1;
  }
  if (timeLeft() <= 0) {
    for (const { file } of queries) {
      if (!matched.has(file)) proofs.set(file, { reason: budgetExhausted });
    }
  }
  return proofs;
}

function fingerprint(source, link) {
  const digest = createHash('sha256');
  if (link !== undefined) digest.update(link).update('\0');
  return digest.update(source).digest('hex');
}

function parseManifest(source) {
  if (hasAclMarker(source)) throw new Error(`${manifest}: encode marker-bearing fields`);
  const reviews = new Map();
  const rows = [];
  for (const line of source.toString('utf8').trimEnd().split('\n')) {
    if (line.startsWith('#')) {
      rows.push({ raw: line });
      continue;
    }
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
    rows.push({ raw: line, file, encodedPath, decision });
  }
  return { rows, reviews };
}

export function readReviews(source) {
  return parseManifest(source).reviews;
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

function existingSourcePath(root, file, mode, checkedDirectories) {
  try {
    const path = checkoutPath(root, file, checkedDirectories);
    const metadata = lstatSync(path);
    if (!(mode === '120000' ? metadata.isSymbolicLink() : metadata.isFile())) {
      throw new Error(`${file}: tracked type does not match checkout`);
    }
    return path;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  }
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

export function writeManifest(root, original, content) {
  readReviews(content);
  const tracked = trackedPaths(root);
  const path = manifestPath(root, tracked, new Set());
  const temporary = join(dirname(path), `.browser-acl-inventory-${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, content);
      fchmodSync(fd, lstatSync(path).mode & 0o777);
    } finally {
      closeSync(fd);
    }
    const currentPath = manifestPath(root, tracked, new Set());
    const current = readFileSync(currentPath, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
    if (!current.equals(original)) throw new Error(`${manifest}: changed during inventory scan`);
    // Rename is atomic, but the comparison and rename are not a compare-and-swap.
    renameSync(temporary, currentPath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function trackedSymlinks(root, tracked, checkedDirectories) {
  const byTarget = new Map();
  for (const [file, mode] of tracked) {
    if (mode !== '120000') continue;
    const path = existingSourcePath(root, file, mode, checkedDirectories);
    if (path === undefined) continue;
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
  const { rows, reviews } = parseManifest(original);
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
      const path = existingSourcePath(root, file, mode, checkedDirectories);
      if (path === undefined) continue;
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
  return { original, rows, reviews, missing, stale: [...unseen], migrationSql };
}
