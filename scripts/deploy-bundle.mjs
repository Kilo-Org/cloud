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
// * the bundle: every file `wrangler deploy --dry-run --outdir` writes except
//   the two it excludes from this fingerprint (the source map of a bundled script, which does
//   not change the uploaded code and embeds the checkout path, and wrangler's
//   note with the time it ran) — an asset named `x.js.map` or `README.md` is
//   uploaded, so only the dry-run output is filtered. A Worker that deploys a
//   prebuilt entry (`--no-bundle`) runs the same dry-run: wrangler writes the
//   entry and every additional module its rules select (a mapped
//   `automerge.wasm`, a second chunk) from the one module list the upload
//   sends, and the gate checks the entry it wrote against the file before it
//   hashes anything. Static assets (`assets.directory`, the legacy
//   `site.bucket`) are walked whole. Files are digested by sorted path, then
//   content, with modules and assets under separate prefixes.
// * the resolved config: the document wrangler uploads beside the script
//   (name, compatibility date and flags, bindings, vars, services, durable
//   objects, queues, crons, migrations, containers, assets), read through
//   wrangler's own `unstable_readConfig`, canonicalized so a checkout path and
//   key order cannot change it.
//
// Where the hash of the live version is read: the tag every upload writes onto
// the Cloudflare version itself (`wrangler deploy --tag sha256-<hash>`). The
// gate asks Cloudflare what serves traffic — the first deployment of
// `GET /accounts/{account_id}/workers/scripts/{script}/deployments` is the one
// actively serving, its 100% entry is the live version — and reads
// `annotations["workers/tag"]` from `GET .../versions/{version_id}`. Only a
// deployer changes that state: it is the version Cloudflare actually serves,
// not a side record of what a pipeline meant to do.
//
// A matching tag proves the upload, not the state a deploy applies beside it. A
// skip therefore requires every surface the config declares to be verified live,
// read with the same token, and any difference or failed read deploys:
//
// * routes and custom domains: the account's attached domains (which also names
//   the zone of a `zone_name` route, because the deploy token has no
//   account-wide zone read) and each such zone's routes for this script;
// * cron triggers: the script's schedules, including an explicitly empty list
//   (wrangler PUTs `[]`, but sends nothing when the list is omitted);
// * queue consumers: each declared queue's consumers for this script, with the
//   batch size, timeout, retries, concurrency, retry delay and dead-letter queue
//   the config states;
// * script settings: logpush and preview URLs when the config declares them
//   (omitted, wrangler drops them from the request), the workers.dev subdomain
//   with wrangler's own default (true without routes, else false), and
//   observability, which the versions path PATCHes as `{enabled: false}` when
//   the config omits it.
//
// An empty `routes` list is not compared: wrangler publishes custom domains only
// when the list has entries, so it cannot detach a leftover one. A config that
// declares something this gate cannot verify live (tail consumers, workflows,
// event triggers) always deploys.
//
// The account is the config's `account_id`, else `CLOUDFLARE_ACCOUNT_ID`, else
// the one account the token sees: a token that sees several and a config that
// names none deploys rather than reading another account's Worker.
//
// A dashboard rollback moves the live deployment to an older version, whose tag
// differs from the bundle of the next merge that changes anything, so that
// merge redeploys main's bundle. main is the desired state: reverting a bad
// release means reverting it on main (as #13112 did), not rolling back in the
// dashboard.
//
// Safety: every failure produces a deploy, never a skip. A hash that cannot be
// computed, a missing tag, a deployment split across versions, an HTTP error
// (403, 404), a malformed response and a surface that differs or cannot be read
// all deploy. Only a computed hash that equals the live version's tag, with the
// declared surface applied, skips.
//
// Usage:
//   node scripts/deploy-bundle.mjs hash   --worker <dir> [--args "<wrangler deploy arguments>"]
//   node scripts/deploy-bundle.mjs decide --worker <dir> --environment <env> [--args <...>] [--manual true]
//   `decide --bundle-dir <dir>` reads verified dry-run output instead of running any build.
//
// `hash` prints the digests as JSON. `decide` also prints one decision line for
// the Worker (the live tag, the computed hash, the decision) and appends the row
// to the job summary, and it writes `deploy`, `hash`, `previous`, `reason` and
// `prebuilt` to GITHUB_OUTPUT. A caller treats an absent `deploy` output as a
// deploy, so a crash in this script can only add an upload.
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
import { basename, dirname, join, relative, resolve, sep } from 'node:path';

// The hash the script tags a deploy with and compares with the live tag. A
// Worker version tag holds at most 64 characters, so the full sha256 is written
// as 52 lower-case base32 characters (RFC 4648 alphabet, no padding) behind
// `sha256-`: 59 characters carrying all 256 bits. The last character holds the
// final bit and four zero pad bits, so a canonical tag ends in `a` or `q`. A
// version annotation that holds anything else (a commit sha, an empty string,
// the 71-character `sha256:<hex>` form no upload could write) is not a bundle
// hash, and the Worker deploys.
const HASH = /^sha256-[a-z2-7]{51}[aq]$/;

export const HASH_PATTERN = HASH;

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lower case, unpadded. */
export function base32(bytes) {
  let output = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) output += BASE32[(buffer << (5 - bits)) & 31];
  return output;
}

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

// Files `wrangler deploy --dry-run --outdir` writes that this fingerprint skips:
// the source map beside a bundled script (it does not change the uploaded code
// and can embed the checkout path) and wrangler's own note at the
// root, which carries the moment it ran. Only the dry-run output has them: a
// static asset called `x.js.map` or `README.md` is uploaded like any other
// asset, so the exclusion applies to the dry-run files alone. A `--no-bundle`
// dry-run writes no source map (wrangler collects its modules without one), so
// a `.map` there is a module a rule selected, and it is hashed.
//
// wrangler writes its note first and the modules after it, so a module named
// `README.md` (the file of that name at the module root, attached by a rule)
// overwrites the note. The root `README.md` is therefore the module when the
// module root has that file with the same bytes, and the note when it holds
// the note's exact text and no module of that name was written over it. Any
// other combination (a module root `README.md` that itself reads like the note,
// or bytes that are neither) cannot be attributed, and the gate keeps the
// upload.
const WRANGLER_NOTE =
  /^This folder contains the built output assets for the worker "[^"\n]*" generated at \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.$/;

function isWranglerNote(file, moduleRoot) {
  const note = WRANGLER_NOTE.test(file.bytes.toString('utf8'));
  const source = moduleRoot ? join(moduleRoot, 'README.md') : '';
  if (!source || !existsSync(source) || !statSync(source).isFile()) {
    // No module can carry the name: the file is the note, or bytes this gate
    // does not recognise, which are hashed (a deploy, never a skip).
    return note;
  }
  const sourceBytes = readFileSync(source);
  if (file.bytes.equals(sourceBytes)) return false;
  if (note && !WRANGLER_NOTE.test(sourceBytes.toString('utf8'))) return true;
  throw new Error(
    'the dry-run README.md cannot be told apart from a module of that name; the gate keeps the upload'
  );
}

/**
 * The dry-run output minus the files a deploy never uploads. `moduleRoot` is
 * the directory wrangler names additional modules from (`base_dir`, else the
 * entry's directory).
 */
export function uploadedFiles(files, { noBundle = false, moduleRoot = '' } = {}) {
  return files.filter(file => {
    const path = file.path.split(sep).join('/');
    if (path === 'README.md') return !isWranglerNote(file, moduleRoot);
    return noBundle || !path.endsWith('.map');
  });
}

/** Digest of the uploaded files: sorted by path, then path and content. */
export function bundleDigest(files) {
  const entries = files
    .map(file => ({
      path: file.path.split(sep).join('/'),
      sha: createHash('sha256').update(file.bytes).digest('hex'),
    }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const document = entries.map(entry => `${entry.path}\u0000${entry.sha}`).join('\n');
  return digestText(document);
}

/**
 * Digest of what the upload sends: the modules and the static assets, each
 * under its own prefix. A module and an asset are different parts of the
 * version, so a module `assets/x` and an asset `x` with the same bytes must not
 * digest alike.
 */
export function uploadDigest({ modules, assets }) {
  return bundleDigest([
    ...modules.map(file => ({ ...file, path: `module:${file.path.split(sep).join('/')}` })),
    ...assets.map(file => ({ ...file, path: `asset:${file.path.split(sep).join('/')}` })),
  ]);
}

/** The tag the upload carries: the full sha256 of both halves and the shape. */
export function bundleHash({ bundle, config, shape }) {
  const text = [
    `bundle=${bundle}`,
    `config=${config}`,
    `shape=${JSON.stringify(shape ?? {})}`,
  ].join('\n');
  return `sha256-${base32(createHash('sha256').update(text).digest())}`;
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
  // A reason names a decision the gate could not make (a live read it could not
  // complete, or arguments that do not match the environment): it deploys, and
  // it outranks a missing hash.
  if (reason) return { deploy: true, reason };
  if (!HASH.test(next ?? '')) return { deploy: true, reason: 'no-computed-hash' };
  if (!HASH.test(previous ?? '')) return { deploy: true, reason: 'no-live-tag' };
  if (next === previous) return { deploy: false, reason: 'bundle-unchanged' };
  return { deploy: true, reason: 'bundle-changed' };
}

/**
 * Whether the `wrangler deploy` arguments name the environment this decision is
 * for. An empty list, or one whose `--env` is missing (or different) from the
 * environment, would resolve another environment's config and could skip an
 * upload the deploy still makes, so the caller deploys (`args-mismatch`).
 */
export function argsMismatch(args, environment) {
  const tokens = String(args ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return true;
  const declared = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--env') declared.push(String(tokens[index + 1] ?? ''));
    else if (token.startsWith('--env=')) declared.push(token.slice('--env='.length));
  }
  const wanted = String(environment || 'production');
  if (declared.some(value => value !== wanted)) return true;
  // Production is what a deploy without `--env` addresses.
  return declared.length === 0 && wanted !== 'production';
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

// A child process never needs the deploy token: the dry-run bundles locally and
// a build-only predeploy only builds. Removing it keeps an installed package's
// lifecycle script from reading the credential out of the environment.
function childEnv() {
  const env = { ...process.env };
  delete env.CLOUDFLARE_API_TOKEN;
  return env;
}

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
 * legacy `site.bucket`), named relative to that directory. They are part of
 * the deployed version and are not in the dry-run output, so a change to one
 * must change the hash.
 */
export function assetFiles(workerDir, config) {
  const directory = config?.assets?.directory ?? config?.site?.bucket ?? '';
  if (typeof directory !== 'string' || directory === '') return { files: [], directory: '' };
  const root = resolve(workerDir, directory);
  if (!existsSync(root) || !statSync(root).isDirectory()) return { files: [], directory: root };
  return { files: filesUnder(root), directory: root };
}

/**
 * The state a deploy applies beside the version: the routes and custom domains,
 * the cron triggers, the queue consumers, and the script settings (logpush,
 * observability, the workers.dev subdomain and preview URLs). A skip needs all
 * of it verified live, so the gate compares every item the config declares or
 * that wrangler fills with a default it applies.
 *
 * `null` means there is nothing to compare, because wrangler either sends no
 * value (an omitted `triggers.crons` sends nothing; an omitted `preview_urls`
 * or `logpush` is dropped from the request) or cannot repair the state it would
 * describe (an empty `routes` list never detaches a custom domain).
 */
export function expectedSurface(config) {
  const domains = [];
  const routes = new Map();
  const entries = effectiveRoutes(config);
  for (const value of entries) {
    // A route is a pattern string or an object; both name the same connection.
    const entry = typeof value === 'string' ? { pattern: value } : value;
    const pattern = String(entry?.pattern ?? '').trim();
    if (!pattern) continue;
    if (entry.custom_domain === true) {
      domains.push(pattern);
      continue;
    }
    const zone_id = typeof entry.zone_id === 'string' ? entry.zone_id : '';
    const zone_name = typeof entry.zone_name === 'string' ? entry.zone_name : '';
    routes.set(`${zone_id}|${zone_name}|${pattern}`, { zone_id, zone_name, pattern });
  }
  const declaredRoutes = Array.isArray(config?.routes) || config?.route !== undefined;
  const crons = Array.isArray(config?.triggers?.crons)
    ? uniqueSorted(config.triggers.crons.map(cron => String(cron).trim()).filter(Boolean))
    : null;
  const consumers = Array.isArray(config?.queues?.consumers)
    ? consumerPlan(config.queues.consumers, scriptName(config))
    : null;
  return {
    // `zone_id` is resolved from the route's own `zone_id` or, for a
    // `zone_name`, from the zones Cloudflare lists custom domains on. An empty
    // list is not compared: wrangler only publishes domains when the list has
    // entries, so a deploy cannot detach a leftover one.
    routes:
      declaredRoutes && routes.size > 0
        ? [...routes.keys()].sort().map(key => routes.get(key))
        : null,
    domains: uniqueSorted(domains),
    crons,
    consumers,
    // Surfaces a deploy applies that this gate does not model: a Worker with
    // one always deploys rather than skipping on the rest.
    unmodeled: unmodeledSurfaces(config),
    settings: {
      // Sent as-is when declared; dropped from the request when not, which
      // leaves the live value alone.
      logpush: typeof config?.logpush === 'boolean' ? config.logpush : null,
      // Wrangler's own default (`getSubdomainValues`): true when the Worker has
      // no routes, else false. The subdomain POST always sends it.
      workers_dev:
        typeof config?.workers_dev === 'boolean' ? config.workers_dev : entries.length === 0,
      // No default: an omitted value is dropped from the subdomain POST.
      preview_urls: typeof config?.preview_urls === 'boolean' ? config.preview_urls : null,
      // Wrangler's versions path PATCHes `observability: config ?? {enabled:
      // false}`; a declared object is sent as-is, so only its leaves are
      // compared.
      observability: leaves(
        config?.observability && typeof config.observability === 'object'
          ? config.observability
          : { enabled: false }
      ),
    },
  };
}

// What wrangler deploys beside the script that this gate cannot verify live.
// Presence, not length: an explicit empty list is still a state wrangler sends
// (`tail_consumers: []` clears the consumers) and the gate cannot verify it.
// `unstable_readConfig` materializes `workflows: []` for every Worker, so an
// explicit empty workflow list is indistinguishable from an omitted one — and an
// empty list deploys nothing — so workflows are unmodeled only when non-empty.
function unmodeledSurfaces(config) {
  const found = [];
  if (config?.tail_consumers !== undefined) found.push('tail_consumers');
  if (config?.streaming_tail_consumers !== undefined) found.push('streaming_tail_consumers');
  if (Array.isArray(config?.workflows) && config.workflows.length > 0) found.push('workflows');
  for (const key of Object.keys(config?.triggers ?? {})) {
    if (key !== 'crons') found.push(`triggers.${key}`);
  }
  return found.sort();
}

/**
 * The routes a deploy applies, with wrangler's own precedence: `routes` when
 * the config has it, else the legacy `route` as a one-element list. No CLI
 * `--routes` is passed, so `resolveRoutes` (cli.js 180007) is
 * `config.routes ?? (config.route ? [config.route] : [])`: an environment's
 * `routes: []` wins over an inherited top-level `route`, and `workers_dev`
 * defaults from this list.
 */
export function effectiveRoutes(config) {
  if (Array.isArray(config?.routes)) return config.routes;
  return config?.route === undefined ? [] : [config.route];
}

/**
 * The queue consumers the config declares, in the shape the Queues API returns:
 * wrangler's `max_batch_timeout` is seconds and the API's `max_wait_time_ms`
 * milliseconds, and only the settings the config states are compared.
 */
export function consumerPlan(consumers, script) {
  const plan = [];
  for (const consumer of Array.isArray(consumers) ? consumers : []) {
    const queue = typeof consumer?.queue === 'string' ? consumer.queue.trim() : '';
    if (!queue) continue;
    const settings = {};
    for (const [key, value] of [
      ['batch_size', consumer.max_batch_size],
      ['max_retries', consumer.max_retries],
      ['max_concurrency', consumer.max_concurrency],
      ['retry_delay', consumer.retry_delay],
    ]) {
      if (typeof value === 'number') settings[key] = value;
    }
    if (typeof consumer.max_batch_timeout === 'number') {
      settings.max_wait_time_ms = Math.round(consumer.max_batch_timeout * 1000);
    }
    plan.push({
      queue,
      script,
      settings,
      dead_letter_queue:
        typeof consumer.dead_letter_queue === 'string' ? consumer.dead_letter_queue : null,
    });
  }
  return plan;
}

// `[path, value]` for every leaf, keeping the value's type: an array stays an
// array, so a JSON string that looks like one never equals it.
function leaves(value, prefix = '', out = []) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    out.push([prefix, value]);
    return out;
  }
  for (const key of Object.keys(value).sort()) {
    leaves(value[key], prefix ? `${prefix}.${key}` : key, out);
  }
  return out;
}

// Arrays compare as multisets of their items' JSON; every other value by
// identity. A string is never an array.
function sameLeaf(declared, actual) {
  if (!Array.isArray(declared) && !Array.isArray(actual)) return declared === actual;
  if (!Array.isArray(declared) || !Array.isArray(actual)) return false;
  const items = value => value.map(item => JSON.stringify(item)).sort();
  const one = items(declared);
  const two = items(actual);
  return one.length === two.length && one.every((item, index) => item === two[index]);
}

function readPath(value, path) {
  let current = value;
  for (const key of path.split('.')) {
    if (!current || typeof current !== 'object') return undefined;
    current = current[key];
  }
  return current;
}

function uniqueSorted(values) {
  return [...new Set(values)].sort();
}

function sameSet(left, right) {
  const one = uniqueSorted(left.map(String));
  const two = uniqueSorted(right.map(String));
  return one.length === two.length && one.every((value, index) => value === two[index]);
}

/** Whether a declared consumer plan matches what Cloudflare has configured. */
function sameConsumers(plan, live) {
  return plan.every(wanted => {
    const matches = live.filter(
      entry => entry.script === wanted.script && entry.queue === wanted.queue
    );
    if (matches.length !== 1) return false;
    const actual = matches[0];
    for (const [key, value] of Object.entries(wanted.settings)) {
      if (Number(actual.settings?.[key]) !== Number(value)) return false;
    }
    return (
      wanted.dead_letter_queue === null || actual.dead_letter_queue === wanted.dead_letter_queue
    );
  });
}

/**
 * The difference between the surface the config declares and the surface
 * Cloudflare has applied, or '' when every declared item matches.
 * `expected.routes` must already name the zone each route belongs to. A
 * declared setting with no live value is a mismatch: the comparison fails
 * closed.
 */
export function surfaceMismatch(expected, live) {
  // A surface the deploy applies that the gate does not model: never skip.
  if ((expected.unmodeled ?? []).length > 0) return 'unmodeled-surface';
  if (expected.crons !== null && !sameSet(expected.crons, live.crons ?? []))
    return 'crons-mismatch';
  // A custom-domain list is compared when it declares one; an empty one is not
  // (wrangler never detaches a domain for it).
  if ((expected.domains ?? []).length > 0 && !sameSet(expected.domains, live.domains ?? [])) {
    return 'domains-mismatch';
  }
  if (expected.routes !== null) {
    if (
      !sameSet(
        expected.routes.map(route => `${route.zone_id}|${route.pattern}`),
        (live.routes ?? []).map(route => `${route.zone_id}|${route.pattern}`)
      )
    ) {
      return 'routes-mismatch';
    }
  }
  if (
    expected.consumers !== null &&
    expected.consumers.length > 0 &&
    !sameConsumers(expected.consumers, live.consumers ?? [])
  ) {
    return 'consumers-mismatch';
  }
  const settings = expected.settings ?? {};
  if (settings.logpush !== null && settings.logpush !== live.settings?.logpush) {
    return 'logpush-mismatch';
  }
  for (const [path, value] of settings.observability ?? []) {
    if (!sameLeaf(value, readPath(live.settings?.observability, path))) {
      return 'observability-mismatch';
    }
  }
  if (settings.workers_dev !== null && settings.workers_dev !== live.subdomain?.enabled) {
    return 'subdomain-mismatch';
  }
  if (
    settings.preview_urls !== null &&
    settings.preview_urls !== live.subdomain?.previews_enabled
  ) {
    return 'subdomain-mismatch';
  }
  return '';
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
  execFileSync('pnpm', ['run', 'predeploy'], {
    cwd: workerDir,
    stdio: 'inherit',
    env: childEnv(),
  });
  return true;
}

// Upload parts a config names beside the bundle that the dry-run never writes:
// a service-worker Worker's WebAssembly, text and data bindings are read from
// their own files at upload time. Without their bytes the gate keeps the upload.
const UNWRITTEN_PARTS = ['wasm_modules', 'text_blobs', 'data_blobs'];

/**
 * The entry a `--no-bundle` dry-run wrote. wrangler copies the entry under its
 * base name, read as UTF-8 exactly as the upload reads it, and writes every
 * additional module beside it from the module list the upload sends. A dry-run
 * that did not write this entry, or wrote other bytes, did not produce the
 * upload this deploy makes, so the gate keeps the upload.
 */
export function checkNoBundleEntry(files, entryPath) {
  const name = basename(entryPath);
  const written = files.find(file => file.path.split(sep).join('/') === name);
  if (!written) throw new Error(`the no-bundle dry-run did not write the entry ${name}`);
  const uploaded = Buffer.from(readFileSync(entryPath, 'utf8'), 'utf8');
  if (!written.bytes.equals(uploaded)) {
    throw new Error(`the no-bundle dry-run wrote an entry ${name} that is not the built one`);
  }
}

// The deploy flags for the dry-run, without an `--outdir` and its value: the
// gate supplies its own output directory.
function dryRunFlags(flags) {
  const kept = [];
  for (let index = 0; index < flags.length; index += 1) {
    if (flags[index] === '--outdir') {
      index += 1;
      continue;
    }
    if (!flags[index].startsWith('--outdir=')) kept.push(flags[index]);
  }
  return kept;
}

/**
 * Compute the hash of what this Worker's deploy would upload. Throws when any
 * part cannot be computed; the caller turns that into a deploy.
 */
export function computeBundleHash({ workerDir, args, root, bundleDir }) {
  const parsed = parseDeployArgs(args);
  const wrangler = bundleDir ? '' : resolveWrangler(workerDir);
  if (!bundleDir && !wrangler) throw new Error('wrangler is not installed for this Worker');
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
  const unwritten = UNWRITTEN_PARTS.filter(
    key => config[key] && typeof config[key] === 'object' && Object.keys(config[key]).length > 0
  );
  if (unwritten.length > 0) {
    throw new Error(
      `the config uploads ${unwritten.join(', ')}, which the dry-run does not write; the gate keeps the upload`
    );
  }

  const entry = parsed.entry || String(config.main ?? '');
  const noBundle = parsed.noBundle || config.no_bundle === true;
  // The dry-run's root README.md is attributed from the module root (`base_dir`,
  // else the entry's directory). `--module-root` moves that root, and a bundled
  // `preserve_file_names` can write a nested module at the output root; the
  // gate attributes neither, so it keeps the upload.
  if (parsed.flags.some(flag => flag === '--module-root' || flag.startsWith('--module-root='))) {
    throw new Error('the deploy command sets --module-root; the gate keeps the upload');
  }
  if (!noBundle && config.preserve_file_names === true) {
    throw new Error('a bundled Worker with preserve_file_names; the gate keeps the upload');
  }
  // wrangler resolves the config's `main` to an absolute path; the shape names
  // the entry relative to the Worker, so the checkout path cannot change it.
  const shape = {
    entry:
      noBundle && entry ? relative(workerDir, resolve(workerDir, entry)).split(sep).join('/') : '',
    no_bundle: noBundle,
  };

  let prebuilt = false;
  if (noBundle && !bundleDir) {
    if (!entry) throw new Error('the deploy command names no entry for a no-bundle upload');
    // A Python Worker uploads vendored packages the dry-run does not write.
    if (entry.endsWith('.py')) {
      throw new Error('a Python Worker uploads modules the dry-run does not write');
    }
    const entryPath = resolve(workerDir, entry);
    const assetsBefore = assetFiles(workerDir, config);
    const assetsMissing = assetsBefore.directory !== '' && assetsBefore.files.length === 0;
    if (!existsSync(entryPath) || assetsMissing) {
      // A Worker that uploads a prebuilt entry (cloud-agent-next, pages) has
      // its bundle built by `predeploy`; the deploy job runs the same script,
      // and only a build-only one may run here. The deploy skips it when this
      // built the entry, so the build happens once.
      prebuilt = runPredeploy(workerDir);
      if (!existsSync(entryPath)) throw new Error(`the no-bundle entry ${entry} is not built`);
    }
  }

  // Both shapes hash wrangler's own dry-run output. For `--no-bundle` that is
  // the entry plus every additional module the upload attaches (wrangler's
  // `noBundleWorker` writes the same module list the deploy uploads), so a
  // change to a secondary module alone changes the hash.
  const outdir = bundleDir ?? mkdtempSync(join(tmpdir(), 'deploy-bundle-'));
  try {
    if (!bundleDir) {
      const run = spawnSync(
        process.execPath,
        [
          wrangler,
          'deploy',
          '--dry-run',
          '--outdir',
          outdir,
          ...dryRunFlags(parsed.flags),
          ...(parsed.entry ? [parsed.entry] : []),
        ],
        { cwd: workerDir, encoding: 'utf8', env: childEnv() }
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
    }
    const files = filesUnder(outdir);
    if (files.length === 0) throw new Error('wrangler deploy --dry-run wrote no bundle');
    if (noBundle) checkNoBundleEntry(files, resolve(workerDir, entry));
    // wrangler names additional modules from `base_dir`, else the entry's directory.
    const moduleRoot = config.base_dir
      ? resolve(workerDir, String(config.base_dir))
      : entry
        ? dirname(resolve(workerDir, entry))
        : '';
    const bundle = uploadDigest({
      modules: uploadedFiles(files, { noBundle, moduleRoot }),
      assets: assetFiles(workerDir, config).files,
    });
    return {
      bundle,
      config: configHash,
      hash: bundleHash({ bundle, config: configHash, shape }),
      mode: noBundle ? 'no-bundle' : 'bundled',
      script: scriptName(config),
      account: String(config?.account_id ?? ''),
      surface: expectedSurface(config),
      ...(prebuilt ? { prebuilt: true } : {}),
    };
  } finally {
    if (!bundleDir) rmSync(outdir, { recursive: true, force: true });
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
  constructor(message, status = 0, reason = '') {
    super(message);
    this.status = status;
    this.reason = reason;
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

/**
 * The account the reads run against: the config's `account_id`, else
 * `CLOUDFLARE_ACCOUNT_ID`, else the one account the token can see. A token that
 * sees several and a config that names none deploys rather than guessing the
 * first: another account's Worker is not this deploy's state.
 */
async function accountId(token, configured) {
  if (configured) return String(configured);
  const named = String(process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  if (named) return named;
  const accounts = await api(token, '/accounts?per_page=50');
  const ids = (Array.isArray(accounts) ? accounts : [])
    .map(account => account?.id)
    .filter(Boolean)
    .map(String);
  if (ids.length === 1) return ids[0];
  if (ids.length === 0) throw new LiveReadError('the token sees no account', 0, 'no-account');
  throw new LiveReadError(
    `the token sees ${ids.length} accounts and neither the config nor CLOUDFLARE_ACCOUNT_ID names one`,
    0,
    'ambiguous-account'
  );
}

// A surface read that fails names itself, so the decision line says which one
// could not be confirmed.
async function surfaceRead(surface, run) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof LiveReadError) {
      throw new LiveReadError(
        `${surface}: ${error.message}`,
        error.status,
        `${surface}-unreadable`
      );
    }
    throw error;
  }
}

// A response whose shape is not the documented one is not evidence: the
// surface reads as unreadable and the Worker deploys.
function expectShape(surface, value, check) {
  if (!check(value)) {
    throw new LiveReadError(`${surface}: unexpected response shape`, 0, `${surface}-unreadable`);
  }
  return value;
}

const isArray = value => Array.isArray(value);
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// A declared setting or subdomain has something to read.
function declaredSettings(settings) {
  return Boolean(
    settings &&
    (settings.logpush !== null ||
      settings.workers_dev !== null ||
      settings.preview_urls !== null ||
      (settings.observability ?? []).length > 0)
  );
}

function declaredSubdomain(settings) {
  return Boolean(settings && (settings.workers_dev !== null || settings.preview_urls !== null));
}

/** One worker consumer of a queue, in the shape `consumerPlan` compares. */
function liveConsumer(consumer, queue) {
  const settings = consumer?.settings ?? {};
  return {
    queue:
      typeof consumer?.queue_name === 'string' && consumer.queue_name ? consumer.queue_name : queue,
    script: String(consumer?.script_name ?? ''),
    settings,
    dead_letter_queue:
      typeof consumer?.dead_letter_queue === 'string' ? consumer.dead_letter_queue : null,
  };
}

// Every consumer of the declared queues that belongs to this script. A queue
// the account does not have is a state the deploy would have to create, so it
// deploys (`queue-missing`) instead of reading nothing.
async function readConsumers({ script, account, token, expected }) {
  const listed = expectShape(
    'queues',
    await surfaceRead('queues', () =>
      api(token, `/accounts/${encodeURIComponent(account)}/queues?per_page=100`)
    ),
    isArray
  );
  const ids = new Map();
  for (const queue of listed) {
    if (queue?.queue_name && queue?.queue_id) {
      ids.set(String(queue.queue_name), String(queue.queue_id));
    }
  }
  const consumers = [];
  for (const queue of new Set(expected.consumers.map(entry => entry.queue))) {
    const id = ids.get(queue);
    if (!id) throw new LiveReadError(`no queue ${queue}`, 0, 'queue-missing');
    const entries = expectShape(
      'consumers',
      await surfaceRead('consumers', () =>
        api(
          token,
          `/accounts/${encodeURIComponent(account)}/queues/${encodeURIComponent(id)}/consumers`
        )
      ),
      isArray
    );
    for (const consumer of entries) {
      if (String(consumer?.script_name ?? '') !== script) continue;
      consumers.push(liveConsumer(consumer, queue));
    }
  }
  return consumers;
}

/**
 * Compare the surface the config declares with the one Cloudflare has applied,
 * read with the deploy token. All of it is inside `Workers Scripts Write`
 * (deployments, versions, custom domains, schedules, script settings,
 * subdomain) except zone routes, which need the zone's `Workers Routes Write`
 * — the deploy token holds it on the zones it deploys routes to — and queue
 * consumers, which need `Queues Write`. Returns '' when every declared item
 * matches, else the mismatched or unreadable item.
 */
async function readSurface({ script, account, token, expected }) {
  // A surface the deploy applies that this gate cannot verify: nothing read can
  // prove the state, so the Worker deploys.
  if ((expected.unmodeled ?? []).length > 0) return 'unmodeled-surface';
  const live = {
    domains: [],
    routes: [],
    crons: [],
    consumers: [],
    settings: null,
    subdomain: null,
  };
  let planned = expected;
  if (expected.crons !== null) {
    // Also an explicitly empty list: `triggers.crons: []` is desired state
    // (wrangler PUTs the empty array; an omitted list sends nothing).
    const result = expectShape(
      'crons',
      await surfaceRead('crons', () =>
        api(
          token,
          `/accounts/${encodeURIComponent(account)}/workers/scripts/${encodeURIComponent(script)}/schedules`
        )
      ),
      shape =>
        isObject(shape) &&
        isArray(shape.schedules) &&
        shape.schedules.every(schedule => isObject(schedule) && typeof schedule.cron === 'string')
    );
    live.crons = uniqueSorted(
      result.schedules.map(schedule => String(schedule?.cron ?? '').trim()).filter(Boolean)
    );
  }
  if ((expected.domains ?? []).length > 0 || expected.routes !== null) {
    // One read serves both: the script's attached domains, and the zone ids
    // of the `zone_name` routes beside them (the deploy token has no
    // account-wide zone read).
    const attached = expectShape(
      'domains',
      await surfaceRead('domains', () =>
        api(token, `/accounts/${encodeURIComponent(account)}/workers/domains?per_page=100`)
      ),
      isArray
    );
    live.domains = uniqueSorted(
      attached
        .filter(domain => String(domain?.service ?? '') === script)
        .map(domain => String(domain?.hostname ?? '').trim())
        .filter(Boolean)
    );
    if (expected.routes !== null) {
      const zoneIds = new Map();
      for (const domain of attached) {
        if (domain?.zone_name && domain?.zone_id) {
          zoneIds.set(String(domain.zone_name), String(domain.zone_id));
        }
      }
      const routes = [];
      for (const route of expected.routes) {
        const zone = route.zone_id || zoneIds.get(route.zone_name) || '';
        if (!zone) {
          throw new LiveReadError(
            `routes: no zone id for ${route.zone_name || route.pattern}`,
            0,
            'routes-unreadable'
          );
        }
        routes.push({ zone_id: zone, pattern: route.pattern });
      }
      planned = { ...expected, routes };
      const listed = new Map();
      for (const zone of new Set(routes.map(route => route.zone_id))) {
        listed.set(
          zone,
          expectShape(
            'routes',
            await surfaceRead('routes', () =>
              api(token, `/zones/${encodeURIComponent(zone)}/workers/routes`)
            ),
            isArray
          )
        );
      }
      for (const [zone, entries] of listed) {
        for (const entry of entries) {
          if (String(entry?.script ?? '') !== script) continue;
          live.routes.push({ zone_id: zone, pattern: String(entry?.pattern ?? '') });
        }
      }
    }
  }
  if (expected.consumers !== null && expected.consumers.length > 0) {
    live.consumers = await readConsumers({ script, account, token, expected });
  }
  if (declaredSettings(expected.settings)) {
    const settings = expectShape(
      'settings',
      await surfaceRead('settings', () =>
        api(
          token,
          `/accounts/${encodeURIComponent(account)}/workers/scripts/${encodeURIComponent(script)}/script-settings`
        )
      ),
      isObject
    );
    // The fields this comparison needs must be there as the API documents them.
    if (expected.settings.logpush !== null && typeof settings.logpush !== 'boolean') {
      throw new LiveReadError('settings: no logpush flag', 0, 'settings-unreadable');
    }
    if (expected.settings.observability.length > 0 && !isObject(settings.observability)) {
      throw new LiveReadError('settings: no observability object', 0, 'settings-unreadable');
    }
    live.settings = settings;
  }
  if (declaredSubdomain(expected.settings)) {
    live.subdomain = expectShape(
      'subdomain',
      await surfaceRead('subdomain', () =>
        api(
          token,
          `/accounts/${encodeURIComponent(account)}/workers/scripts/${encodeURIComponent(script)}/subdomain`
        )
      ),
      shape =>
        isObject(shape) &&
        typeof shape.enabled === 'boolean' &&
        typeof shape.previews_enabled === 'boolean'
    );
  }
  return surfaceMismatch(planned, live);
}

/**
 * The live state the decision compares: the tag of the version that serves
 * traffic, and — when the tag matches the computed hash — everything a deploy
 * applies beside the upload. A matching tag alone proves the version, not the
 * config's connections and settings, so a declared surface that differs, or
 * cannot be read, deploys. A transport or HTTP failure throws; a readable state
 * that is not comparable returns its reason instead, and both deploy.
 */
export async function readLive({ script, account, token, expected = null, hash = '' }) {
  if (!token) throw new LiveReadError('no api token', 0, 'no-api-token');
  if (!script) return { tag: '', reason: 'no-script-name', versionId: '' };
  const id = await accountId(token, account);
  const deployments = await api(
    token,
    `/accounts/${encodeURIComponent(id)}/workers/scripts/${encodeURIComponent(script)}/deployments`
  );
  const live = liveVersion(deployments?.deployments ?? deployments);
  if (!live.versionId) return { tag: '', reason: live.reason, versionId: '' };
  const version = await api(
    token,
    `/accounts/${encodeURIComponent(id)}/workers/scripts/${encodeURIComponent(script)}/versions/${encodeURIComponent(live.versionId)}`
  );
  const tagged = versionTag(version);
  if (tagged.reason !== 'live-tag') return { ...tagged, versionId: live.versionId };
  if (expected && hash && tagged.tag === hash) {
    const reason = await readSurface({ script, account: id, token, expected });
    if (reason) return { tag: tagged.tag, reason, versionId: live.versionId };
  }
  return { ...tagged, versionId: live.versionId };
}

// The reason a failed live read prints: the surface it could not read, the
// HTTP status it got, or that the request itself failed. Every one deploys.
export function liveReason(error) {
  if (error instanceof LiveReadError) {
    if (error.reason) return error.reason;
    if (error.status) return `live-read-${error.status}`;
  }
  return 'live-read-error';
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
    if (argsMismatch(options.args ?? 'deploy', environment)) {
      console.error(
        `the deploy arguments do not name ${environment}; refusing to hash another environment's config`
      );
      return 2;
    }
    const result = computeBundleHash({
      workerDir,
      args: options.args ?? 'deploy',
      root: process.cwd(),
    });
    console.log(JSON.stringify({ worker, ...result }));
    writeOutputs({ hash: result.hash, prebuilt: result.prebuilt ? 'true' : '' });
    return 0;
  }

  if (command === 'decide') {
    const args = options.args ?? 'deploy';
    let next = '';
    let computed = {};
    // An empty argument list, or one that does not name this environment, would
    // resolve another environment's config: deploy without hashing anything.
    if (argsMismatch(args, environment)) {
      console.log(
        `::warning::${worker}: the deploy arguments do not name ${environment}; deploying`
      );
      computed = { error: 'args-mismatch' };
    } else {
      try {
        computed = computeBundleHash({
          workerDir,
          args,
          root: process.cwd(),
          bundleDir: options['bundle-dir'],
        });
        next = computed.hash;
      } catch (error) {
        console.log(`::warning::${worker}: no bundle hash (${error.message}); deploying`);
        computed = { error: error.message };
      }
    }
    // The live state is the only previous state: the version Cloudflare serves
    // and, on a matching tag, the surface the deploy applied. Every way of not
    // reading it leaves `reason` set, so the Worker deploys. A manual dispatch
    // deploys whatever the surface says, so it reads the live tag alone.
    const manual = options.manual === 'true';
    let previous = '';
    let readReason = computed.error === 'args-mismatch' ? 'args-mismatch' : '';
    if (HASH.test(next)) {
      try {
        const read = await readLive({
          script: computed.script ?? '',
          account: computed.account ?? '',
          token: process.env.CLOUDFLARE_API_TOKEN ?? '',
          expected: manual ? null : (computed.surface ?? null),
          hash: next,
        });
        previous = read.tag;
        readReason = read.reason === 'live-tag' ? '' : read.reason;
      } catch (error) {
        readReason = liveReason(error);
      }
    }
    // A manual dispatch always deploys: the operator asked for this Worker.
    const verdict = manual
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
      // Set when this step built the no-bundle entry itself: the deploy then
      // skips the same build instead of repeating it.
      prebuilt: computed.prebuilt ? 'true' : '',
    });
    return 0;
  }

  console.error(`unknown command ${command}`);
  return 2;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
