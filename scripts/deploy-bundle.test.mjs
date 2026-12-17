// The bundle-hash gate: a Worker whose upload would be identical to the deployed
// version skips its deploy, and every way of not knowing deploys.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  HASH_PATTERN,
  argsMismatch,
  assetFiles,
  base32,
  bundleDigest,
  bundleHash,
  computeBundleHash,
  configDigest,
  consumerPlan,
  decide,
  decisionLine,
  effectiveRoutes,
  expectedSurface,
  isBuildOnlyPredeploy,
  liveReason,
  liveVersion,
  parseDeployArgs,
  readLive,
  scriptName,
  surfaceMismatch,
  uploadDigest,
  uploadedFiles,
  versionTag,
} from './deploy-bundle.mjs';

// A canonical tag: `sha256-`, 51 base32 characters, then `a` or `q`.
const hash = seed => `sha256-${seed.repeat(51).slice(0, 51)}a`;

// wrangler's note at the root of every dry-run output directory, in the exact
// form it writes (a different moment each run).
const NOTE =
  'This folder contains the built output assets for the worker "stub" generated at 2026-11-28T12:00:00.000Z.';
const LATER_NOTE = NOTE.replace('12:00:00.000Z', '12:05:00.000Z');

const scratch = () => {
  return mkdtempSync(join(tmpdir(), 'deploy-bundle-test-'));
};

const write = (path, content) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};

// A Worker directory whose `wrangler` is a stub: `unstable_readConfig` returns
// STUB_CONFIG, and `bin/wrangler.js` exits STUB_EXIT or writes the dry-run
// output: STUB_BUNDLE for a bundled deploy; for `--no-bundle`, as wrangler does,
// the entry under its base name and the additional modules in STUB_MODULES
// (STUB_SKIP_ENTRY leaves the entry out, STUB_ENTRY replaces its bytes). The
// gate reads both through the same lookups the real Worker install provides.
function stubWorker({ config = {}, bundle = { 'index.js': 'export default {};' }, exit = 0 } = {}) {
  const dir = scratch();
  write(join(dir, 'package.json'), JSON.stringify({ name: 'stub-worker', main: 'src/index.ts' }));
  write(
    join(dir, 'node_modules/wrangler/package.json'),
    JSON.stringify({
      name: 'wrangler',
      version: '4.135.0',
      main: 'index.js',
      bin: { wrangler: 'bin/wrangler.js' },
    })
  );
  write(
    join(dir, 'node_modules/wrangler/index.js'),
    'exports.unstable_readConfig = () => JSON.parse(process.env.STUB_CONFIG || "{}");\n'
  );
  write(
    join(dir, 'node_modules/wrangler/bin/wrangler.js'),
    [
      "const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');",
      "const { basename, dirname, join } = require('node:path');",
      'const args = process.argv.slice(2);',
      'const outdir = args[args.indexOf("--outdir") + 1];',
      'if (process.env.CLOUDFLARE_API_TOKEN) { console.error("deploy token visible"); process.exit(1); }',
      'if (process.env.STUB_EXIT) { console.error("stub failure"); process.exit(1); }',
      'const config = JSON.parse(process.env.STUB_CONFIG || "{}");',
      'const positional = [];',
      'for (let index = 1; index < args.length; index += 1) {',
      '  if (["--outdir", "--env", "--config"].includes(args[index])) { index += 1; continue; }',
      '  if (!args[index].startsWith("--")) positional.push(args[index]);',
      '}',
      'const noBundle = args.includes("--no-bundle") || config.no_bundle === true;',
      'const output = (name, content) => {',
      '  const path = join(outdir, name);',
      '  mkdirSync(dirname(path), { recursive: true });',
      '  writeFileSync(path, content);',
      '};',
      'if (noBundle) {',
      '  const entry = positional.at(-1) || config.main;',
      '  if (!process.env.STUB_SKIP_ENTRY) {',
      '    output(basename(entry), process.env.STUB_ENTRY || readFileSync(entry, "utf8"));',
      '  }',
      '}',
      'const files = JSON.parse((noBundle ? process.env.STUB_MODULES : process.env.STUB_BUNDLE) || "{}");',
      'for (const [name, content] of Object.entries(files)) output(name, content);',
      '',
    ].join('\n')
  );
  process.env.STUB_CONFIG = JSON.stringify(config);
  process.env.STUB_BUNDLE = JSON.stringify(bundle);
  process.env.STUB_MODULES = '{}';
  process.env.STUB_SKIP_ENTRY = '';
  process.env.STUB_ENTRY = '';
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
  for (const next of [
    '',
    undefined,
    null,
    'not-a-hash',
    'sha256:xyz',
    `sha256:${'a'.repeat(64)}`,
  ]) {
    assert.equal(decide({ next, previous: hash('a') }).deploy, true);
    assert.equal(decide({ next, previous: hash('a') }).reason, 'no-computed-hash');
  }
});

test('a missing or unusable live tag deploys', () => {
  // The 71-character `sha256:<hex>` form is no tag an upload could write.
  for (const previous of ['', undefined, null, 'main', 'sha256:abc', `sha256:${'a'.repeat(64)}`]) {
    assert.equal(decide({ next: hash('a'), previous }).deploy, true);
    assert.equal(decide({ next: hash('a'), previous }).reason, 'no-live-tag');
  }
});

test('the tag is the full sha256 in base32 and fits a version tag', () => {
  // RFC 4648 test vectors, lower case and unpadded.
  for (const [text, encoded] of [
    ['', ''],
    ['f', 'my'],
    ['fo', 'mzxq'],
    ['foo', 'mzxw6'],
    ['foob', 'mzxw6yq'],
    ['fooba', 'mzxw6ytb'],
    ['foobar', 'mzxw6ytboi'],
  ]) {
    assert.equal(base32(Buffer.from(text)), encoded);
  }
  const parts = { bundle: 'b', config: 'c', shape: { entry: '', no_bundle: false } };
  const tag = bundleHash(parts);
  const digest = createHash('sha256')
    .update(['bundle=b', 'config=c', `shape=${JSON.stringify(parts.shape)}`].join('\n'))
    .digest();
  assert.equal(tag, `sha256-${base32(digest)}`);
  assert.equal(tag.length, 59);
  assert.ok(tag.length <= 64, 'a Worker version tag holds at most 64 characters');
  assert.match(tag, HASH_PATTERN);
  assert.equal(decide({ next: tag, previous: tag }).deploy, false);
  // Every bit is kept: digests that differ only in the last bit give two tags.
  const flipped = Buffer.from(digest);
  flipped[31] ^= 1;
  assert.notEqual(`sha256-${base32(flipped)}`, tag);
  assert.match(`sha256-${base32(flipped)}`, HASH_PATTERN);
  // Upper case, padding, and a final character that carries pad bits are not tags.
  assert.doesNotMatch(tag.toUpperCase(), HASH_PATTERN);
  assert.doesNotMatch(`${tag}====`, HASH_PATTERN);
  assert.doesNotMatch(`${tag.slice(0, -1)}b`, HASH_PATTERN);
});

test('the deploy arguments must name the decision environment', () => {
  // Empty, or an `--env` that does not match, would resolve another
  // environment's config; both deploy with `args-mismatch`.
  assert.equal(argsMismatch('', 'production'), true);
  assert.equal(argsMismatch('   ', 'staging'), true);
  assert.equal(argsMismatch(undefined, 'production'), true);
  assert.equal(argsMismatch('deploy', 'production'), false);
  assert.equal(argsMismatch('deploy', 'staging'), true, 'no --env resolves production');
  assert.equal(argsMismatch('deploy --env staging', 'staging'), false);
  assert.equal(argsMismatch('deploy --env=staging', 'staging'), false);
  assert.equal(
    argsMismatch('deploy --env staging --config wrangler.runtime-generated.json', 'staging'),
    false
  );
  assert.equal(argsMismatch('deploy --env production', 'staging'), true);
  assert.equal(argsMismatch('deploy --env production', 'production'), false);
  // A refused input outranks a missing hash.
  assert.deepEqual(decide({ next: '', previous: '', reason: 'args-mismatch' }), {
    deploy: true,
    reason: 'args-mismatch',
  });
});

test('an empty or wrong-environment --args deploys without hashing', () => {
  const dir = scratch();
  const output = join(dir, 'output');
  const summary = join(dir, 'summary');
  const script = new URL('./deploy-bundle.mjs', import.meta.url).pathname;
  const decideWith = (environment, args) => {
    writeFileSync(output, '');
    const result = spawnSync(
      process.execPath,
      [script, 'decide', '--worker', 'stub', '--environment', environment, '--args', args],
      {
        cwd: dir,
        encoding: 'utf8',
        env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
      }
    );
    return { ...result, outputs: readFileSync(output, 'utf8') };
  };
  try {
    for (const [environment, args] of [
      ['staging', ''],
      ['staging', '   '],
      ['staging', 'deploy'],
      ['staging', 'deploy --env production'],
      ['production', 'deploy --env staging'],
    ]) {
      const result = decideWith(environment, args);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /-> deploy \(args-mismatch\)/, `${environment}: ${args}`);
      assert.match(result.outputs, /^deploy=true$/m, `${environment}: ${args}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a live read that fails deploys and names the failure', () => {
  // Every way of not reading the live tag: an HTTP error, a transport error, a
  // deployment state the gate cannot compare, and an annotation that is not a
  // bundle hash. None may skip.
  for (const reason of [
    'live-read-403',
    'live-read-404',
    'live-read-error',
    'no-script-name',
    'no-live-deployment',
    'deployment-without-version',
    'deployment-split',
    'no-live-tag',
    'tag-not-a-bundle-hash',
  ]) {
    assert.deepEqual(decide({ next: hash('a'), previous: '', reason }), { deploy: true, reason });
    // A reason outranks a matching tag: a partial read is not evidence.
    assert.deepEqual(decide({ next: hash('a'), previous: hash('a'), reason }), {
      deploy: true,
      reason,
    });
  }
});

test('the live version is the single 100% entry of the serving deployment', () => {
  assert.deepEqual(liveVersion([]), { versionId: '', reason: 'no-live-deployment' });
  assert.deepEqual(liveVersion(undefined), { versionId: '', reason: 'no-live-deployment' });
  assert.deepEqual(liveVersion([{ id: 'd1' }]), {
    versionId: '',
    reason: 'deployment-without-version',
  });
  assert.deepEqual(
    liveVersion([
      {
        versions: [
          { version_id: 'v1', percentage: 90 },
          { version_id: 'v2', percentage: 10 },
        ],
      },
    ]),
    { versionId: '', reason: 'deployment-split' }
  );
  // Cloudflare returns the serving deployment first; a later entry is history.
  assert.deepEqual(
    liveVersion([
      { versions: [{ version_id: 'v2', percentage: 100 }] },
      { versions: [{ version_id: 'old', percentage: 100 }] },
    ]),
    { versionId: 'v2', reason: 'live' }
  );
});

test('only a version workers/tag annotation is a bundle hash', () => {
  assert.deepEqual(versionTag({ annotations: { 'workers/tag': hash('a') } }), {
    tag: hash('a'),
    reason: 'live-tag',
  });
  assert.deepEqual(versionTag({ annotations: { 'workers/tag': ` ${hash('a')} ` } }), {
    tag: hash('a'),
    reason: 'live-tag',
  });
  assert.deepEqual(versionTag({}), { tag: '', reason: 'no-live-tag' });
  assert.deepEqual(versionTag({ annotations: {} }), { tag: '', reason: 'no-live-tag' });
  assert.deepEqual(versionTag({ annotations: { 'workers/tag': '' } }), {
    tag: '',
    reason: 'no-live-tag',
  });
  assert.deepEqual(versionTag({ annotations: { 'workers/tag': 'main' } }), {
    tag: '',
    reason: 'tag-not-a-bundle-hash',
  });
  assert.deepEqual(versionTag({ annotations: { 'workers/message': hash('a') } }), {
    tag: '',
    reason: 'no-live-tag',
  });
});

test('the script name is the config name read for the environment', () => {
  // `unstable_readConfig` appends the environment to an inherited name, so the
  // merged name is the script Cloudflare serves for that environment.
  assert.equal(scriptName({ name: 'session-ingest' }), 'session-ingest');
  assert.equal(scriptName({ name: 'audit-relay-staging' }), 'audit-relay-staging');
  assert.equal(scriptName({}), '');
  assert.equal(scriptName(undefined), '');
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

test('a bundle digest is path-sorted and content-addressed', () => {
  const files = [
    { path: 'a.js', bytes: Buffer.from('one') },
    { path: 'dir/b.wasm', bytes: Buffer.from('two') },
  ];
  assert.equal(bundleDigest(files), bundleDigest([...files].reverse()));
  assert.notEqual(
    bundleDigest(files),
    bundleDigest([files[0], { ...files[1], bytes: Buffer.from('x') }])
  );
  assert.notEqual(
    bundleDigest(files),
    bundleDigest([files[0], { path: 'dir/c.wasm', bytes: files[1].bytes }])
  );
  // The digest hashes what it is given: the dry-run filter is a separate step,
  // so an asset named like a generated file is still addressed.
  assert.notEqual(
    bundleDigest(files),
    bundleDigest([...files, { path: 'a.js.map', bytes: Buffer.from('{}') }])
  );
});

test('only the dry-run output drops the files a deploy never uploads', () => {
  // The filter runs on the dry-run output alone: there every `.map` of a
  // bundled script is the generated source map, and a root `README.md` holding
  // wrangler's note is that note.
  const files = [
    { path: 'index.js', bytes: Buffer.from('one') },
    { path: 'index.js.map', bytes: Buffer.from('{"version":3}') },
    { path: 'chunks/a.js.map', bytes: Buffer.from('{"version":3}') },
    { path: 'README.md', bytes: Buffer.from(NOTE) },
    { path: 'docs/README.md', bytes: Buffer.from('a bundle input') },
  ];
  assert.deepEqual(
    uploadedFiles(files).map(file => file.path),
    ['index.js', 'docs/README.md']
  );
  // A `--no-bundle` dry-run writes no source map: a `.map` there is a module a
  // rule selected. A root README.md that is not the note is a module too.
  assert.deepEqual(
    uploadedFiles(files, { noBundle: true }).map(file => file.path),
    ['index.js', 'index.js.map', 'chunks/a.js.map', 'docs/README.md']
  );
  assert.deepEqual(
    uploadedFiles([{ path: 'README.md', bytes: Buffer.from('# a Text module') }]).map(
      file => file.path
    ),
    ['README.md']
  );
  // Only the note's exact form is the note: the prefix alone is hashed.
  assert.deepEqual(
    uploadedFiles([
      {
        path: 'README.md',
        bytes: Buffer.from('This folder contains the built output assets for the worker, and more'),
      },
    ]).map(file => file.path),
    ['README.md']
  );
});

test('the root README.md is dropped only when it is provably wrangler’s note', () => {
  const moduleRoot = scratch();
  const source = join(moduleRoot, 'README.md');
  const kept = bytes =>
    uploadedFiles([{ path: 'README.md', bytes: Buffer.from(bytes) }], {
      noBundle: true,
      moduleRoot,
    }).map(file => file.path);
  try {
    // No README.md in the module root: no module can have the name.
    assert.deepEqual(kept(NOTE), []);
    // The module root has one, and wrangler did not attach it: the note stays.
    write(source, '# notes');
    assert.deepEqual(kept(NOTE), []);
    // A rule attached it, so it overwrote the note: its bytes are hashed.
    assert.deepEqual(kept('# notes'), ['README.md']);
    // A module that reads exactly like the note is still the module.
    write(source, NOTE);
    assert.deepEqual(kept(NOTE), ['README.md']);
    // The note of a later run beside a note-like module cannot be attributed.
    assert.throws(() => kept(LATER_NOTE), /cannot be told apart/);
    // Bytes that are neither the module nor the note cannot be attributed.
    write(source, '# notes');
    assert.throws(() => kept('# other'), /cannot be told apart/);
  } finally {
    rmSync(moduleRoot, { recursive: true, force: true });
  }
});

test('a module and an asset with the same path and bytes digest apart', () => {
  const bytes = Buffer.from('same');
  assert.notEqual(
    uploadDigest({ modules: [{ path: 'assets/x.txt', bytes }], assets: [] }),
    uploadDigest({ modules: [], assets: [{ path: 'x.txt', bytes }] })
  );
  assert.notEqual(
    uploadDigest({ modules: [{ path: 'x.txt', bytes }], assets: [] }),
    uploadDigest({ modules: [], assets: [{ path: 'x.txt', bytes }] })
  );

  // The same bytes moved from an asset to a module `assets/x.txt`, with the
  // config, entry and every other file unchanged, is a different upload.
  const config = {
    name: 'pages',
    main: 'dist/worker/index.js',
    no_bundle: true,
    assets: { directory: 'dist/public', binding: 'ASSETS' },
  };
  const dir = stubWorker({ config });
  write(join(dir, 'dist/worker/index.js'), 'entry');
  write(join(dir, 'dist/public/index.html'), 'page');
  process.env.STUB_MODULES = JSON.stringify({ 'assets/x.txt': 'same' });
  const asModule = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  process.env.STUB_MODULES = '{}';
  write(join(dir, 'dist/public/x.txt'), 'same');
  const asAsset = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  assert.notEqual(asModule, asAsset);
  rmSync(dir, { recursive: true, force: true });
});

test('a generated map in the dry-run output is ignored and an asset named one is not', () => {
  const dir = stubWorker({ config: { name: 'stub', main: 'src/index.ts' } });
  const base = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  // wrangler writes the source map and its own note beside the bundle; neither
  // is uploaded, and both carry the checkout path or the time it ran.
  process.env.STUB_BUNDLE = JSON.stringify({
    'index.js': 'export default {};',
    'index.js.map': '{"version":3,"sources":["/checkout/src/index.ts"]}',
    'README.md': NOTE,
  });
  assert.equal(computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash, base);

  // The same names under assets.directory are uploaded files.
  process.env.STUB_CONFIG = JSON.stringify({
    name: 'stub',
    main: 'src/index.ts',
    assets: { directory: 'public' },
  });
  const assets = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  write(join(dir, 'public/index.js.map'), '{}');
  const withMap = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  write(join(dir, 'public/README.md'), 'static readme');
  const withReadme = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  assert.notEqual(withMap, assets, 'an asset named like a map changes the hash');
  assert.notEqual(withReadme, withMap, 'an asset named README.md changes the hash');
  rmSync(dir, { recursive: true, force: true });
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
  assert.match(first.hash, HASH_PATTERN);
  rmSync(dir, { recursive: true, force: true });
});

test('decide fingerprints the verified modules without invoking a Wrangler build', () => {
  const bundle = { 'index.js': 'export default {};', 'policy.yaml': 'fixture: true\n' };
  const dir = stubWorker({ config: { name: 'stub', main: 'src/index.ts' }, bundle });
  try {
    const expected = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
    const bundleDir = join(dir, 'verified');
    for (const [name, bytes] of Object.entries(bundle)) write(join(bundleDir, name), bytes);
    const output = join(dir, 'outputs');
    const result = spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./deploy-bundle.mjs', import.meta.url)),
        'decide',
        '--worker',
        '.',
        '--bundle-dir',
        bundleDir,
      ],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_WORKSPACE: dir,
          GITHUB_OUTPUT: output,
          GITHUB_STEP_SUMMARY: '',
          CLOUDFLARE_API_TOKEN: '',
          STUB_EXIT: '1',
        },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.ok(readFileSync(output, 'utf8').split('\n').includes(`hash=${expected}`), result.stdout);
    assert.equal(readFileSync(join(bundleDir, 'policy.yaml'), 'utf8'), bundle['policy.yaml']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a changed bundle or a changed config changes the bundled hash', () => {
  const dir = stubWorker({ config: { name: 'stub', main: 'src/index.ts' } });
  const base = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  process.env.STUB_BUNDLE = JSON.stringify({ 'index.js': 'export default { changed: 1 };' });
  const bundleChanged = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  assert.notEqual(base, bundleChanged);
  process.env.STUB_BUNDLE = JSON.stringify({ 'index.js': 'export default {};' });
  process.env.STUB_CONFIG = JSON.stringify({
    name: 'stub',
    main: 'src/index.ts',
    vars: { A: '1' },
  });
  const configChanged = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
  assert.notEqual(base, configChanged);
  rmSync(dir, { recursive: true, force: true });
});

test('a failed dry-run throws, so the caller deploys', () => {
  const dir = stubWorker({ exit: 1 });
  assert.throws(
    () => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }),
    /dry-run failed/
  );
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
  assert.match(result.hash, HASH_PATTERN);
  rmSync(dir, { recursive: true, force: true });
});

test('a Worker that builds a container image keeps its upload', () => {
  // The deploy builds the image; the gate has no deterministic hash for it, so
  // it must not skip and must not run the build.
  const dir = stubWorker({
    config: {
      name: 'runner',
      main: 'src/index.ts',
      containers: [{ class_name: 'Runner', image: './container/Dockerfile' }],
    },
  });
  assert.throws(
    () => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }),
    /container image/
  );
  rmSync(dir, { recursive: true, force: true });
});

test('a Worker without wrangler throws, so the caller deploys', () => {
  const dir = scratch();
  write(join(dir, 'package.json'), JSON.stringify({ name: 'no-wrangler' }));
  assert.throws(
    () => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }),
    /wrangler is not installed/
  );
  rmSync(dir, { recursive: true, force: true });
});

test('a no-bundle Worker hashes its entry file and refuses an unbuilt one', () => {
  const dir = stubWorker({ config: { name: 'agent', main: 'src/index.ts' } });
  const entry = join(dir, 'dist/worker/index.js');
  write(entry, 'built once');
  const args = 'deploy dist/worker/index.js --no-bundle';
  const base = computeBundleHash({ workerDir: dir, args, root: dir });
  assert.equal(base.mode, 'no-bundle');
  assert.match(base.hash, HASH_PATTERN);
  // This step built nothing, so the deploy still runs its predeploy.
  assert.equal(base.prebuilt, undefined);
  // A source map beside the entry is not part of the deployed script.
  write(`${entry}.map`, '{}');
  assert.equal(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);
  write(entry, 'built twice');
  assert.notEqual(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);
  rmSync(entry);
  assert.throws(() => computeBundleHash({ workerDir: dir, args, root: dir }), /is not built/);
  rmSync(dir, { recursive: true, force: true });
});

test('a no-bundle hash covers every additional module the dry-run writes', () => {
  // Pages uploads dist/worker/automerge.wasm beside its entry: a release that
  // changes only that module must not reuse the live tag.
  const dir = stubWorker({
    config: { name: 'pages', main: 'dist/worker/index.js', no_bundle: true },
  });
  write(join(dir, 'dist/worker/index.js'), 'entry');
  const modules = { 'automerge.wasm': 'wasm one', 'chunks/a.js': 'chunk one' };
  process.env.STUB_MODULES = JSON.stringify(modules);
  const args = 'deploy';
  const base = computeBundleHash({ workerDir: dir, args, root: dir });
  assert.equal(base.mode, 'no-bundle');
  assert.equal(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);
  process.env.STUB_MODULES = JSON.stringify({ ...modules, 'automerge.wasm': 'wasm two' });
  assert.notEqual(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);
  process.env.STUB_MODULES = JSON.stringify({ ...modules, 'chunks/a.js': 'chunk two' });
  assert.notEqual(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);
  process.env.STUB_MODULES = JSON.stringify(modules);
  assert.equal(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);
  rmSync(dir, { recursive: true, force: true });
});

test('a no-bundle dry-run that did not write the built entry keeps the upload', () => {
  const dir = stubWorker({
    config: { name: 'pages', main: 'dist/worker/index.js', no_bundle: true },
  });
  write(join(dir, 'dist/worker/index.js'), 'entry');
  process.env.STUB_MODULES = JSON.stringify({ 'automerge.wasm': 'wasm' });
  process.env.STUB_SKIP_ENTRY = '1';
  assert.throws(
    () => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }),
    /did not write the entry index\.js/
  );
  process.env.STUB_SKIP_ENTRY = '';
  process.env.STUB_ENTRY = 'another entry';
  assert.throws(
    () => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }),
    /not the built one/
  );
  rmSync(dir, { recursive: true, force: true });
});

test('upload parts the dry-run does not write keep the upload', () => {
  for (const [key, value] of [
    ['wasm_modules', { MODULE: 'module.wasm' }],
    ['text_blobs', { TEXT: 'notes.txt' }],
    ['data_blobs', { DATA: 'data.bin' }],
  ]) {
    const dir = stubWorker({ config: { name: 'legacy', main: 'src/index.js', [key]: value } });
    assert.throws(
      () => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }),
      new RegExp(`uploads ${key}`)
    );
    rmSync(dir, { recursive: true, force: true });
  }
  const dir = stubWorker({ config: { name: 'python', main: 'src/entry.py', no_bundle: true } });
  write(join(dir, 'src/entry.py'), 'print(1)');
  assert.throws(
    () => computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }),
    /Python Worker/
  );
  rmSync(dir, { recursive: true, force: true });
});

test('a layout whose README.md the gate cannot attribute offers no hash', () => {
  // A bundled `preserve_file_names` can write a nested README.md at the output
  // root, and `--module-root` moves the root the gate attributes it from:
  // neither yields a hash, so the caller deploys (`no-computed-hash`).
  const bundled = stubWorker({
    config: { name: 'stub', main: 'src/index.ts', preserve_file_names: true },
  });
  process.env.STUB_BUNDLE = JSON.stringify({ 'index.js': 'export default {};', 'README.md': NOTE });
  assert.throws(
    () => computeBundleHash({ workerDir: bundled, args: 'deploy', root: bundled }),
    /preserve_file_names; the gate keeps the upload/
  );
  process.env.STUB_CONFIG = JSON.stringify({ name: 'stub', main: 'src/index.ts' });
  for (const args of ['deploy --module-root src', 'deploy --module-root=src']) {
    assert.throws(
      () => computeBundleHash({ workerDir: bundled, args, root: bundled }),
      /--module-root; the gate keeps the upload/,
      args
    );
  }
  rmSync(bundled, { recursive: true, force: true });

  const prebuilt = stubWorker({
    config: {
      name: 'pages',
      main: 'dist/worker/index.js',
      no_bundle: true,
      preserve_file_names: true,
    },
  });
  write(join(prebuilt, 'dist/worker/index.js'), 'entry');
  for (const args of ['deploy --module-root dist/worker', 'deploy --module-root=dist/worker']) {
    assert.throws(
      () => computeBundleHash({ workerDir: prebuilt, args, root: prebuilt }),
      /--module-root; the gate keeps the upload/,
      args
    );
  }
  // `preserve_file_names` names bundled modules only: a no-bundle upload still hashes.
  assert.match(
    computeBundleHash({ workerDir: prebuilt, args: 'deploy', root: prebuilt }).hash,
    HASH_PATTERN
  );
  rmSync(prebuilt, { recursive: true, force: true });
  assert.deepEqual(decide({ next: '', previous: hash('a') }), {
    deploy: true,
    reason: 'no-computed-hash',
  });
});

test('the no-bundle shape names the entry relative to the Worker', () => {
  // wrangler resolves `main` to an absolute path; two checkouts hash alike.
  const checkout = () => {
    const dir = stubWorker({ config: { name: 'pages', no_bundle: true } });
    write(join(dir, 'dist/worker/index.js'), 'entry');
    process.env.STUB_CONFIG = JSON.stringify({
      name: 'pages',
      no_bundle: true,
      main: join(dir, 'dist/worker/index.js'),
    });
    const result = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir }).hash;
    rmSync(dir, { recursive: true, force: true });
    return result;
  };
  assert.equal(checkout(), checkout());
});

// The pinned wrangler the ci-wiring job installs (the usage-ingest closure, the
// version services/pages deploys with) running the real no-bundle dry-run on a
// Pages-shaped Worker: an entry that imports a WebAssembly module (attached by
// wrangler's default rules) and a second JavaScript module (attached only
// through a rule; without one wrangler uploads no `.js` beside the entry). Only
// those secondary modules change, and each change must change the hash; the
// unchanged build must hash alike so it stays skippable.
test('the real wrangler no-bundle dry-run hashes every uploaded module', () => {
  const dir = scratch();
  const metrics = process.env.WRANGLER_SEND_METRICS;
  process.env.WRANGLER_SEND_METRICS = 'false';
  try {
    symlinkSync(
      fileURLToPath(new URL('../services/usage-ingest/node_modules', import.meta.url)),
      join(dir, 'node_modules')
    );
    write(join(dir, 'package.json'), JSON.stringify({ name: 'no-bundle-fixture', private: true }));
    write(
      join(dir, 'wrangler.jsonc'),
      JSON.stringify({
        name: 'no-bundle-fixture',
        main: 'dist/worker/index.js',
        no_bundle: true,
        compatibility_date: '2026-10-01',
        rules: [{ type: 'ESModule', globs: ['**/*.js'] }],
      })
    );
    write(
      join(dir, 'dist/worker/index.js'),
      [
        "import automerge from './automerge.wasm';",
        "import { label } from './chunk.js';",
        'export default {',
        '  fetch() {',
        '    return new Response(`${label} ${automerge instanceof WebAssembly.Module}`);',
        '  },',
        '};',
        '',
      ].join('\n')
    );
    const wasm = join(dir, 'dist/worker/automerge.wasm');
    const chunk = join(dir, 'dist/worker/chunk.js');
    // The smallest module, then the same with one custom section.
    const empty = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const marked = Buffer.concat([empty, Buffer.from([0x00, 0x04, 0x03, 0x6e, 0x65, 0x77])]);
    write(wasm, empty);
    write(chunk, "export const label = 'one';\n");
    // No rule attaches a README.md in the module root, so the dry-run's root
    // README.md is wrangler's note, with a new moment each run: it is dropped,
    // and an unchanged build still hashes alike.
    write(join(dir, 'dist/worker/README.md'), '# notes beside the entry\n');
    const args = 'deploy';
    const base = computeBundleHash({ workerDir: dir, args, root: dir });
    assert.equal(base.mode, 'no-bundle');
    assert.match(base.hash, HASH_PATTERN);
    assert.equal(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);

    write(wasm, marked);
    assert.notEqual(
      computeBundleHash({ workerDir: dir, args, root: dir }).hash,
      base.hash,
      'a WebAssembly module alone changes the hash'
    );
    write(wasm, empty);
    write(chunk, "export const label = 'two';\n");
    assert.notEqual(
      computeBundleHash({ workerDir: dir, args, root: dir }).hash,
      base.hash,
      'a second JavaScript module alone changes the hash'
    );
    write(chunk, "export const label = 'one';\n");
    assert.equal(computeBundleHash({ workerDir: dir, args, root: dir }).hash, base.hash);
  } finally {
    if (metrics === undefined) delete process.env.WRANGLER_SEND_METRICS;
    else process.env.WRANGLER_SEND_METRICS = metrics;
    rmSync(dir, { recursive: true, force: true });
  }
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
  write(
    join(dir, 'build.js'),
    "require('node:fs').mkdirSync('dist', { recursive: true }); require('node:fs').writeFileSync('dist/worker.js', 'built');"
  );
  const result = computeBundleHash({ workerDir: dir, args: 'deploy --no-bundle', root: dir });
  assert.equal(result.mode, 'no-bundle');
  assert.equal(result.prebuilt, true, 'the deploy skips the build this step ran');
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
  assert.match(
    line,
    /^services\/sts \(production\): previous=live:sha256-a+ next=sha256-a+ -> skip \(bundle-unchanged\)$/
  );
  assert.match(
    decisionLine({
      worker: 'services/sts',
      environment: 'production',
      previous: '',
      next: '',
      deploy: true,
      reason: 'no-computed-hash',
    }),
    /previous=live:none next=none -> deploy \(no-computed-hash\)$/
  );
});

test('a change under the assets directory changes the hash', () => {
  // services/pages ships dist/public as assets beside its prebuilt entry: a
  // static file or a _headers change is part of the deployed version.
  const dir = stubWorker({
    config: { name: 'pages', main: 'dist/worker/index.js', no_bundle: true },
  });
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

test('the hash covers every setting wrangler uploads, logpush included', () => {
  // The config half is the whole resolved document, so a setting with no code
  // path of its own (logpush, observability, limits, placement, routes) still
  // changes the hash. A logpush-only pull request must not be skipped.
  const base = { name: 'sts', main: 'src/index.ts', logpush: false };
  const digest = configDigest(base, '/checkout');
  assert.notEqual(digest, configDigest({ ...base, logpush: true }, '/checkout'));
  assert.notEqual(
    digest,
    configDigest(
      { ...base, observability: { enabled: true, head_sampling_rate: 0.1 } },
      '/checkout'
    )
  );
  assert.notEqual(digest, configDigest({ ...base, limits: { cpu_ms: 30000 } }, '/checkout'));
  assert.notEqual(digest, configDigest({ ...base, placement: { mode: 'smart' } }, '/checkout'));
  assert.notEqual(
    digest,
    configDigest(
      { ...base, routes: [{ pattern: 'x.kiloapps.io/*', zone_name: 'kiloapps.io' }] },
      '/checkout'
    )
  );
});

const CLIENT = 'https://api.cloudflare.com/client/v4';
const ACCOUNT = 'a1';
const TAG = hash('a');

// A Cloudflare API stand-in: `handlers` are [path prefix, reply] pairs in
// precedence order, a reply is `{status, body}`. Returns the paths the gate
// requested, in order.
async function withCloudflare(handlers, run) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async url => {
    const path = String(url).slice(CLIENT.length);
    calls.push(path);
    const [, reply] = handlers.find(([prefix]) => path.startsWith(prefix)) ?? [];
    if (!reply) {
      return new Response(JSON.stringify({ success: false, errors: [{ message: 'unmatched' }] }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
    const { status = 200, body } = reply;
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = original;
  }
}

// The responses a deployed `sts` reads: the serving deployment, its tagged
// version, the script's schedules, the account's attached domains (which also
// names kiloapps.io), the zone's routes, the script settings, the subdomain and
// the queue consumers.
function cloudflareLive({
  tag = TAG,
  schedules = [{ cron: '*/5 * * * *' }],
  domains = [
    { service: 'sts', hostname: 'sts.kilo-sts.dev', zone_id: 'z1', zone_name: 'kilo-sts.dev' },
    { service: 'kilo-chat', hostname: 'chat.kiloapps.io', zone_id: 'z1', zone_name: 'kiloapps.io' },
  ],
  routes = [{ pattern: 'kiloapps.io/*', script: 'sts' }],
  settings = {
    logpush: true,
    observability: {
      enabled: true,
      logs: { enabled: true, invocation_logs: true },
      traces: { enabled: false },
    },
  },
  subdomain = { enabled: false, previews_enabled: false },
  queues = [{ queue_id: 'q1', queue_name: 'sts-processing' }],
  consumers = [],
  overrides = [],
} = {}) {
  return [
    ...overrides,
    [
      `/accounts/${ACCOUNT}/workers/scripts/sts/deployments`,
      {
        body: {
          success: true,
          result: { deployments: [{ versions: [{ version_id: 'v1', percentage: 100 }] }] },
        },
      },
    ],
    [
      `/accounts/${ACCOUNT}/workers/scripts/sts/versions/v1`,
      { body: { success: true, result: { annotations: { 'workers/tag': tag } } } },
    ],
    [
      `/accounts/${ACCOUNT}/workers/scripts/sts/schedules`,
      { body: { success: true, result: { schedules } } },
    ],
    [`/accounts/${ACCOUNT}/workers/domains`, { body: { success: true, result: domains } }],
    ['/zones/z1/workers/routes', { body: { success: true, result: routes } }],
    [
      `/accounts/${ACCOUNT}/workers/scripts/sts/script-settings`,
      { body: { success: true, result: settings } },
    ],
    [
      `/accounts/${ACCOUNT}/workers/scripts/sts/subdomain`,
      { body: { success: true, result: subdomain } },
    ],
    // Before the queue list, which is a prefix of it.
    [`/accounts/${ACCOUNT}/queues/q1/consumers`, { body: { success: true, result: consumers } }],
    [`/accounts/${ACCOUNT}/queues`, { body: { success: true, result: queues } }],
  ];
}

// What `services/sts` declares: a custom domain (no zone route), one cron,
// logpush on, the workers.dev subdomain and preview URLs off, and the four
// observability leaves.
const STS_SURFACE = {
  routes: null,
  domains: ['sts.kilo-sts.dev'],
  crons: ['*/5 * * * *'],
  consumers: null,
  unmodeled: [],
  settings: {
    logpush: true,
    workers_dev: false,
    preview_urls: false,
    observability: [
      ['enabled', true],
      ['logs.enabled', true],
      ['logs.invocation_logs', true],
      ['traces.enabled', false],
    ],
  },
};

// The surface of a Worker with nothing to compare: every item null (which
// `expectedSurface` only produces for an item wrangler leaves alone, or that it
// cannot repair).
const NOTHING = {
  routes: null,
  domains: [],
  crons: null,
  consumers: null,
  unmodeled: [],
  settings: { logpush: null, workers_dev: null, preview_urls: null, observability: [] },
};

// What a config with no routes and no settings declares: wrangler applies its
// own defaults, so those are compared.
const DEFAULT_SURFACE = {
  routes: null,
  domains: [],
  crons: null,
  consumers: null,
  unmodeled: [],
  settings: {
    logpush: null,
    workers_dev: true,
    preview_urls: null,
    observability: [['enabled', false]],
  },
};

const CONSUMER_SURFACE = {
  ...STS_SURFACE,
  consumers: [
    {
      queue: 'session-ingest-processing',
      script: 'sts',
      settings: {
        batch_size: 10,
        max_wait_time_ms: 5000,
        max_retries: 3,
        max_concurrency: 6,
        retry_delay: 60,
      },
      dead_letter_queue: 'session-ingest-dlq',
    },
  ],
};

const SESSION_CONSUMER = {
  consumer_id: 'c1',
  queue_name: 'session-ingest-processing',
  script_name: 'sts',
  settings: {
    batch_size: 10,
    max_wait_time_ms: 5000,
    max_retries: 3,
    max_concurrency: 6,
    retry_delay: 60,
  },
  dead_letter_queue: 'session-ingest-dlq',
};

test('a matching tag with every declared surface applied skips', async () => {
  await withCloudflare(cloudflareLive(), async calls => {
    const read = await readLive({
      script: 'sts',
      account: ACCOUNT,
      token: 'token',
      expected: STS_SURFACE,
      hash: TAG,
    });
    assert.deepEqual(read, { tag: TAG, reason: 'live-tag', versionId: 'v1' });
    assert.deepEqual(calls, [
      `/accounts/${ACCOUNT}/workers/scripts/sts/deployments`,
      `/accounts/${ACCOUNT}/workers/scripts/sts/versions/v1`,
      `/accounts/${ACCOUNT}/workers/scripts/sts/schedules`,
      `/accounts/${ACCOUNT}/workers/domains?per_page=100`,
      `/accounts/${ACCOUNT}/workers/scripts/sts/script-settings`,
      `/accounts/${ACCOUNT}/workers/scripts/sts/subdomain`,
    ]);
  });
});

test('a tag match with a different applied surface deploys and names the surface', async () => {
  const cases = [
    // Another Worker now holds the domain, so this deployment is not serving it.
    [
      {
        domains: [
          {
            service: 'kilo-chat',
            hostname: 'sts.kilo-sts.dev',
            zone_id: 'z1',
            zone_name: 'kiloapps.io',
          },
        ],
      },
      'domains-mismatch',
    ],
    [{ schedules: [] }, 'crons-mismatch'],
    [{ schedules: [{ cron: '*/10 * * * *' }] }, 'crons-mismatch'],
    [{ settings: { logpush: false, observability: { enabled: true } } }, 'logpush-mismatch'],
    [
      {
        settings: {
          logpush: true,
          observability: { enabled: false, logs: { enabled: true, invocation_logs: true } },
        },
      },
      'observability-mismatch',
    ],
    [{ subdomain: { enabled: true, previews_enabled: false } }, 'subdomain-mismatch'],
    [{ subdomain: { enabled: false, previews_enabled: true } }, 'subdomain-mismatch'],
  ];
  for (const [live, reason] of cases) {
    await withCloudflare(cloudflareLive(live), async () => {
      const read = await readLive({
        script: 'sts',
        account: ACCOUNT,
        token: 'token',
        expected: STS_SURFACE,
        hash: TAG,
      });
      assert.equal(read.reason, reason, JSON.stringify(live));
      assert.equal(read.tag, TAG);
    });
  }
});

test('a declared zone route is compared zone by zone', async () => {
  const surface = {
    ...STS_SURFACE,
    routes: [{ zone_id: '', zone_name: 'kiloapps.io', pattern: 'kiloapps.io/*' }],
  };
  const read = live =>
    withCloudflare(cloudflareLive(live), async calls => ({
      ...(await readLive({
        script: 'sts',
        account: ACCOUNT,
        token: 'token',
        expected: surface,
        hash: TAG,
      })),
      calls,
    }));
  const matched = await read({});
  assert.equal(matched.reason, 'live-tag');
  assert.ok(matched.calls.includes('/zones/z1/workers/routes'), matched.calls.join(' | '));
  // The route lives in another zone, is gone, or belongs to another script.
  assert.equal((await read({ routes: [] })).reason, 'routes-mismatch');
  assert.equal(
    (await read({ routes: [{ pattern: 'kiloapps.io/*', script: 'kilo-chat' }] })).reason,
    'routes-mismatch'
  );
});

test('a declared consumer must exist with the settings the config states', async () => {
  const read = (live = {}) =>
    withCloudflare(cloudflareLive(live), async () =>
      readLive({
        script: 'sts',
        account: ACCOUNT,
        token: 'token',
        expected: CONSUMER_SURFACE,
        hash: TAG,
      })
    );
  const withQueues = {
    queues: [{ queue_id: 'q1', queue_name: 'session-ingest-processing' }],
    consumers: [SESSION_CONSUMER],
  };

  const matched = await read(withQueues);
  assert.equal(matched.reason, 'live-tag');

  // Batch size, retries and the dead-letter queue are compared as configured.
  const cases = [
    [
      {
        ...withQueues,
        consumers: [
          { ...SESSION_CONSUMER, settings: { ...SESSION_CONSUMER.settings, batch_size: 5 } },
        ],
      },
      'consumers-mismatch',
    ],
    [
      {
        ...withQueues,
        consumers: [
          { ...SESSION_CONSUMER, settings: { ...SESSION_CONSUMER.settings, max_retries: 4 } },
        ],
      },
      'consumers-mismatch',
    ],
    [
      {
        ...withQueues,
        consumers: [
          {
            ...SESSION_CONSUMER,
            settings: { ...SESSION_CONSUMER.settings, max_wait_time_ms: 10000 },
          },
        ],
      },
      'consumers-mismatch',
    ],
    [
      {
        ...withQueues,
        consumers: [
          { ...SESSION_CONSUMER, settings: { ...SESSION_CONSUMER.settings, max_concurrency: 1 } },
        ],
      },
      'consumers-mismatch',
    ],
    [
      {
        ...withQueues,
        consumers: [
          { ...SESSION_CONSUMER, settings: { ...SESSION_CONSUMER.settings, retry_delay: 30 } },
        ],
      },
      'consumers-mismatch',
    ],
    [
      { ...withQueues, consumers: [{ ...SESSION_CONSUMER, dead_letter_queue: 'other-dlq' }] },
      'consumers-mismatch',
    ],
    // The consumer belongs to another script: this Worker's consumer is missing.
    [
      { ...withQueues, consumers: [{ ...SESSION_CONSUMER, script_name: 'kilo-chat' }] },
      'consumers-mismatch',
    ],
    // A second consumer of the same script on the same queue is not the config.
    [
      { ...withQueues, consumers: [SESSION_CONSUMER, { ...SESSION_CONSUMER, consumer_id: 'c2' }] },
      'consumers-mismatch',
    ],
    // No consumers at all: the config's consumer was never applied.
    [{ ...withQueues, consumers: [] }, 'consumers-mismatch'],
  ];
  for (const [live, reason] of cases) {
    const result = await read(live);
    assert.equal(result.reason, reason, JSON.stringify(live));
  }
});

test('a consumer read that fails names the read and deploys', async () => {
  const queue = { queue_id: 'q1', queue_name: 'session-ingest-processing' };
  const forbidden = { status: 403, body: { success: false, errors: [{ message: 'forbidden' }] } };
  for (const [live, reason] of [
    [
      { queues: [queue], overrides: [[`/accounts/${ACCOUNT}/queues/q1/consumers`, forbidden]] },
      'consumers-unreadable',
    ],
    [
      { queues: [queue], overrides: [[`/accounts/${ACCOUNT}/queues?`, forbidden]] },
      'queues-unreadable',
    ],
    // The queue the config names does not exist in the account.
    [{ queues: [] }, 'queue-missing'],
  ]) {
    await withCloudflare(cloudflareLive(live), async () => {
      const error = await readLive({
        script: 'sts',
        account: ACCOUNT,
        token: 'token',
        expected: CONSUMER_SURFACE,
        hash: TAG,
      }).catch(caught => caught);
      assert.equal(liveReason(error), reason);
    });
  }
});

test('an explicitly empty cron list is desired state and is read', async () => {
  // `triggers.crons: []`: wrangler PUTs the empty array, so it clears the live
  // schedules and a live cron is a mismatch. An empty `routes` list is NOT
  // compared: wrangler never detaches a custom domain for it.
  const empty = { ...NOTHING, crons: [] };
  await withCloudflare(cloudflareLive(), async calls => {
    const read = await readLive({
      script: 'sts',
      account: ACCOUNT,
      token: 'token',
      expected: empty,
      hash: TAG,
    });
    assert.equal(read.reason, 'crons-mismatch');
    assert.ok(calls.includes(`/accounts/${ACCOUNT}/workers/scripts/sts/schedules`));
    // No routes are declared, so the domains list is not read either.
    assert.equal(
      calls.some(call => call.includes('/workers/domains')),
      false
    );
  });
  await withCloudflare(cloudflareLive({ schedules: [] }), async () => {
    const read = await readLive({
      script: 'sts',
      account: ACCOUNT,
      token: 'token',
      expected: empty,
      hash: TAG,
    });
    assert.equal(read.reason, 'live-tag');
  });
  // A non-empty cron list with an empty live one deploys.
  await withCloudflare(cloudflareLive({ schedules: [] }), async () => {
    const read = await readLive({
      script: 'sts',
      account: ACCOUNT,
      token: 'token',
      expected: { ...empty, crons: ['*/5 * * * *'] },
      hash: TAG,
    });
    assert.equal(read.reason, 'crons-mismatch');
  });
  // A declared-but-empty routes list does not check custom domains: a deploy
  // would not detach one, so a comparison could never converge.
  assert.equal(expectedSurface({ routes: [] }).routes, null);
  await withCloudflare(
    cloudflareLive({ settings: { observability: { enabled: false } } }),
    async calls => {
      const read = await readLive({
        script: 'sts',
        account: ACCOUNT,
        token: 'token',
        // `expectedSurface({ routes: [] })` leaves routes null for the same
        // reason; the settings it does compare are stubbed to match.
        expected: {
          ...DEFAULT_SURFACE,
          settings: { ...DEFAULT_SURFACE.settings, workers_dev: false },
        },
        hash: TAG,
      });
      assert.equal(read.reason, 'live-tag', 'a leftover domain is not this deploy’s to remove');
      assert.equal(
        calls.some(call => call.includes('/workers/domains')),
        false
      );
    }
  );
});

test('a surface the deploy applies but the gate cannot model always deploys', async () => {
  // Presence, not length: an explicit empty list is still sent by wrangler
  // (`tail_consumers: []` clears them) and the gate cannot verify it.
  for (const config of [
    { tail_consumers: [] },
    { tail_consumers: [{ service: 'o11y' }] },
    { streaming_tail_consumers: [] },
    { workflows: [{ name: 'nightly', class_name: 'Flow' }] },
    { triggers: { crons: [], events: [] } },
  ]) {
    const surface = expectedSurface({ name: 'sts', ...config });
    assert.ok(surface.unmodeled.length > 0, JSON.stringify(config));
    await withCloudflare(cloudflareLive(), async calls => {
      const read = await readLive({
        script: 'sts',
        account: ACCOUNT,
        token: 'token',
        expected: surface,
        hash: TAG,
      });
      assert.equal(read.reason, 'unmodeled-surface', JSON.stringify(config));
      // Nothing else is read: no surface can prove it.
      assert.equal(calls.length, 2, calls.join(' | '));
    });
  }
  assert.equal(surfaceMismatch(expectedSurface({ tail_consumers: [{}] }), {}), 'unmodeled-surface');
  assert.deepEqual(expectedSurface({}).unmodeled, []);
  // `unstable_readConfig` materializes `workflows: []` for every Worker, so an
  // explicit empty workflow list cannot be told from an omitted one — and it
  // deploys nothing.
  assert.deepEqual(expectedSurface({ workflows: [] }).unmodeled, []);
});

test('a surface the token cannot read deploys with the surface named', async () => {
  const routed = {
    ...STS_SURFACE,
    domains: [],
    routes: [{ zone_id: '', zone_name: 'kiloapps.io', pattern: 'kiloapps.io/*' }],
  };
  for (const [prefix, reason, surface] of [
    ['/zones/', 'routes-unreadable', routed],
    [`/accounts/${ACCOUNT}/workers/domains`, 'domains-unreadable', STS_SURFACE],
    [`/accounts/${ACCOUNT}/workers/scripts/sts/schedules`, 'crons-unreadable', STS_SURFACE],
    [
      `/accounts/${ACCOUNT}/workers/scripts/sts/script-settings`,
      'settings-unreadable',
      STS_SURFACE,
    ],
    [`/accounts/${ACCOUNT}/workers/scripts/sts/subdomain`, 'subdomain-unreadable', STS_SURFACE],
  ]) {
    await withCloudflare(
      cloudflareLive({
        overrides: [
          [prefix, { status: 403, body: { success: false, errors: [{ message: 'forbidden' }] } }],
        ],
      }),
      async () => {
        const error = await readLive({
          script: 'sts',
          account: ACCOUNT,
          token: 'token',
          expected: surface,
          hash: TAG,
        }).catch(caught => caught);
        assert.equal(liveReason(error), reason, prefix);
      }
    );
  }
});

test('a tag that does not match reads no surface', async () => {
  await withCloudflare(cloudflareLive({ tag: hash('b') }), async calls => {
    const read = await readLive({
      script: 'sts',
      account: ACCOUNT,
      token: 'token',
      expected: STS_SURFACE,
      hash: TAG,
    });
    assert.equal(read.reason, 'live-tag');
    assert.equal(read.tag, hash('b'));
    assert.deepEqual(calls, [
      `/accounts/${ACCOUNT}/workers/scripts/sts/deployments`,
      `/accounts/${ACCOUNT}/workers/scripts/sts/versions/v1`,
    ]);
  });
});

test('a Worker with nothing to compare reads only the version', async () => {
  await withCloudflare(cloudflareLive(), async calls => {
    const read = await readLive({
      script: 'sts',
      account: ACCOUNT,
      token: 'token',
      expected: NOTHING,
      hash: TAG,
    });
    assert.equal(read.reason, 'live-tag');
    assert.equal(calls.length, 2, calls.join(' | '));
  });
});

test('a config with no surface still compares the settings wrangler applies', async () => {
  // No routes, no declared settings: `workers_dev` defaults to true and
  // observability to `{enabled: false}`, both of which wrangler applies.
  assert.deepEqual(expectedSurface({}), DEFAULT_SURFACE);
  await withCloudflare(
    cloudflareLive({
      settings: { observability: { enabled: false } },
      subdomain: { enabled: true, previews_enabled: false },
    }),
    async calls => {
      const read = await readLive({
        script: 'sts',
        account: ACCOUNT,
        token: 'token',
        expected: DEFAULT_SURFACE,
        hash: TAG,
      });
      assert.equal(read.reason, 'live-tag');
      assert.deepEqual(calls, [
        `/accounts/${ACCOUNT}/workers/scripts/sts/deployments`,
        `/accounts/${ACCOUNT}/workers/scripts/sts/versions/v1`,
        `/accounts/${ACCOUNT}/workers/scripts/sts/script-settings`,
        `/accounts/${ACCOUNT}/workers/scripts/sts/subdomain`,
      ]);
    }
  );
  // The default is the desired state: a Worker with no routes whose workers.dev
  // subdomain is disabled deploys.
  await withCloudflare(
    cloudflareLive({ settings: { observability: { enabled: false } } }),
    async () => {
      const read = await readLive({
        script: 'sts',
        account: ACCOUNT,
        token: 'token',
        expected: DEFAULT_SURFACE,
        hash: TAG,
      });
      assert.equal(read.reason, 'subdomain-mismatch');
    }
  );
});

test('the account is the config account, then CLOUDFLARE_ACCOUNT_ID, then the only account', async () => {
  const deployments = prefix => [
    `${prefix}/workers/scripts/sts/deployments`,
    {
      body: {
        success: true,
        result: { deployments: [{ versions: [{ version_id: 'v1', percentage: 100 }] }] },
      },
    },
  ];
  const version = prefix => [
    `${prefix}/workers/scripts/sts/versions/v1`,
    { body: { success: true, result: { annotations: { 'workers/tag': TAG } } } },
  ];
  const encode = value => encodeURIComponent(value);

  // The config names it: no account list, no guess.
  await withCloudflare([deployments('/accounts/a1'), version('/accounts/a1')], async calls => {
    await readLive({ script: 'sts', account: 'a1', token: 'token' });
    assert.equal(
      calls.some(path => path.startsWith('/accounts?')),
      false
    );
    assert.ok(calls[0].startsWith(`/accounts/${encode('a1')}/`));
  });
  // No config, but the environment names it.
  delete process.env.CLOUDFLARE_ACCOUNT_ID;
  process.env.CLOUDFLARE_ACCOUNT_ID = 'a2';
  try {
    await withCloudflare([deployments('/accounts/a2'), version('/accounts/a2')], async calls => {
      await readLive({ script: 'sts', account: '', token: 'token' });
      assert.equal(
        calls.some(path => path.startsWith('/accounts?')),
        false
      );
      assert.ok(calls[0].startsWith(`/accounts/${encode('a2')}/`));
    });
  } finally {
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
  }
  // Neither names it, and the token sees exactly one: that one.
  await withCloudflare(
    [
      ['/accounts?per_page=50', { body: { success: true, result: [{ id: 'solo' }] } }],
      deployments('/accounts/solo'),
      version('/accounts/solo'),
    ],
    async calls => {
      const read = await readLive({ script: 'sts', account: '', token: 'token' });
      assert.equal(read.tag, TAG);
      assert.deepEqual(calls.slice(0, 2), [
        '/accounts?per_page=50',
        '/accounts/solo/workers/scripts/sts/deployments',
      ]);
    }
  );
  // Several accounts and no name: deploy, never the first one.
  await withCloudflare(
    [['/accounts?per_page=50', { body: { success: true, result: [{ id: 'a' }, { id: 'b' }] } }]],
    async calls => {
      const error = await readLive({ script: 'sts', account: '', token: 'token' }).catch(
        caught => caught
      );
      assert.equal(liveReason(error), 'ambiguous-account');
      assert.equal(calls.includes('/accounts/a/workers/scripts/sts/deployments'), false);
    }
  );
});

test('the surface is what the config declares, and an omitted item is not compared', () => {
  assert.deepEqual(expectedSurface({}), DEFAULT_SURFACE);
  assert.deepEqual(
    expectedSurface({
      name: 'sts',
      routes: [
        { pattern: 'sts.kilo-sts.dev', zone_name: 'kilo-sts.dev', custom_domain: true },
        { pattern: 'kiloapps.io/*', zone_name: 'kiloapps.io' },
        'zeta.kiloapps.io/*',
        { pattern: 'kiloapps.io/*', zone_name: 'kiloapps.io' },
      ],
      route: 'legacy.kiloapps.io/*',
      triggers: { crons: ['*/5 * * * *', '*/5 * * * *', ''] },
      queues: {
        consumers: [
          {
            queue: 'session-ingest-processing',
            max_batch_size: 10,
            max_batch_timeout: 5,
            max_retries: 3,
            max_concurrency: 6,
            retry_delay: 60,
            dead_letter_queue: 'session-ingest-dlq',
          },
          { queue: '' },
        ],
      },
      logpush: true,
      workers_dev: false,
      preview_urls: true,
      observability: { enabled: false, traces: { enabled: false } },
    }),
    {
      domains: ['sts.kilo-sts.dev'],
      routes: [
        { zone_id: '', zone_name: 'kiloapps.io', pattern: 'kiloapps.io/*' },
        { zone_id: '', zone_name: '', pattern: 'zeta.kiloapps.io/*' },
      ],
      crons: ['*/5 * * * *'],
      consumers: [
        {
          queue: 'session-ingest-processing',
          script: 'sts',
          settings: {
            batch_size: 10,
            max_wait_time_ms: 5000,
            max_retries: 3,
            max_concurrency: 6,
            retry_delay: 60,
          },
          dead_letter_queue: 'session-ingest-dlq',
        },
      ],
      unmodeled: [],
      settings: {
        logpush: true,
        workers_dev: false,
        preview_urls: true,
        observability: [
          ['enabled', false],
          ['traces.enabled', false],
        ],
      },
    }
  );
  // An explicit empty cron list is declared; an omitted one is not. An empty
  // routes list is not compared at all (a deploy cannot detach a domain).
  assert.deepEqual(expectedSurface({ routes: [], triggers: { crons: [] } }).crons, []);
  assert.equal(expectedSurface({}).crons, null);
  assert.equal(expectedSurface({ routes: [] }).routes, null);
  assert.equal(expectedSurface({}).routes, null);
  // The effective `workers_dev` is wrangler's default: true without routes,
  // else false.
  assert.equal(expectedSurface({}).settings.workers_dev, true);
  assert.equal(
    expectedSurface({ routes: [{ pattern: 'x.kiloapps.io/*', zone_name: 'kiloapps.io' }] }).settings
      .workers_dev,
    false
  );
  assert.equal(expectedSurface({ workers_dev: true }).settings.workers_dev, true);
  // An omitted observability is `{enabled: false}` (what wrangler's versions
  // path PATCHes); an omitted logpush and preview_urls are sent as nothing.
  assert.deepEqual(expectedSurface({}).settings.observability, [['enabled', false]]);
  assert.equal(expectedSurface({}).settings.logpush, null);
  assert.equal(expectedSurface({}).settings.preview_urls, null);
  // A declared zone id needs no lookup.
  assert.deepEqual(
    expectedSurface({ routes: [{ pattern: 'x.kiloapps.io/*', zone_id: 'z1' }] }).routes,
    [{ zone_id: 'z1', zone_name: '', pattern: 'x.kiloapps.io/*' }]
  );
});

test('an observability array compares order-independently and keeps its type', () => {
  const surface = expectedSurface({
    observability: { enabled: true, logs: { destinations: ['b', 'a'] } },
  });
  // Only the observability leaves are compared here, so the rest is NOTHING.
  const planned = {
    ...NOTHING,
    settings: {
      ...NOTHING.settings,
      ...surface.settings,
      logpush: null,
      workers_dev: null,
      preview_urls: null,
    },
  };
  assert.equal(
    surfaceMismatch(planned, {
      settings: { observability: { enabled: true, logs: { destinations: ['a', 'b'] } } },
    }),
    ''
  );
  // A different membership is a mismatch, not a shape error.
  assert.equal(
    surfaceMismatch(planned, {
      settings: { observability: { enabled: true, logs: { destinations: ['a'] } } },
    }),
    'observability-mismatch'
  );
  // A JSON string never equals an array, whatever its text.
  assert.equal(
    surfaceMismatch(planned, {
      settings: {
        observability: { enabled: true, logs: { destinations: JSON.stringify(['a', 'b']) } },
      },
    }),
    'observability-mismatch'
  );
  assert.deepEqual(
    surface.settings.observability.find(([path]) => path === 'logs.destinations')[1],
    ['b', 'a']
  );
});

test('the effective route list follows wrangler’s precedence, and workers_dev with it', () => {
  // `resolveRoutes` (cli.js 180007): config.routes ?? (config.route ? [route] : []).
  // An environment's `routes: []` wins over an inherited top-level `route`.
  const merged = { routes: [], route: 'legacy.kiloapps.io/*' };
  assert.deepEqual(effectiveRoutes(merged), []);
  const surface = expectedSurface(merged);
  assert.equal(surface.routes, null);
  assert.deepEqual(surface.domains, []);
  assert.equal(
    surface.settings.workers_dev,
    true,
    'no effective route means workers_dev defaults on'
  );

  // Only the legacy `route`: a one-element list, so workers_dev defaults off.
  const legacy = { route: { pattern: 'x.kiloapps.io/*', zone_name: 'kiloapps.io' } };
  assert.deepEqual(effectiveRoutes(legacy), [legacy.route]);
  assert.deepEqual(expectedSurface(legacy).routes, [
    { zone_id: '', zone_name: 'kiloapps.io', pattern: 'x.kiloapps.io/*' },
  ]);
  assert.equal(expectedSurface(legacy).settings.workers_dev, false);

  // Neither: no routes, workers_dev on.
  assert.deepEqual(effectiveRoutes({}), []);
  assert.equal(expectedSurface({}).settings.workers_dev, true);

  // A bare string is a route like any other.
  assert.deepEqual(expectedSurface({ routes: ['z.kiloapps.io/*'] }).routes, [
    { zone_id: '', zone_name: '', pattern: 'z.kiloapps.io/*' },
  ]);
  assert.equal(expectedSurface({ routes: ['z.kiloapps.io/*'] }).settings.workers_dev, false);
});

test('a consumer plan maps wrangler settings onto the Queues API shape', () => {
  assert.deepEqual(consumerPlan([{ queue: 'q', max_batch_timeout: 0.5 }], 'sts'), [
    { queue: 'q', script: 'sts', settings: { max_wait_time_ms: 500 }, dead_letter_queue: null },
  ]);
  // Only numeric settings are declared, and only with a queue.
  assert.deepEqual(consumerPlan([{ queue: '' }, {}, { queue: 'q', max_retries: '3' }], 'sts'), [
    { queue: 'q', script: 'sts', settings: {}, dead_letter_queue: null },
  ]);
});

test('only a declared surface is compared', () => {
  const expected = {
    routes: [{ zone_id: 'z1', pattern: 'kiloapps.io/*' }],
    domains: ['sts.kilo-sts.dev'],
    crons: ['*/5 * * * *'],
    consumers: null,
    settings: {
      logpush: true,
      workers_dev: false,
      preview_urls: false,
      observability: [['enabled', true]],
    },
  };
  const live = {
    domains: ['sts.kilo-sts.dev'],
    routes: [{ zone_id: 'z1', pattern: 'kiloapps.io/*' }],
    crons: ['*/5 * * * *'],
    consumers: [],
    settings: { logpush: true, observability: { enabled: true } },
    subdomain: { enabled: false, previews_enabled: false },
  };
  assert.equal(surfaceMismatch(expected, live), '');
  assert.equal(surfaceMismatch(expected, { ...live, crons: [] }), 'crons-mismatch');
  assert.equal(surfaceMismatch(expected, { ...live, domains: [] }), 'domains-mismatch');
  assert.equal(surfaceMismatch(expected, { ...live, routes: [] }), 'routes-mismatch');
  assert.equal(
    surfaceMismatch(expected, { ...live, settings: { ...live.settings, logpush: false } }),
    'logpush-mismatch'
  );
  assert.equal(
    surfaceMismatch(expected, {
      ...live,
      settings: { ...live.settings, observability: { enabled: false } },
    }),
    'observability-mismatch'
  );
  assert.equal(
    surfaceMismatch(expected, { ...live, subdomain: { enabled: true, previews_enabled: false } }),
    'subdomain-mismatch'
  );
  // A declared setting with no read state fails closed.
  assert.equal(surfaceMismatch(expected, { ...live, settings: null }), 'logpush-mismatch');
  // A route in another zone is not this Worker's route.
  assert.equal(
    surfaceMismatch(expected, { ...live, routes: [{ zone_id: 'z2', pattern: 'kiloapps.io/*' }] }),
    'routes-mismatch'
  );
  // A custom-domain list is compared even without a zone route.
  assert.equal(
    surfaceMismatch({ ...expected, routes: null }, { ...live, domains: [] }),
    'domains-mismatch'
  );
  // An undeclared surface is not compared, even when live state exists.
  assert.equal(surfaceMismatch(NOTHING, live), '');
});

test('a response whose shape is not the documented one deploys', async () => {
  const S = `/accounts/${ACCOUNT}/workers/scripts/sts`;
  const run = (overrides, surface) =>
    withCloudflare(cloudflareLive({ overrides }), async () => {
      const error = await readLive({
        script: 'sts',
        account: ACCOUNT,
        token: 'token',
        expected: surface,
        hash: TAG,
      }).catch(caught => caught);
      return liveReason(error);
    });
  const body = result => ({ body: { success: true, result } });
  const queue = { queue_id: 'q1', queue_name: 'session-ingest-processing' };

  assert.equal(
    await run([[`${S}/schedules`, body({ schedules: 'nope' })]], STS_SURFACE),
    'crons-unreadable'
  );
  // Each entry must carry a string `cron`.
  assert.equal(
    await run([[`${S}/schedules`, body({ schedules: [{ cron: 5 }] })]], STS_SURFACE),
    'crons-unreadable'
  );
  assert.equal(
    await run([[`${S}/schedules`, body({ schedules: [{}] })]], STS_SURFACE),
    'crons-unreadable'
  );
  assert.equal(
    await run([[`/accounts/${ACCOUNT}/workers/domains`, body({ result: [] })]], STS_SURFACE),
    'domains-unreadable'
  );
  assert.equal(
    await run([['/zones/z1/workers/routes', body('nope')]], {
      ...STS_SURFACE,
      routes: [{ zone_id: '', zone_name: 'kiloapps.io', pattern: 'kiloapps.io/*' }],
    }),
    'routes-unreadable'
  );
  assert.equal(
    await run([[`${S}/script-settings`, body('nope')]], STS_SURFACE),
    'settings-unreadable'
  );
  // The flag this comparison needs is missing, or not the documented type.
  assert.equal(
    await run([[`${S}/script-settings`, body({ observability: { enabled: true } })]], STS_SURFACE),
    'settings-unreadable'
  );
  assert.equal(
    await run(
      [[`${S}/script-settings`, body({ logpush: true, observability: 'nope' })]],
      STS_SURFACE
    ),
    'settings-unreadable'
  );
  assert.equal(
    await run([[`${S}/subdomain`, body({ enabled: 'no', previews_enabled: false })]], STS_SURFACE),
    'subdomain-unreadable'
  );
  assert.equal(
    await run([[`/accounts/${ACCOUNT}/queues?`, body({ result: [] })]], CONSUMER_SURFACE),
    'queues-unreadable'
  );
  assert.equal(
    await run(
      [
        [`/accounts/${ACCOUNT}/queues?`, body([queue])],
        [`/accounts/${ACCOUNT}/queues/q1/consumers`, body({ result: [] })],
      ],
      CONSUMER_SURFACE
    ),
    'consumers-unreadable'
  );
});

test('the dry-run child does not see the deploy token', () => {
  const dir = stubWorker({ config: { name: 'stub', main: 'src/index.ts' } });
  process.env.CLOUDFLARE_API_TOKEN = 'deploy-token';
  try {
    const result = computeBundleHash({ workerDir: dir, args: 'deploy', root: dir });
    assert.match(result.hash, HASH_PATTERN);
  } finally {
    delete process.env.CLOUDFLARE_API_TOKEN;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a build-only predeploy does not see the deploy token', () => {
  const dir = stubWorker({ config: { name: 'pages', main: 'dist/worker.js' } });
  write(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'pages',
      main: 'dist/worker.js',
      scripts: { predeploy: 'node build.js' },
    })
  );
  write(
    join(dir, 'build.js'),
    [
      "if (process.env.CLOUDFLARE_API_TOKEN) throw new Error('token visible');",
      "require('node:fs').mkdirSync('dist', { recursive: true });",
      "require('node:fs').writeFileSync('dist/worker.js', 'built');",
      '',
    ].join('\n')
  );
  process.env.CLOUDFLARE_API_TOKEN = 'deploy-token';
  try {
    const result = computeBundleHash({ workerDir: dir, args: 'deploy --no-bundle', root: dir });
    assert.equal(result.prebuilt, true);
    assert.equal(readFileSync(join(dir, 'dist/worker.js'), 'utf8'), 'built');
  } finally {
    delete process.env.CLOUDFLARE_API_TOKEN;
    rmSync(dir, { recursive: true, force: true });
  }
});
