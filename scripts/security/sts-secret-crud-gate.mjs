#!/usr/bin/env node
// Step 14 (Q19) colleague secret CRUD gates for production Infisical secrets. The gates read the
// reviewed policy tree and refuse before any production write, read, or delete happens, so a
// colleague cannot act on a secret name that no reviewed pull request declared.
//
// Three checks:
//   check-create           the name is declared in services/sts/policy/*.yaml, its key and folder
//                          are valid, the folder is a policy's own manager folder, and no policy
//                          declares the name twice. `/ci/minting` is never a self-service target.
//   check-delete           zero references in every policy, every services/*/wrangler*.jsonc, and
//                          every file under scripts/, plus a fresh Axiom zero-read attestation
//                          window. A delete fails closed on one reference or one read.
//   check-break-glass-read a reason, a time box of at most one hour, the post-read rotation flag,
//                          and a target outside `/ci/minting`. It emits the redacted payload the
//                          `#kilo-admin-actions-feed` alert carries.
//
// The script reads no network, installs no dependency, and prints only fixed refusal codes: never
// an operator-supplied value. `.github/workflows/prod-secret-crud.yml` runs it in a two-person
// protected environment. See docs/security/colleague-secret-crud.md.

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const CHECKS = ['check-create', 'check-delete', 'check-break-glass-read'];
export const FEED_CHANNEL = '#kilo-admin-actions-feed';
export const MINTING_FOLDER = '/ci/minting';
export const MAX_READ_TTL_SECONDS = 3600;
export const MIN_READ_TTL_SECONDS = 60;
export const DEFAULT_LOOKBACK_HOURS = 720;
export const MAX_ATTESTATION_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_REFERENCES = 25;

// An Infisical secret key: upper-case ASCII, digits and underscores, starting with a letter.
const SECRET_NAME = /^[A-Z][A-Z0-9_]{2,127}$/;
// A policy's own manager folder (`bundleFolder` in services/sts/src/policy/schema.ts).
const FOLDER = /^\/(?:ci|workloads)\/[a-z0-9][a-z0-9-]{0,62}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const FLAGS = new Set([
  '--repo-root',
  '--secret-name',
  '--folder',
  '--reason',
  '--ttl-seconds',
  '--post-read-rotation',
  '--attestation-file',
  '--attestation-json',
  '--lookback-hours',
  '--now',
]);

export class GateRefusal extends Error {
  constructor(code) {
    super(code);
    this.name = 'GateRefusal';
    this.code = code;
  }
}

const refuse = code => {
  throw new GateRefusal(code);
};

export function assertSecretName(value) {
  if (typeof value !== 'string' || !SECRET_NAME.test(value)) refuse('invalid_secret_name');
  return value;
}

export function assertFolder(value) {
  if (typeof value !== 'string') refuse('invalid_folder');
  if (value === MINTING_FOLDER || value.startsWith(`${MINTING_FOLDER}/`)) {
    refuse('minting_folder_forbidden');
  }
  if (!FOLDER.test(value)) refuse('invalid_folder');
  return value;
}

// `reason` is free text that reaches a chat feed, so it is required, bounded, and stripped of
// anything shaped like a credential, an address, an identifier, or markup.
export function redactForFeed(value) {
  if (typeof value !== 'string' || value.trim().length < 8) refuse('reason_required');
  const trimmed = value.trim();
  if (trimmed.length > 1000) refuse('reason_too_long');
  const text = trimmed
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[redacted-email]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[redacted-id]')
    .replace(
      /\b(?:postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|https?):\/\/[^\s]+/gi,
      '[redacted-url]'
    )
    .replace(
      /\b(?:sk-|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|cfat_|xox[abprs]-)[A-Za-z0-9_-]{8,}\b/g,
      '[redacted-token]'
    )
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted-key]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\b[A-Za-z0-9_+/=-]{32,}\b/g, '[redacted-token]')
    // Markdown and control characters stay out of the step summary and the chat payload.
    .replace(/[`\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 200);
}

// A minimal, deterministic reader for the policy documents: only the top-level `workload`,
// `identity.kind`, and `secrets` fields, and only the block or empty-list forms the policies use.
// Nested `secrets` lists (a pin's) are indented and therefore never matched.
export function parsePolicy(text) {
  const policy = { workload: '', identityKind: '', secrets: [] };
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    if (raw.trim() === '' || /^\s*#/.test(raw)) continue;
    const top = /^([A-Za-z][A-Za-z0-9_-]*):(.*)$/.exec(raw);
    if (top !== null) {
      section = top[1];
      const value = top[2].trim();
      if (section === 'workload' && value !== '') policy.workload = unquote(value);
      if (section === 'secrets' && value !== '') {
        const inline = /^\[(.*)\]$/.exec(value);
        if (inline === null) refuse('invalid_policy');
        for (const item of inline[1].split(',')) {
          const name = unquote(item);
          if (name !== '') policy.secrets.push(name);
        }
      }
      continue;
    }
    if (section === 'identity') {
      const kind = /^\s+kind:\s*(\S+)/.exec(raw);
      if (kind !== null) policy.identityKind = unquote(kind[1]);
    }
    if (section === 'secrets') {
      const item = /^\s+-\s*(.+)$/.exec(raw);
      if (item !== null) {
        const name = unquote(item[1]);
        if (name !== '') policy.secrets.push(name);
      }
    }
  }
  return policy;
}

function unquote(value) {
  const text = value.trim();
  if (text.length < 2) return text;
  const [first, last] = [text[0], text.at(-1)];
  if ((first === "'" || first === '"') && last === first) return text.slice(1, -1);
  const comment = text.indexOf(' #');
  return comment === -1 ? text : text.slice(0, comment).trim();
}

// `bundleFolder`: a GitHub OIDC policy lives under `/ci`, every other identity under `/workloads`.
export function policyFolder(policy) {
  return `${policy.identityKind === 'github-oidc' ? '/ci' : '/workloads'}/${policy.workload}`;
}

export function loadPolicies(repoRoot) {
  const directory = join(repoRoot, 'services', 'sts', 'policy');
  let names = [];
  try {
    names = readdirSync(directory).filter(name => name.endsWith('.yaml'));
  } catch {
    return [];
  }
  return names.sort().map(name => {
    const text = readFileSync(join(directory, name), 'utf8');
    return { file: `services/sts/policy/${name}`, ...parsePolicy(text) };
  });
}

export function checkCreate({ repoRoot, secretName, folder, reason }) {
  assertSecretName(secretName);
  assertFolder(folder);
  const reasonRedacted = redactForFeed(reason);
  const policies = loadPolicies(repoRoot);
  const declared = policies.filter(policy => policy.secrets.includes(secretName));
  if (declared.length === 0) refuse('secret_not_declared');
  const repeated = policies.find(
    policy => policy.secrets.filter(name => name === secretName).length > 1
  );
  if (repeated !== undefined) refuse('duplicate_secret_declaration');
  if (!declared.some(policy => policyFolder(policy) === folder)) refuse('folder_not_declared');
  const sameTarget = declared.filter(policy => policyFolder(policy) === folder);
  if (sameTarget.length > 1) refuse('duplicate_secret_declaration');
  return {
    ok: true,
    check: 'check-create',
    secretName,
    folder,
    declaredIn: declared.map(policy => policy.workload).sort(),
    duplicateAcrossPolicies: declared.length > 1,
    reasonRedacted,
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function regularFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function listDirectory(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
}

function* walk(directory) {
  for (const entry of listDirectory(directory)) {
    if (entry.isDirectory()) {
      // The scan reads authored files only: no installed tree, no VCS metadata, no build output.
      if (['node_modules', '.git', 'dist', 'build', '.turbo', '.next'].includes(entry.name)) {
        continue;
      }
      yield* walk(join(directory, entry.name));
    } else if (entry.isFile()) {
      yield join(directory, entry.name);
    }
  }
}

// Every file a delete gate must prove clean: all policies, every Worker's Wrangler config, and the
// whole scripts tree (CI steps, gates, and fixtures name secrets as variables).
export function referenceFiles(repoRoot) {
  const files = new Set();
  for (const entry of listDirectory(join(repoRoot, 'services', 'sts', 'policy'))) {
    if (entry.isFile() && entry.name.endsWith('.yaml')) {
      files.add(join('services', 'sts', 'policy', entry.name));
    }
  }
  const services = join(repoRoot, 'services');
  for (const entry of listDirectory(services)) {
    if (!entry.isDirectory()) continue;
    for (const name of listDirectory(join(services, entry.name))) {
      if (name.isFile() && /^wrangler[^/]*\.jsonc$/.test(name.name)) {
        files.add(join('services', entry.name, name.name));
      }
    }
  }
  for (const file of walk(join(repoRoot, 'scripts'))) {
    files.add(relative(repoRoot, file));
  }
  return [...files].sort();
}

export function scanReferences({ repoRoot, secretName }) {
  const pattern = new RegExp(`(?:^|[^A-Za-z0-9_])${escapeRegExp(secretName)}(?![A-Za-z0-9_])`);
  const files = referenceFiles(repoRoot);
  const references = [];
  let filesScanned = 0;
  for (const file of files) {
    const absolute = join(repoRoot, file);
    if (!regularFile(absolute)) continue;
    if (statSync(absolute).size > MAX_FILE_BYTES) continue;
    const text = readFileSync(absolute, 'utf8');
    if (text.includes('\u0000')) continue;
    filesScanned += 1;
    if (references.length >= MAX_REFERENCES) continue;
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      if (pattern.test(lines[index])) {
        references.push({ file: file.split(sep).join('/'), line: index + 1 });
        if (references.length >= MAX_REFERENCES) break;
      }
    }
  }
  return { filesScanned, references };
}

function parseUtc(value) {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) return Number.NaN;
  const timestamp = Date.parse(value);
  if (Number.isNaN(timestamp)) return Number.NaN;
  // `Date.parse` accepts calendar overflows (2026-02-30); the round trip rejects them.
  return new Date(timestamp).toISOString().slice(0, 19) === value.slice(0, 19)
    ? timestamp
    : Number.NaN;
}

export function validateAttestation(
  attestation,
  { now = Date.now(), lookbackHours = DEFAULT_LOOKBACK_HOURS } = {}
) {
  if (!Number.isInteger(lookbackHours) || lookbackHours < 1 || lookbackHours > 8760) {
    refuse('invalid_lookback');
  }
  if (attestation === null || typeof attestation !== 'object' || Array.isArray(attestation)) {
    refuse('attestation_invalid');
  }
  const start = parseUtc(attestation.windowStart);
  const end = parseUtc(attestation.windowEnd);
  const { readCount } = attestation;
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) refuse('attestation_invalid');
  if (!Number.isInteger(readCount) || readCount < 0) refuse('attestation_invalid');
  // Fail closed on any read in the window, an attestation that is stale, and one that does not
  // cover the lookback the operators promise to review.
  if (readCount !== 0) refuse('axiom_reads_present');
  if (end > now + 5 * 60 * 1000) refuse('attestation_invalid');
  if (now - end > MAX_ATTESTATION_AGE_MS) refuse('attestation_expired');
  if (end - start < lookbackHours * 3_600_000) refuse('attestation_window_too_short');
  return {
    windowStart: new Date(start).toISOString(),
    windowEnd: new Date(end).toISOString(),
    readCount,
  };
}

export function checkDelete({
  repoRoot,
  secretName,
  reason,
  attestation,
  lookbackHours = DEFAULT_LOOKBACK_HOURS,
  now = Date.now(),
}) {
  assertSecretName(secretName);
  const reasonRedacted = redactForFeed(reason);
  const scan = scanReferences({ repoRoot, secretName });
  if (scan.references.length > 0) refuse('secret_referenced');
  if (attestation === undefined) refuse('attestation_missing');
  const window = validateAttestation(attestation, { now, lookbackHours });
  return {
    ok: true,
    check: 'check-delete',
    secretName,
    filesScanned: scan.filesScanned,
    references: 0,
    attestation: window,
    reasonRedacted,
  };
}

export function checkBreakGlassRead({
  secretName,
  folder,
  reason,
  ttlSeconds,
  postReadRotation,
  now = Date.now(),
}) {
  assertSecretName(secretName);
  assertFolder(folder);
  const reasonRedacted = redactForFeed(reason);
  if (postReadRotation !== 'required') refuse('rotation_not_confirmed');
  const requested =
    typeof ttlSeconds === 'string' && /^\d+$/.test(ttlSeconds) ? Number(ttlSeconds) : ttlSeconds;
  if (!Number.isInteger(requested) || requested < MIN_READ_TTL_SECONDS) refuse('invalid_ttl');
  // A request over the cap is honored at the cap, never above it.
  const ttl = Math.min(requested, MAX_READ_TTL_SECONDS);
  return {
    ok: true,
    check: 'check-break-glass-read',
    event: 'sts.break_glass.secret_read.requested',
    channel: FEED_CHANNEL,
    secretName,
    folder,
    ttlSeconds: ttl,
    clamped: ttl !== requested,
    expiresAt: new Date(now + ttl * 1000).toISOString(),
    postReadRotation: 'required',
    reasonRedacted,
  };
}

function integerFlag(value, code) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) refuse(code);
  const number = Number(value);
  if (!Number.isSafeInteger(number)) refuse(code);
  return number;
}

function parseArguments(argv) {
  const [check, ...rest] = argv;
  if (!CHECKS.includes(check)) refuse('invalid_arguments');
  const options = {};
  if (rest.length % 2 !== 0) refuse('invalid_arguments');
  for (let index = 0; index < rest.length; index += 2) {
    const flag = rest[index];
    if (!FLAGS.has(flag) || flag in options) refuse('invalid_arguments');
    options[flag] = rest[index + 1];
  }
  return { check, options };
}

function readAttestation(options) {
  const inline = options['--attestation-json'];
  const file = options['--attestation-file'];
  if (inline !== undefined && file !== undefined) refuse('invalid_arguments');
  if (inline === undefined && file === undefined) refuse('attestation_missing');
  let text = inline;
  if (file !== undefined) {
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      refuse('attestation_invalid');
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    refuse('attestation_invalid');
  }
}

// Returns the process result instead of writing it, so a test can call the whole command without
// spawning a child. Refusals carry one fixed code and never repeat an operator value.
export function main(argv, { now = Date.now(), env = process.env } = {}) {
  let check = '';
  try {
    const parsed = parseArguments(argv);
    check = parsed.check;
    const { options } = parsed;
    const repoRoot = options['--repo-root'] ?? env.GITHUB_WORKSPACE ?? process.cwd();
    const reason = options['--reason'] ?? '';
    const nowMs = options['--now'] === undefined ? now : parseUtc(options['--now']);
    if (Number.isNaN(nowMs)) refuse('invalid_arguments');
    const secretName = options['--secret-name'];
    let result;
    if (check === 'check-create') {
      result = checkCreate({ repoRoot, secretName, folder: options['--folder'], reason });
    } else if (check === 'check-delete') {
      const lookbackHours =
        options['--lookback-hours'] === undefined
          ? DEFAULT_LOOKBACK_HOURS
          : integerFlag(options['--lookback-hours'], 'invalid_lookback');
      result = checkDelete({
        repoRoot,
        secretName,
        reason,
        attestation: readAttestation(options),
        lookbackHours,
        now: nowMs,
      });
    } else {
      result = checkBreakGlassRead({
        secretName,
        folder: options['--folder'],
        reason,
        ttlSeconds: options['--ttl-seconds'],
        postReadRotation: options['--post-read-rotation'],
        now: nowMs,
      });
    }
    return { status: 0, stdout: `${JSON.stringify(result)}\n`, stderr: '' };
  } catch (error) {
    const code = error instanceof GateRefusal ? error.code : 'internal_error';
    return {
      status: 1,
      stdout: `${JSON.stringify({ ok: false, check, code })}\n`,
      stderr: `sts-secret-crud-gate: refused (${code})\n`,
    };
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = main(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.status;
}
