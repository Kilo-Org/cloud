#!/usr/bin/env node
// Decide whether a Worker deploy can keep the version that is already live.
//
// The Worker matrix selects candidates by source change
// (scripts/affected-workspaces.mjs, plus the broad rule for a change detection
// cannot attribute). Most of those candidates would upload a bundle that is
// byte-identical to the one already deployed, and every upload creates a new
// version and restarts the Worker's containers. This script hashes what
// `wrangler deploy` would upload and compares it with the hash recorded for the
// version the Worker's last successful deploy left live: a match skips the
// upload, anything else deploys.
//
// The hash has two halves, because both decide the deployed version:
//
// * the bundle: for a Worker that bundles from source, every file
//   `wrangler deploy --dry-run --outdir` writes except the two it never uploads
//   (the source map, which does not change the uploaded script and embeds the
//   checkout path, and wrangler's note with the time it ran); for a Worker that
//   deploys a prebuilt entry (`--no-bundle`), that entry file. Files are
//   digested by sorted path, then content.
// * the resolved config: the document wrangler uploads beside the script
//   (name, compatibility date and flags, bindings, vars, services, durable
//   objects, queues, crons, migrations, containers, assets), read through
//   wrangler's own `unstable_readConfig`, canonicalized so a checkout path and
//   key order cannot change it.
//
// Where the hash of the live version is recorded: a GitHub deployment per
// Worker and target environment (`worker-bundle-<environment>-<worker>`), whose
// description is the hash and whose latest status is `success`. That record is
// written by the deploy job after the upload succeeded, so it describes what the
// pipeline itself deployed; a dashboard rollback keeps the record of the rolled
// back version, so a later merge that does not change the bundle does not undo
// the rollback. The Cloudflare version tag would instead follow a manual
// rollback, and re-upload the bad bundle on the next merge.
//
// Safety: every failure produces a deploy, never a skip. A hash that cannot be
// computed, a missing or unreadable record, a record that is not `success`, or a
// deployment record that is missing its hash all deploy. Only a computed hash
// that equals a successfully recorded hash skips.
//
// Usage:
//   node scripts/deploy-bundle.mjs hash   --worker <dir> [--args "<wrangler deploy arguments>"]
//   node scripts/deploy-bundle.mjs decide --worker <dir> --environment <env> [--args <...>] [--sha <sha>]
//   node scripts/deploy-bundle.mjs record --worker <dir> --environment <env> --hash <hash> [--sha <sha>]
//
// `hash` prints the digests as JSON. `decide` also prints one decision line for
// the Worker (previous hash, computed hash, decision) and appends the row to the
// job summary, and it writes `deploy`, `hash`, `previous` and `reason` to
// GITHUB_OUTPUT. A caller treats an absent `deploy` output as a deploy, so a
// crash in this script can only add an upload.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';

// The hash the script compares and records: a full sha256 in a tagged form, so
// a record that holds something else (a commit sha, an empty string) is
// recognisable as not a bundle hash.
const HASH = /^sha256:[0-9a-f]{64}$/;

export const HASH_PATTERN = HASH;

/** Canonical JSON: sorted keys, checkout prefix replaced, empty containers kept. */
export function canonical(value, root, path = '') {
  if (Array.isArray(value)) {
    return value.map(item => canonical(item, root, path));
  }
  if (value && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      result[key] = canonical(value[key], root, path ? `${path}.${key}` : key);
    }
    return result;
  }
  if (typeof value === 'string') {
    const absolute = root ? resolve(root) + sep : '';
    return absolute && value.startsWith(absolute)
      ? `<root>/${value.slice(absolute.length).split(sep).join('/')}`
      : value.split(sep).join('/');
  }
  return value;
}

// Keys that describe the local file rather than the uploaded version. Dropping
// one of these cannot hide a change: they are set by wrangler itself while
// reading the config.
const LOCAL_ONLY = new Set(['configPath', '$schema', '__configuration']);

export function configDocument(config, root) {
  const document = {};
  for (const [key, value] of Object.entries(config ?? {})) {
    if (!LOCAL_ONLY.has(key)) document[key] = value;
  }
  return canonical(document, root);
}

export function configDigest(config, root) {
  return digestText(JSON.stringify(configDocument(config, root)));
}

// Files `wrangler deploy --dry-run --outdir` writes that the deploy never
// uploads: the source map beside the script (it does not change the uploaded
// code, and it embeds the checkout path) and wrangler's own note, which carries
// the moment it ran.
const NOT_UPLOADED = path => path.endsWith('.map') || path === 'README.md';

/** Digest of the uploadable files: sorted by path, then path and content. */
export function bundleDigest(files) {
  const entries = files
    .map(file => ({
      path: file.path.split(sep).join('/'),
      sha: createHash('sha256').update(file.bytes).digest('hex'),
    }))
    .filter(entry => !NOT_UPLOADED(entry.path))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const document = entries.map(entry => `${entry.path}\u0000${entry.sha}`).join('\n');
  return digestText(document);
}

export function bundleHash({ bundle, config, shape }) {
  return digestText(
    [`bundle=${bundle}`, `config=${config}`, `shape=${JSON.stringify(shape ?? {})}`].join('\n')
  );
}

function digestText(text) {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/** The GitHub deployment environment that records one Worker's live hash. */
export function recordEnvironment(worker, environment) {
  const slug = worker
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `worker-bundle-${environment}-${slug}`;
}

/**
 * The decision. `next` is the computed hash (empty when it could not be
 * computed) and `previous` is the recorded hash of the live version (empty when
 * there is no usable record).
 */
export function decide({ next, previous }) {
  if (!HASH.test(next ?? '')) return { deploy: true, reason: 'no-computed-hash' };
  if (!HASH.test(previous ?? '')) return { deploy: true, reason: 'no-usable-record' };
  if (next === previous) return { deploy: false, reason: 'bundle-unchanged' };
  return { deploy: true, reason: 'bundle-changed' };
}

/**
 * The hash from the latest deployment and its latest status. The reader trusts
 * only a `success` status that carries a bundle hash in the description.
 */
export function parseRecord({ deployments, statuses }) {
  const deployment = Array.isArray(deployments) ? deployments[0] : undefined;
  if (!deployment) return { hash: '', reason: 'no-record' };
  const status = Array.isArray(statuses) ? statuses[0] : undefined;
  if (!status) return { hash: '', reason: 'record-without-status' };
  if (status.state !== 'success') {
    return { hash: '', reason: `record-${status.state ?? 'unreadable'}` };
  }
  const hash = String(deployment.description ?? '').trim();
  if (!HASH.test(hash)) return { hash: '', reason: 'record-without-hash' };
  return { hash, reason: 'record' };
}

/**
 * The wrangler arguments of the deploy command: `deploy` plus flags, then a
 * positional entry for a `--no-bundle` upload. Returns the parts the hash needs;
 * an unknown flag is harmless because the hash follows the resolved config.
 */
export function parseDeployArgs(command) {
  const tokens = String(command ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens[0] === 'deploy') tokens.shift();
  const flags = [];
  const positional = [];
  const value = new Map();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const [name, inline] = token.split('=', 2);
    if (inline !== undefined) {
      value.set(name, inline);
      flags.push(token);
      continue;
    }
    const next = tokens[index + 1];
    if (next && !next.startsWith('--') && !VALUE_LESS.has(name)) {
      value.set(name, next);
      flags.push(token, next);
      index += 1;
      continue;
    }
    flags.push(token);
  }
  return {
    flags,
    entry: positional.at(-1) ?? '',
    noBundle: flags.includes('--no-bundle'),
    env: value.get('--env') ?? '',
    config: value.get('--config') ?? '',
    outdir: value.get('--outdir') ?? '',
  };
}

// `wrangler deploy` flags that take no value; every other flag consumes the next
// token unless it is written with `=`.
const VALUE_LESS = new Set([
  '--dry-run',
  '--no-bundle',
  '--upload-source-maps',
  '--minify',
  '--keep-vars',
  '--strict',
  '--experimental-provision',
  '--experimental-versions-upload',
  '--old-var-name',
]);

/** Every file under `dir`, as {path, bytes}, relative to `dir`. */
function filesUnder(dir) {
  const files = [];
  const walk = current => {
    for (const name of readdirSync(current).sort()) {
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push({ path: relative(dir, path), bytes: readFileSync(path) });
    }
  };
  walk(dir);
  return files;
}

// The CLI path from the installed package's own `bin` field. wrangler's
// `exports` map refuses `wrangler/bin/wrangler.js` as a subpath, so the manifest
// is the only resolvable entry: resolve it, then read the binary it names.
/**
 * The static files a Worker uploads as assets (`assets.directory`, or the
 * legacy `site.bucket`). They are part of the deployed version and are not in
 * the dry-run output, so a change to one must change the hash.
 */
export function assetFiles(workerDir, config) {
  const directory = config?.assets?.directory ?? config?.site?.bucket ?? '';
  if (typeof directory !== 'string' || directory === '') return { files: [], directory: '' };
  const root = resolve(workerDir, directory);
  if (!existsSync(root) || !statSync(root).isDirectory()) return { files: [], directory: root };
  return { files: filesUnder(root).map(file => ({ ...file, path: `assets/${file.path}` })), directory: root };
}

function resolveWrangler(workerDir) {
  const require = createRequire(join(workerDir, 'package.json'));
  let manifest;
  try {
    manifest = require.resolve('wrangler/package.json');
  } catch {
    return '';
  }
  let named = '';
  try {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    named = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin?.wrangler ?? '');
  } catch {
    // A manifest without a readable bin falls through to the known layouts.
  }
  for (const candidate of [named, 'bin/wrangler.js', 'wrangler-dist/cli.js']) {
    if (!candidate) continue;
    const path = resolve(dirname(manifest), candidate);
    if (existsSync(path)) return path;
  }
  return '';
}

function readConfig(workerDir, configPath, env) {
  const require = createRequire(join(workerDir, 'package.json'));
  const { unstable_readConfig } = require('wrangler');
  // The path is absolute because wrangler resolves it against the process's
  // working directory, which is the repository root in the deploy job; the
  // config's own directory then anchors `main` and the assets.
  const result = unstable_readConfig({
    config: resolve(workerDir, configPath || 'wrangler.jsonc'),
    env: env || undefined,
  });
  // wrangler returns the normalized config directly; an older shape wraps it.
  return result && typeof result === 'object' && 'config' in result ? result.config : result;
}

/**
 * A `predeploy` script that only builds the entry a `--no-bundle` upload reads.
 * Anything that could migrate a database or deploy on its own is refused here:
 * the gate runs beside the deploy, never instead of it, and must not repeat a
 * side effect the deploy owns.
 */
export function isBuildOnlyPredeploy(script) {
  const text = String(script ?? '');
  if (!/\bbuild\b/.test(text)) return false;
  return !/(^|[\s&|;])(wrangler\s+d1|d1|migrat\w*|drizzle\w*|deploy)([\s&|;]|$)/i.test(text);
}

function runPredeploy(workerDir) {
  let script = '';
  try {
    script = JSON.parse(readFileSync(join(workerDir, 'package.json'), 'utf8')).scripts?.predeploy ?? '';
  } catch {
    return false;
  }
  if (!isBuildOnlyPredeploy(script)) return false;
  execFileSync('pnpm', ['run', 'predeploy'], { cwd: workerDir, stdio: 'inherit' });
  return true;
}

/**
 * Compute the hash of what this Worker's deploy would upload. Throws when any
 * part cannot be computed; the caller turns that into a deploy.
 */
export function computeBundleHash({ workerDir, args, root }) {
  const parsed = parseDeployArgs(args);
  const wrangler = resolveWrangler(workerDir);
  if (!wrangler) throw new Error('wrangler is not installed for this Worker');
  const config = readConfig(workerDir, parsed.config, parsed.env);
  const configHash = configDigest(config, root ?? resolve(workerDir, '..', '..'));

  // A Worker whose config builds a container image ships that image too, and
  // building it is the deploy's own work: `wrangler deploy --dry-run` runs
  // `docker build`, whose result is not reproducible byte for byte. Without a
  // cheap, deterministic hash of the image this Worker keeps its upload.
  if (Array.isArray(config.containers) && config.containers.length > 0) {
    throw new Error(
      'the config builds a container image, which the deploy builds; the gate keeps the upload'
    );
  }

  const entry = parsed.entry || String(config.main ?? '');
  const noBundle = parsed.noBundle || config.no_bundle === true;
  const shape = {
    entry: noBundle ? entry.split(sep).join('/') : '',
    no_bundle: noBundle,
  };

  if (noBundle) {
    if (!entry) throw new Error('the deploy command names no entry for a no-bundle upload');
    const entryPath = resolve(workerDir, entry);
    const assetsBefore = assetFiles(workerDir, config);
    const assetsMissing = assetsBefore.directory !== '' && assetsBefore.files.length === 0;
    if (!existsSync(entryPath) || assetsMissing) {
      // A Worker that uploads a prebuilt entry (cloud-agent-next, pages) has
      // its bundle built by `predeploy`; the deploy job runs the same script,
      // and only a build-only one may run here.
      runPredeploy(workerDir);
      if (!existsSync(entryPath)) throw new Error(`the no-bundle entry ${entry} is not built`);
    }
    const assets = assetFiles(workerDir, config);
    const bundle = bundleDigest([
      { path: entry, bytes: readFileSync(entryPath) },
      ...assets.files,
    ]);
    return { bundle, config: configHash, hash: bundleHash({ bundle, config: configHash, shape }), mode: 'no-bundle' };
  }

  const outdir = mkdtempSync(join(tmpdir(), 'deploy-bundle-'));
  try {
    const run = spawnSync(
      process.execPath,
      [
        wrangler,
        'deploy',
        '--dry-run',
        '--outdir',
        outdir,
        ...parsed.flags.filter(flag => flag !== '--outdir'),
      ],
      { cwd: workerDir, encoding: 'utf8' }
    );
    if (run.status !== 0) {
      throw new Error(
        `wrangler deploy --dry-run failed: ${String(run.stderr || run.stdout || '')
          .trim()
          .split('\n')
          .slice(-3)
          .join(' ')}`
      );
    }
    const files = filesUnder(outdir);
    if (files.length === 0) throw new Error('wrangler deploy --dry-run wrote no bundle');
    const bundle = bundleDigest([...files, ...assetFiles(workerDir, config).files]);
    return { bundle, config: configHash, hash: bundleHash({ bundle, config: configHash, shape }), mode: 'bundled' };
  } finally {
    rmSync(outdir, { recursive: true, force: true });
  }
}

/** A Worker whose docs-only change leaves the deployed version untouched. */
export function writeOutputs(outputs) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return;
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${value ?? ''}`);
  appendFileSync(file, `${lines.join('\n')}\n`);
}

/** One line per Worker: name, recorded hash, computed hash, decision. */
export function decisionLine({ worker, environment, previous, next, deploy, reason }) {
  return (
    `${worker} (${environment}): previous=${previous || 'none'} next=${next || 'none'} ` +
    `-> ${deploy ? 'deploy' : 'skip'} (${reason})`
  );
}

function summary(lines) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}

function gh(...args) {
  return JSON.parse(
    execFileSync('gh', ['api', ...args], {
      encoding: 'utf8',
      env: process.env,
      maxBuffer: 8 * 1024 * 1024,
    })
  );
}

// A record is only evidence of what this pipeline deployed when the pipeline
// itself wrote it: the deployment and its status must come from the Actions bot,
// the deployment must be a commit this checkout has (an ancestor of the target),
// and the run that wrote it must be one of the release workflows on main. A
// record that fails any of these is treated as missing, so the Worker deploys.
const TRUSTED_CREATOR = 'github-actions[bot]';
const TRUSTED_RUN_PATHS = new Set([
  '.github/workflows/deploy-workers.yml',
  '.github/workflows/deploy-production.yml',
  '.github/workflows/deploy-staging.yml',
]);

function isAncestor(commit, of) {
  if (!/^[0-9a-f]{40}$/u.test(commit ?? '') || !/^[0-9a-f]{40}$/u.test(of ?? '')) return false;
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', commit, of], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function trustedRun(repository, runId) {
  if (!runId) return true;
  try {
    const run = gh(`repos/${repository}/actions/runs/${runId}`);
    return run?.head_branch === 'main' && TRUSTED_RUN_PATHS.has(run?.path ?? '');
  } catch {
    return false;
  }
}

/**
 * Whether a deployment record may be read as evidence of the live version:
 * written by the Actions bot (deployment and status), a commit the target
 * contains, and a run of one of the release workflows on main. `trace` carries
 * the identity into the decision line for the reader of a run's log.
 */
export function recordTrust({ deployment, status, targetSha, isAncestorOf, run }) {
  if (!deployment) return { trusted: false, reason: 'no-record' };
  if (deployment.creator?.login !== TRUSTED_CREATOR) {
    return { trusted: false, reason: 'record-untrusted-creator', id: deployment.id };
  }
  if (!isAncestorOf(deployment.ref, targetSha)) {
    return { trusted: false, reason: 'record-not-an-ancestor', id: deployment.id };
  }
  if (!run(deployment.payload?.run_id)) {
    return { trusted: false, reason: 'record-untrusted-run', id: deployment.id };
  }
  if (status && status.creator?.login !== TRUSTED_CREATOR) {
    return { trusted: false, reason: 'record-untrusted-status', id: deployment.id };
  }
  return { trusted: true, id: deployment.id, creator: deployment.creator?.login };
}

function readRecord(worker, environment, targetSha) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) return { hash: '', reason: 'no-repository' };
  const name = recordEnvironment(worker, environment);
  const deployments = gh(
    `repos/${repository}/deployments?environment=${encodeURIComponent(name)}&per_page=1`
  );
  const deployment = Array.isArray(deployments) ? deployments[0] : undefined;
  if (!deployment) return { hash: '', reason: 'no-record' };
  const statuses =
    deployment === undefined
      ? []
      : gh(`repos/${repository}/deployments/${deployment.id}/statuses?per_page=1`);
  const status = Array.isArray(statuses) ? statuses[0] : undefined;
  const trust = recordTrust({
    deployment,
    status,
    targetSha,
    isAncestorOf: isAncestor,
    run: runId => trustedRun(repository, runId),
  });
  if (!trust.trusted) return { hash: '', reason: trust.reason, id: trust.id };
  const parsed = parseRecord({ deployments, statuses });
  return { ...parsed, id: trust.id, creator: trust.creator };
}

function record(worker, environment, hash, sha) {
  const repository = process.env.GITHUB_REPOSITORY;
  if (!repository) throw new Error('GITHUB_REPOSITORY is not set');
  const ref = sha || process.env.GITHUB_SHA || '';
  if (!ref) throw new Error('no ref to record against');
  const name = recordEnvironment(worker, environment);
  const runId = Number.parseInt(process.env.GITHUB_RUN_ID ?? '', 10);
  // The run that wrote the record lets the reader refuse a deployment that no
  // release workflow produced (`trustedRun`).
  const payload = Number.isFinite(runId) ? { run_id: runId } : {};
  const body = JSON.stringify({
    ref,
    environment: name,
    description: hash,
    payload,
    auto_merge: false,
    required_contexts: [],
    production_environment: false,
    transient_environment: true,
  });
  const deployment = JSON.parse(
    execFileSync('gh', ['api', '--method', 'POST', `repos/${repository}/deployments`, '--input', '-'], {
      input: body,
      encoding: 'utf8',
      env: process.env,
    })
  );
  execFileSync(
    'gh',
    [
      'api',
      '--method',
      'POST',
      `repos/${repository}/deployments/${deployment.id}/statuses`,
      '-f',
      'state=success',
      '-f',
      `description=${hash}`,
    ],
    { encoding: 'utf8', env: process.env }
  );
  return { id: deployment.id, environment: name };
}

function parseArgv(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith('--')) {
      const name = token.slice(2);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith('--')) {
        options[name] = next;
        index += 1;
      } else {
        options[name] = 'true';
      }
    }
  }
  return options;
}

function main(argv) {
  const [command, ...rest] = argv;
  const options = parseArgv(rest);
  const worker = options.worker ?? '';
  const environment = options.environment ?? 'production';
  const workerDir = resolve(process.env.GITHUB_WORKSPACE || process.cwd(), worker);

  if (!worker) {
    console.error('usage: deploy-bundle.mjs <hash|decide|record> --worker <dir> ...');
    return 2;
  }

  if (command === 'hash') {
    const result = computeBundleHash({ workerDir, args: options.args ?? 'deploy', root: process.cwd() });
    console.log(JSON.stringify({ worker, ...result }));
    writeOutputs({ hash: result.hash });
    return 0;
  }

  if (command === 'decide') {
    let next = '';
    let computed = {};
    try {
      computed = computeBundleHash({ workerDir, args: options.args ?? 'deploy', root: process.cwd() });
      next = computed.hash;
    } catch (error) {
      console.log(`::warning::${worker}: no bundle hash (${error.message}); deploying`);
      computed = { error: error.message };
    }
    let previous = '';
    let recordId = '';
    let recordReason = 'unreadable';
    try {
      const read = readRecord(worker, environment, options.sha ?? '');
      previous = read.hash;
      recordId = read.id ? String(read.id) : '';
      recordReason = read.reason;
    } catch (error) {
      recordReason = `unreadable: ${error.message}`;
    }
    // A manual dispatch always deploys: the operator asked for this Worker.
    const verdict =
      options.manual === 'true' ? { deploy: true, reason: 'manual-dispatch' } : decide({ next, previous });
    const line =
      decisionLine({ worker, environment, previous, next, deploy: verdict.deploy, reason: verdict.reason }) +
      (recordId ? ` [record=${recordId} by=${TRUSTED_CREATOR}]` : '');
    console.log(line);
    console.log(`::notice title=${verdict.deploy ? 'Deploy' : 'Skip'}=${worker}::${line}`);
    summary([`- ${line}`]);
    // The record reason is diagnostic only; the decision follows the hashes.
    if (recordReason !== 'record' && recordReason !== 'no-record') {
      console.log(`${worker}: record ${recordReason}`);
    }
    console.log(JSON.stringify({ worker, environment, ...computed, previous, next, ...verdict }));
    writeOutputs({
      deploy: String(verdict.deploy),
      hash: next,
      previous,
      reason: verdict.reason,
    });
    return 0;
  }

  if (command === 'record') {
    const hash = options.hash ?? '';
    if (!HASH.test(hash)) {
      console.log(`::notice::${worker}: no bundle hash to record; the next run deploys this Worker`);
      return 0;
    }
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        const written = record(worker, environment, hash, options.sha ?? '');
        console.log(`${worker} (${environment}): recorded ${hash} (deployment ${written.id})`);
        summary([`- \`${worker}\` (${environment}): recorded ${hash}`]);
        return 0;
      } catch (error) {
        lastError = error;
        console.log(`::warning::${worker}: recording attempt ${attempt} of 3 failed (${error.message})`);
      }
    }
    // A version whose hash is not recorded leaves the previous record as the
    // live one, and a later merge whose bundle matches that stale record would
    // skip while this version is live. Fail the job so the release stays
    // visible and unrecorded, and the next run deploys again.
    console.error(
      `::error::${worker}: uploaded but its bundle hash could not be recorded (${lastError?.message}); the release is not recorded`
    );
    return 1;
  }

  console.error(`unknown command ${command}`);
  return 2;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2));
}
