// The bundle-hash gate: a Worker whose upload would be identical to the deployed
// version skips its deploy, and every way of not knowing deploys.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import {
  assetFiles,
  bundleDigest,
  bundleHash,
  computeBundleHash,
  configDigest,
  decide,
  decisionLine,
  isBuildOnlyPredeploy,
  parseDeployArgs,
  parseRecord,
  recordTrust,
  recordEnvironment,
} from './deploy-bundle.mjs';

const hash = seed => `sha256:${seed.repeat(64).slice(0, 64)}`;

const scratch = () => {
  return mkdtempSync(join(tmpdir(), 'deploy-bundle-test-'));
};

const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

// A Worker directory whose `wrangler` is a stub: `unstable_readConfig` returns
// STUB_CONFIG, and `bin/wrangler.js` writes STUB_BUNDLE or exits STUB_EXIT. The
// gate reads both through the same lookups the real Worker install provides.
function stubWorker({ config = {}, bundle = { 'index.js': 'export default {};' }, exit = 0 } = {}) {
  const dir = scratch();
  write(join(dir, 'package.json'), JSON.stringify({ name: 'stub-worker', main: 'src/index.ts' }));
  write(
    join(dir, 'node_modules/wrangler/package.json'),
    JSON.stringify({ name: 'wrangler', version: '4.135.0', main: 'index.js', bin: { wrangler: 'bin/wrangler.js' } })
  );
  write(
    join(dir, 'node_modules/wrangler/index.js'),
    'exports.unstable_readConfig = () => JSON.parse(process.env.STUB_CONFIG || "{}");\n'
  );
  write(
    join(dir, 'node_modules/wrangler/bin/wrangler.js'),
    [
      "const { mkdirSync, writeFileSync } = require('node:fs');",
      "const { dirname, join } = require('node:path');",
      'const outdir = process.argv[process.argv.indexOf("--outdir") + 1];',
      'if (process.env.STUB_EXIT) { console.error("stub failure"); process.exit(1); }',
      'const files = JSON.parse(process.env.STUB_BUNDLE || "{}");',
      'for (const [name, content] of Object.entries(files)) {',
      '  const path = join(outdir, name);',
      '  mkdirSync(dirname(path), { recursive: true });',
      '  writeFileSync(path, content);',
      '}',
      '',
    ].join('\n')
  );
  process.env.STUB_CONFIG = JSON.stringify(config);
  process.env.STUB_BUNDLE = JSON.stringify(bundle);
  process.env.STUB_EXIT = exit ? '1' : '';
  return dir;
}

test('an equal hash skips the deploy and a different hash deploys', () => {
  const live = hash('a');
  assert.deepEqual(decide({ next: live, previous: live }), {
    deploy: false,
    reason: 'bundle-unchanged',
  });
  assert.deepEqual(decide({ next: hash('b'), previous: live }), {
    deploy: true,
    reason: 'bundle-changed',
  });
});

test('a hash that cannot be computed deploys', () => {
  for (const next of ['', undefined, null, 'not-a-hash', 'sha256:xyz']) {
    assert.equal(decide({ next, previous: hash('a') }).deploy, true);
    assert.equal(decide({ next, previous: hash('a') }).reason, 'no-computed-hash');
  }
});

test('a missing or unusable record deploys', () => {
  for (const previous of ['', undefined, null, 'main', 'sha256:abc']) {
    assert.equal(decide({ next: hash('a'), previous }).deploy, true);
    assert.equal(decide({ next: hash('a'), previous }).reason, 'no-usable-record');
  }
});

test('the record reader trusts only a successful deployment that carries a hash', () => {
  assert.deepEqual(parseRecord({ deployments: [], statuses: [] }), {
    hash: '',
    reason: 'no-record',
  });
  assert.equal(
    parseRecord({ deployments: [{ id: 1, description: hash('a') }], statuses: [] }).reason,
    'record-without-status'
  );
  for (const state of ['failure', 'inactive', 'queued', 'in_progress']) {
    const parsed = parseRecord({
      deployments: [{ id: 1, description: hash('a') }],
      statuses: [{ state }],
    });
    assert.equal(parsed.hash, '');
    assert.equal(parsed.reason, `record-${state}`);
  }
  for (const description of ['', 'main', 'sha256:short', undefined]) {
    const parsed = parseRecord({
      deployments: [{ id: 1, description }],
      statuses: [{ state: 'success' }],
    });
    assert.equal(parsed.hash, '');
    assert.equal(parsed.reason, 'record-without-hash');
  }
  assert.deepEqual(
    parseRecord({
      deployments: [{ id: 1, description: hash('a') }],
      statuses: [{ state: 'success' }],
    }),
    { hash: hash('a'), reason: 'record' }
  );
});

test('the record environment separates the Worker and the target environment', () => {
  assert.equal(
    recordEnvironment('services/cloud-agent-next', 'production'),
    'worker-bundle-production-services-cloud-agent-next'
  );
  assert.equal(
    recordEnvironment('services/session-ingest', 'staging'),
    'worker-bundle-staging-services-session-ingest'
  );
  assert.notEqual(
    recordEnvironment('services/sts', 'production'),
    recordEnvironment('services/sts', 'staging')
  );
});

test('a config digest ignores key order, checkout path and local-only keys', () => {
  const config = {
    $schema: 'node_modules/wrangler/config-schema.json',
    name: 'sts',
    main: '/checkout-a/services/sts/src/index.ts',
    compatibility_date: '2026-01-01',
    vars: { B: '2', A: '1' },
    durable_objects: { bindings: [{ name: 'DO', class_name: 'Thing' }] },
  };
  const reordered = {
    durable_objects: { bindings: [{ class_name: 'Thing', name: 'DO' }] },
    vars: { A: '1', B: '2' },
    compatibility_date: '2026-01-01',
    main: '/checkout-b/services/sts/src/index.ts',
    name: 'sts',
    $schema: 'node_modules/wrangler/config-schema.json',
  };
  assert.equal(configDigest(config, '/checkout-a'), configDigest(reordered, '/checkout-b'));
});

test('a config digest changes when a binding, a var or the compatibility date changes', () => {
  const base = {
    name: 'sts',
    compatibility_date: '2026-01-01',
    vars: { A: '1' },
    durable_objects: { bindings: [{ name: 'DO', class_name: 'Thing' }] },
  };
  const digest = configDigest(base, '/checkout');
  assert.notEqual(digest, configDigest({ ...base, vars: { A: '2' } }, '/checkout'));
  assert.notEqual(digest, configDigest({ ...base, compatibility_date: '2026-02-02' }, '/checkout'));
  assert.notEqual(
    digest,
    configDigest(
      { ...base, durable_objects: { bindings: [{ name: 'DO', class_name: 'Other' }] } },
      '/checkout'
    )
  );
});

test('a bundle digest is path-sorted, content-addressed and ignores source maps', () => {
  const files = [
    { path: 'a.js', bytes: Buffer.from('one') },
    { path: 'dir/b.wasm', bytes: Buffer.from('two') },
  ];
  assert.equal(bundleDigest(files), bundleDigest([...files].reverse()));
  assert.notEqual(bundleDigest(files), bundleDigest([files[0], { ...files[1], bytes: Buffer.from('x') }]));
  assert.notEqual(bundleDigest(files), bundleDigest([files[0], { path: 'dir/c.wasm', bytes: files[1].bytes }]));
  assert.equal(
    bundleDigest(files),
    bundleDigest([...files, { path: 'a.js.map', bytes: Buffer.from('first') }])
  );
  // wrangler's own note in the output directory carries the time it ran.
  assert.equal(
    bundleDigest(files),
    bundleDigest([...files, { path: 'README.md', bytes: Buffer.from('generated at 12:00') }])
  );
});

test('the combined hash covers the bundle, the config and the upload shape', () => {
  const base = { bundle: hash('b'), config: hash('c'), shape: { entry: '', no_bundle: false } };
  assert.notEqual(bundleHash(base), bundleHash({ ...base, bundle: hash('d') }));
  assert.notEqual(bundleHash(base), bundleHash({ ...base, config: hash('e') }));
  assert.notEqual(
    bundleHash(base),
    bundleHash({ ...base, shape: { entry: 'dist/worker/index.js', no_bundle: true } })
  );
});

test('the deploy arguments split into entry, flags and environment', () => {
  assert.deepEqual(parseDeployArgs('deploy'), {
    flags: [],
    entry: '',
    noBundle: false,
    env: '',
    config: '',
    outdir: '',
  });
  const staging = parseDeployArgs('deploy --env staging --experimental-provision=false');
  assert.equal(staging.env, 'staging');
  assert.equal(staging.noBundle, false);
  const cloudAgent = parseDeployArgs(
    'deploy --config wrangler.runtime-generated.json dist/worker/index.js --no-bundle --upload-source-maps'
  );
  assert.equal(cloudAgent.config, 'wrangler.runtime-generated.json');
  assert.equal(cloudAgent.entry, 'dist/worker/index.js');
  assert.equal(cloudAgent.noBundle, true);
  assert.deepEqual(cloudAgent.flags, [
    '--config',
    'wrangler.runtime-generated.json',
    '--no-bundle',
    '--upload-source-maps',
  ]);
});

test('only a build-only predeploy may run inside the gate', () => {
  assert.equal(isBuildOnlyPredeploy('pnpm run build'), true);
  assert.equal(isBuildOnlyPredeploy('pnpm run build:wrapper && pnpm run build:worker'), true);
  assert.equal(isBuildOnlyPredeploy('pnpm run build && wrangler d1 migrations apply DB'), false);
  assert.equal(isBuildOnlyPredeploy('pnpm run build && pnpm run migrate'), false);
  assert.equal(isBuildOnlyPredeploy('wrangler deploy'), false);
  assert.equal(isBuildOnlyPredeploy(''), false);
  assert.equal(isBuildOnlyPredeploy('node scripts/migrate.mjs'), false);
});

test('a bundled Worker hashes the dry-run output identically across runs', () => {
  const dir = stubWorker({ config: { name: 'stub', main: 'src/index.ts' } });
  const first = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir });
  const second = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir });
  assert.equal(first.mode, 'bundled');
  assert.equal(first.hash, second.hash);
  assert.match(first.hash, /^sha256:[0-9a-f]{64}$/);
  rmSync(dir, { recursive: true, force: true });
});

test('a changed bundle or a changed config changes the bundled hash', () => {
  const dir = stubWorker({ config: { name: 'stub', main: 'src/index.ts' } });
  const base = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  process.env.STUB_BUNDLE = JSON.stringify({ 'index.js': 'export default { changed: 1 };' });
  const bundleChanged = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  assert.notEqual(base, bundleChanged);
  process.env.STUB_BUNDLE = JSON.stringify({ 'index.js': 'export default {};' });
  process.env.STUB_CONFIG = JSON.stringify({ name: 'stub', main: 'src/index.ts', vars: { A: '1' } });
  const configChanged = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  assert.notEqual(base, configChanged);
  rmSync(dir, { recursive: true, force: true });
});

test('a failed dry-run throws, so the caller deploys', () => {
  const dir = stubWorker({ exit: 1 });
  assert.throws(() => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }), /dry-run failed/);
  rmSync(dir, { recursive: true, force: true });
});

test('the wrangler CLI is found through the manifest, past its exports map', () => {
  // wrangler 4 exports only its manifest: `wrangler/bin/wrangler.js` is refused
  // as a package subpath, so a gate that guesses the layout never hashes.
  const dir = stubWorker({ config: { name: 'exports', main: 'src/index.ts' } });
  write(
    join(dir, 'node_modules/wrangler/package.json'),
    JSON.stringify({
      name: 'wrangler',
      version: '4.135.0',
      main: 'wrangler-dist/cli.js',
      bin: { wrangler: './bin/wrangler.js' },
      exports: { '.': './index.js', './package.json': './package.json' },
    })
  );
  const result = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir });
  assert.equal(result.mode, 'bundled');
  assert.match(result.hash, /^sha256:[0-9a-f]{64}$/);
  rmSync(dir, { recursive: true, force: true });
});

test('a Worker that builds a container image keeps its upload', () => {
  // The deploy builds the image; the gate has no deterministic hash for it, so
  // it must not skip and must not run the build.
  const dir = stubWorker({
    config: { name: 'runner', main: 'src/index.ts', containers: [{ class_name: 'Runner', image: './container/Dockerfile' }] },
  });
  assert.throws(() => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }), /container image/);
  rmSync(dir, { recursive: true, force: true });
});

test('a Worker without wrangler throws, so the caller deploys', () => {
  const dir = scratch();
  write(join(dir, 'package.json'), JSON.stringify({ name: 'no-wrangler' }));
  assert.throws(() => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }), /wrangler is not installed/);
  rmSync(dir, { recursive: true, force: true });
});

test('a no-bundle Worker hashes its entry file and refuses an unbuilt one', () => {
  const dir = stubWorker({ config: { name: 'agent', main: 'src/index.ts' } });
  const entry = join(dir, 'dist/worker/index.js');
  write(entry, 'built once');
  const args = 'deploy dist/worker/index.js --no-bundle';
  const base = computeBundleHash({ workerDir: dir, args, root: dir });
  assert.equal(base.mode, 'no-bundle');
  // A source map beside the entry is not part of the deployed script.
  write(`${entry}.map`, '{}');
  assert.equal(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);
  write(entry, 'built twice');
  assert.notEqual(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);
  rmSync(entry);
  assert.throws(() => computeBundleHash({ workerDir: dir, args, root: dir }), /is not built/);
  rmSync(dir, { recursive: true, force: true });
});

test('a no-bundle Worker with a build-only predeploy gets its entry built', () => {
  const dir = stubWorker({ config: { name: 'pages', main: 'dist/worker.js' } });
  write(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'pages',
      main: 'dist/worker.js',
      scripts: { predeploy: 'node build.js' },
    })
  );
  write(join(dir, 'build.js'), "require('node:fs').mkdirSync('dist', { recursive: true }); require('node:fs').writeFileSync('dist/worker.js', 'built');");
  const result = computeBundleHash({ workerDir: dir, args: 'deploy --no-bundle', root: dir });
  assert.equal(result.mode, 'no-bundle');
  assert.equal(readFileSync(join(dir, 'dist/worker.js'), 'utf8'), 'built');
  rmSync(dir, { recursive: true, force: true });
});

test('the decision line names the Worker, both hashes and the decision', () => {
  const line = decisionLine({
    worker: 'services/sts',
    environment: 'production',
    previous: hash('a'),
    next: hash('a'),
    deploy: false,
    reason: 'bundle-unchanged',
  });
  assert.match(line, /^services\/sts \(production\): previous=sha256:a+ next=sha256:a+ -> skip \(bundle-unchanged\)$/);
  assert.match(
    decisionLine({ worker: 'services/sts', environment: 'production', previous: '', next: '', deploy: true, reason: 'no-computed-hash' }),
    /previous=none next=none -> deploy \(no-computed-hash\)$/
  );
});

test('a change under the assets directory changes the hash', () => {
  // services/pages ships dist/public as assets beside its prebuilt entry: a
  // static file or a _headers change is part of the deployed version.
  const dir = stubWorker({ config: { name: 'pages', main: 'dist/worker/index.js', no_bundle: true } });
  write(join(dir, 'dist/worker/index.js'), 'entry');
  write(join(dir, 'dist/public/index.html'), 'one');
  write(join(dir, 'dist/public/_headers'), '/* cache');
  const config = {
    name: 'pages',
    main: 'dist/worker/index.js',
    no_bundle: true,
    assets: { directory: 'dist/public', binding: 'ASSETS' },
  };
  process.env.STUB_CONFIG = JSON.stringify(config);
  const args = 'deploy --no-bundle';
  const base = computeBundleHash({ workerDir: dir, args, root: dir }).hash;
  assert.equal(assetFiles(dir, config).files.length, 2);
  write(join(dir, 'dist/public/index.html'), 'two');
  assert.notEqual(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base);
  write(join(dir, 'dist/public/index.html'), 'one');
  assert.equal(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base);
  write(join(dir, 'dist/public/_headers'), '/* no-store');
  assert.notEqual(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base);
  rmSync(dir, { recursive: true, force: true });
});

test('a record is trusted only from the pipeline, on an ancestor, from a release run', () => {
  const hash = `sha256:${'a'.repeat(64)}`;
  const deployment = {
    id: 7,
    ref: 'a'.repeat(40),
    description: hash,
    creator: { login: 'github-actions[bot]' },
    payload: { run_id: 42 },
  };
  const status = { state: 'success', creator: { login: 'github-actions[bot]' } };
  const trusted = (overrides = {}) =>
    recordTrust({
      deployment: 'deployment' in overrides ? overrides.deployment : deployment,
      status: overrides.status ?? status,
      targetSha: 'b'.repeat(40),
      isAncestorOf: () => overrides.ancestor ?? true,
      run: () => overrides.run ?? true,
    });

  assert.deepEqual(trusted(), { trusted: true, id: 7, creator: 'github-actions[bot]' });
  assert.equal(trusted({ deployment: { ...deployment, creator: { login: 'octocat' } } }).reason,
    'record-untrusted-creator');
  assert.equal(trusted({ status: { ...status, creator: { login: 'octocat' } } }).reason,
    'record-untrusted-status');
  assert.equal(trusted({ ancestor: false }).reason, 'record-not-an-ancestor');
  assert.equal(trusted({ run: false }).reason, 'record-untrusted-run');
  assert.equal(trusted({ deployment: undefined }).reason, 'no-record');
});

test('the hash covers every setting wrangler uploads, logpush included', () => {
  // The config half is the whole resolved document, so a setting with no code
  // path of its own (logpush, observability, limits, placement, routes) still
  // changes the hash. A logpush-only pull request must not be skipped.
  const base = { name: 'sts', main: 'src/index.ts', logpush: false };
  const digest = configDigest(base, '/checkout');
  assert.notEqual(digest, configDigest({ ...base, logpush: true }, '/checkout'));
  assert.notEqual(
    digest,
    configDigest({ ...base, observability: { enabled: true, head_sampling_rate: 0.1 } }, '/checkout')
  );
  assert.notEqual(digest, configDigest({ ...base, limits: { cpu_ms: 30000 } }, '/checkout'));
  assert.notEqual(digest, configDigest({ ...base, placement: { mode: 'smart' } }, '/checkout'));
  assert.notEqual(
    digest,
    configDigest({ ...base, routes: [{ pattern: 'x.kiloapps.io/*', zone_name: 'kiloapps.io' }] }, '/checkout')
  );
});
