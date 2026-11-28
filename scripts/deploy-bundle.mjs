#!/usr/bin/env node
// Decide whether a Worker deploy can keep the version that is already live.
//
// The Worker matrix selects candidates by source change
// (scripts/affected-workspaces.mjs, plus the broad rule for a change detection
// cannot attribute). Most of those candidates would upload a bundle that is
// byte-identical to the one already deployed, and every upload creates a new
// version and restarts the Worker's containers. This script hashes what
// `wrangler deploy` would upload and compares it with the tag of the version
// Cloudflare serves: a match skips the upload, anything else deploys.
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
// Where the hash of the live version is read: the tag every upload writes onto
// the Cloudflare version itself (`wrangler deploy --tag sha256:<hash>`). The
// gate asks Cloudflare what serves traffic — the first deployment of
// `GET /accounts/{account_id}/workers/scripts/{script}/deployments` is the one
// actively serving, its 100% entry is the live version — and reads
// `annotations["workers/tag"]` from `GET .../versions/{version_id}`. Only a
// deployer changes that state: it is the version Cloudflare actually serves,
// not a side record of what a pipeline meant to do.
//
// A dashboard rollback moves the live deployment to an older version, whose tag
// differs from the bundle of the next merge that changes anything, so that
// merge redeploys main's bundle. main is the desired state: reverting a bad
// release means reverting it on main (as #13112 did), not rolling back in the
// dashboard.
//
// Safety: every failure produces a deploy, never a skip. A hash that cannot be
// computed, a missing tag, a deployment split across versions, an HTTP error
// (403, 404) and a malformed response all deploy. Only a computed hash that
// equals the live version's tag skips.
//
// Usage:
//   node scripts/deploy-bundle.mjs hash   --worker <dir> [--args "<wrangler deploy arguments>"]
//   node scripts/deploy-bundle.mjs decide --worker <dir> --environment <env> [--args <...>] [--manual true]
//
// `hash` prints the digests as JSON. `decide` also prints one decision line for
// the Worker (the live tag, the computed hash, the decision) and appends the row
// to the job summary, and it writes `deploy`, `hash`, `previous` and `reason` to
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

// The hash the script tags a deploy with and compares with the live tag: a full
// sha256 in a tagged form, so a version annotation that holds something else (a
// commit sha, an empty string) is recognisable as not a bundle hash.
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

/**
 * The script a deploy targets. `unstable_readConfig` merges `env.<environment>`
 * over the top-level document and appends the environment to an inherited
 * `name` (wrangler's `legacy_env` behavior), so the merged name is the script
 * name in every environment.
 */
export function scriptName(config) {
  return typeof config?.name === 'string' ? config.name.trim() : '';
}

/**
 * The decision. `next` is the computed hash (empty when it could not be
 * computed), `previous` is the live version's tag (empty when it has none) and
 * `reason` names a failed live read (empty when the read succeeded).
 */
export function decide({ next, previous, reason = '' }) {
  if (!HASH.test(next ?? '')) return { deploy: true, reason: 'no-computed-hash' };
  if (reason) return { deploy: true, reason };
  if (!HASH.test(previous ?? '')) return { deploy: true, reason: 'no-live-tag' };
  if (next === previous) return { deploy: false, reason: 'bundle-unchanged' };
  return { deploy: true, reason: 'bundle-changed' };
}

/**
 * The version that serves traffic. Cloudflare returns the active deployment
 * first; a deployment that splits traffic across versions, or one without a
 * single 100% entry, is not a state this gate can compare.
 */
export function liveVersion(deployments) {
  const latest = Array.isArray(deployments) ? deployments[0] : undefined;
  if (!latest) return { versionId: '', reason: 'no-live-deployment' };
  const versions = Array.isArray(latest.versions) ? latest.versions : [];
  const serving = versions.filter(version => Number(version?.percentage) === 100);
  const versionId = String(serving.length === 1 ? (serving[0].version_id ?? '') : '');
  if (!versionId) {
    return {
      versionId: '',
      reason: versions.length > 0 ? 'deployment-split' : 'deployment-without-version',
    };
  }
  return { versionId, reason: 'live' };
}

/**
 * The bundle hash a version carries. `wrangler deploy --tag` (and
 * `wrangler versions upload --tag`) write it to `workers/tag`, the annotation
 * wrangler's own `versions view` reads. Anything else is not a bundle hash.
 */
export function versionTag(version) {
  const value = version?.annotations?.['workers/tag'];
  const tag = typeof value === 'string' ? value.trim() : '';
  if (HASH.test(tag)) return { tag, reason: 'live-tag' };
  return { tag: '', reason: tag ? 'tag-not-a-bundle-hash' : 'no-live-tag' };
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
  return {
    files: filesUnder(root).map(file => ({ ...file, path: `assets/${file.path}` })),
    directory: root,
  };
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
    script =
      JSON.parse(readFileSync(join(workerDir, 'package.json'), 'utf8')).scripts?.predeploy ?? '';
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
    const bundle = bundleDigest([{ path: entry, bytes: readFileSync(entryPath) }, ...assets.files]);
    return {
      bundle,
      config: configHash,
      hash: bundleHash({ bundle, config: configHash, shape }),
      mode: 'no-bundle',
      script: scriptName(config),
      account: String(config?.account_id ?? ''),
    };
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
    return {
      bundle,
      config: configHash,
      hash: bundleHash({ bundle, config: configHash, shape }),
      mode: 'bundled',
      script: scriptName(config),
      account: String(config?.account_id ?? ''),
    };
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

/** One line per Worker: name, live tag, computed hash, decision. */
export function decisionLine({ worker, environment, previous, next, deploy, reason }) {
  return (
    `${worker} (${environment}): previous=live:${previous || 'none'} next=${next || 'none'} ` +
    `-> ${deploy ? 'deploy' : 'skip'} (${reason})`
  );
}

function summary(lines) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
}

const API = 'https://api.cloudflare.com/client/v4';

class LiveReadError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.status = status;
  }
}

async function api(token, path) {
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    throw new LiveReadError(`request failed: ${error.message}`);
  }
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new LiveReadError('malformed response', response.status);
  }
  if (!response.ok || body?.success === false) {
    throw new LiveReadError(
      body?.errors?.[0]?.message || `http ${response.status}`,
      response.status
    );
  }
  return body.result;
}

async function accountId(token, configured) {
  if (configured) return configured;
  const accounts = await api(token, '/accounts?per_page=1');
  const id = Array.isArray(accounts) ? accounts[0]?.id : '';
  if (!id) throw new LiveReadError('the token names no account');
  return String(id);
}

/**
 * The tag of the version that serves traffic, read from Cloudflare with the
 * token the deploy job already holds (`Workers Scripts Write` covers both the
 * deployment list and the version read). A transport or HTTP failure throws; a
 * readable state without a tag returns the reason instead, and both deploy.
 */
export async function readLiveTag({ script, account, token }) {
  if (!token) throw new LiveReadError('no api token');
  if (!script) return { tag: '', reason: 'no-script-name', versionId: '' };
  const id = await accountId(token, account);
  const deployments = await api(
    token,
    `/accounts/${id}/workers/scripts/${encodeURIComponent(script)}/deployments`
  );
  const live = liveVersion(deployments?.deployments ?? deployments);
  if (!live.versionId) return { tag: '', reason: live.reason, versionId: '' };
  const version = await api(
    token,
    `/accounts/${id}/workers/scripts/${encodeURIComponent(script)}/versions/${live.versionId}`
  );
  return { ...versionTag(version), versionId: live.versionId };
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

async function main(argv) {
  const [command, ...rest] = argv;
  const options = parseArgv(rest);
  const worker = options.worker ?? '';
  const environment = options.environment ?? 'production';
  const workerDir = resolve(process.env.GITHUB_WORKSPACE || process.cwd(), worker);

  if (!worker) {
    console.error('usage: deploy-bundle.mjs <hash|decide> --worker <dir> ...');
    return 2;
  }

  if (command === 'hash') {
    const result = computeBundleHash({
      workerDir,
      args: options.args ?? 'deploy',
      root: process.cwd(),
    });
    console.log(JSON.stringify({ worker, ...result }));
    writeOutputs({ hash: result.hash });
    return 0;
  }

  if (command === 'decide') {
    let next = '';
    let computed = {};
    try {
      computed = computeBundleHash({
        workerDir,
        args: options.args ?? 'deploy',
        root: process.cwd(),
      });
      next = computed.hash;
    } catch (error) {
      console.log(`::warning::${worker}: no bundle hash (${error.message}); deploying`);
      computed = { error: error.message };
    }
    // The live tag is the only previous state: the version Cloudflare serves.
    // Every way of not reading it leaves `reason` set, so the Worker deploys.
    let previous = '';
    let readReason = '';
    if (HASH.test(next)) {
      try {
        const read = await readLiveTag({
          script: computed.script ?? '',
          account: computed.account ?? '',
          token: process.env.CLOUDFLARE_API_TOKEN ?? '',
        });
        previous = read.tag;
        readReason = read.reason === 'live-tag' ? '' : read.reason;
      } catch (error) {
        readReason =
          error instanceof LiveReadError && error.status
            ? `live-read-${error.status}`
            : 'live-read-error';
      }
    }
    // A manual dispatch always deploys: the operator asked for this Worker.
    const verdict =
      options.manual === 'true'
        ? { deploy: true, reason: 'manual-dispatch' }
        : decide({ next, previous, reason: readReason });
    const line = decisionLine({
      worker,
      environment,
      previous,
      next,
      deploy: verdict.deploy,
      reason: verdict.reason,
    });
    console.log(line);
    console.log(`::notice title=${verdict.deploy ? 'Deploy' : 'Skip'}=${worker}::${line}`);
    summary([`- ${line}`]);
    console.log(JSON.stringify({ worker, environment, ...computed, previous, next, ...verdict }));
    writeOutputs({
      deploy: String(verdict.deploy),
      hash: next,
      previous,
      reason: verdict.reason,
    });
    return 0;
  }

  console.error(`unknown command ${command}`);
  return 2;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
