import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { jsoncToJson } from './jsonc.mjs';
import { effectiveRoutes } from './deploy-bundle.mjs';
import {
  SNAPSHOT_VERSION,
  WorkerRoutingError,
  checkDeploymentRouting,
  checkRoutingOwnership,
  formatSnapshot,
  generateRoutingSnapshot,
  hostsOverlap,
  listWranglerConfigs,
  normalizeWorkerRouting,
  routeHost,
  routingOverlaps,
} from './ci/check-worker-routing.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function withFixture(files, fn) {
  const root = mkdtempSync(join(tmpdir(), 'worker-routing-'));
  try {
    for (const [file, content] of Object.entries(files)) writeFixture(root, file, content);
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function writeFixture(root, file, content) {
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`
  );
}

function snapshotFor(root, configPaths) {
  return generateRoutingSnapshot({ repoRoot: root, configPaths });
}

function guardArgs(root, policyPath, overrides = {}) {
  return {
    worker: 'services/sts',
    config: 'wrangler.jsonc',
    environment: 'production',
    workerDir: join(root, 'services/sts'),
    policyPath,
    ...overrides,
  };
}

function assertRoutingFailure(fn, { worker, field }) {
  assert.throws(fn, error => {
    assert.ok(error instanceof WorkerRoutingError, String(error));
    assert.ok(error.message.includes(`Worker ${worker}`), error.message);
    assert.ok(error.message.includes(field), error.message);
    assert.match(error.message, /Next step:/);
    return true;
  });
}

const STS_CONFIG = {
  name: 'sts',
  workers_dev: false,
  preview_urls: false,
  routes: [{ pattern: 'sts.example.test', zone_name: 'example.test', custom_domain: true }],
  env: {
    local: { name: 'sts-local', routes: [], workers_dev: false },
    dev: { name: 'sts-dev', routes: [], workers_dev: false, preview_urls: false },
  },
};

const SINGLE_WORKER = { 'services/sts/wrangler.jsonc': STS_CONFIG };

test('the committed snapshot is generated from tracked wrangler configs and publishes only declared hosts', () => {
  const configs = listWranglerConfigs(repoRoot);
  for (const expected of [
    'services/sts/wrangler.jsonc',
    'services/uts/wrangler.jsonc',
    'services/uts-feed/wrangler.jsonc',
    'services/audit-relay/wrangler.jsonc',
    'services/internal-read-proxy/wrangler.jsonc',
  ]) {
    assert.ok(configs.includes(expected), expected);
  }
  const generated = generateRoutingSnapshot({ repoRoot });
  const committedText = readFileSync(join(repoRoot, 'scripts/ci/worker-routing.json'), 'utf8');
  const committed = JSON.parse(committedText);
  assert.equal(committed.version, SNAPSHOT_VERSION);
  assert.deepEqual(committed, generated);
  assert.equal(committedText, formatSnapshot(generated));
  assert.deepEqual(checkRoutingOwnership({ repoRoot }).errors, []);
  for (const [configPath, environments] of Object.entries(generated.workers)) {
    const source = readFileSync(join(repoRoot, configPath), 'utf8');
    for (const environment of Object.keys(environments)) {
      const entry = environments[environment];
      for (const pattern of entry.custom_domains) {
        assert.ok(
          source.includes(pattern),
          `${configPath}: ${pattern} is declared in wrangler.jsonc`
        );
      }
      for (const route of entry.routes) {
        assert.ok(
          source.includes(route.pattern),
          `${configPath}: ${route.pattern} is declared in wrangler.jsonc`
        );
      }
    }
  }
});

function normalizeRendered(rendered) {
  const domains = [];
  const routes = [];
  for (const entry of effectiveRoutes(rendered)) {
    const route = typeof entry === 'string' ? { pattern: entry } : entry;
    const pattern = String(route.pattern ?? '').trim();
    if (!pattern) continue;
    if (route.custom_domain === true) {
      domains.push(pattern);
      continue;
    }
    const normalized = { pattern };
    for (const key of ['zone_id', 'zone_name']) {
      if (route[key] !== undefined) normalized[key] = route[key];
    }
    routes.push(normalized);
  }
  const sortKey = route =>
    [route.pattern, route.zone_id ?? '', route.zone_name ?? ''].join('\u0000');
  return {
    custom_domains: [...new Set(domains)].sort(),
    preview_urls: rendered.preview_urls ?? null,
    routes: routes.sort((left, right) => (sortKey(left) < sortKey(right) ? -1 : 1)),
    worker: rendered.name,
    workers_dev: rendered.workers_dev ?? effectiveRoutes(rendered).length === 0,
  };
}

let wranglerAvailable = false;
let unstableReadConfig;
try {
  const require = createRequire(join(repoRoot, 'services/usage-ingest/package.json'));
  if (existsSync(require.resolve('wrangler/package.json'))) {
    ({ unstable_readConfig: unstableReadConfig } = require('wrangler'));
    wranglerAvailable = typeof unstableReadConfig === 'function';
  }
} catch {
  wranglerAvailable = false;
}

test(
  'normalization matches Wrangler unstable_readConfig for every tracked wrangler.jsonc',
  { skip: !wranglerAvailable },
  () => {
    for (const configPath of listWranglerConfigs(repoRoot)) {
      const source = readFileSync(join(repoRoot, configPath), 'utf8');
      const raw = JSON.parse(jsoncToJson(source));
      const environments = [
        'production',
        ...Object.keys(raw.env ?? {}).filter(name => name !== 'production'),
      ];
      for (const environment of environments) {
        const rendered = unstableReadConfig(
          {
            config: join(repoRoot, configPath),
            env: environment === 'production' ? undefined : environment,
          },
          { hideWarnings: true }
        );
        assert.deepEqual(
          normalizeWorkerRouting(raw, environment),
          normalizeRendered(rendered),
          `${configPath} environment ${environment}`
        );
      }
    }
  }
);

test('normalization follows Wrangler environment, route and exposure precedence', () => {
  const top = {
    name: 'worker',
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: 'top.example.test', zone_name: 'example.test', custom_domain: true }],
    env: {
      empty: {},
      explicit: { name: 'named', routes: [], workers_dev: true, preview_urls: true },
      inherit: { routes: [{ pattern: '*.inherit.example.test/*', zone_name: 'example.test' }] },
    },
  };
  const empty = normalizeWorkerRouting(top, 'empty');
  assert.equal(empty.worker, 'worker-empty');
  assert.deepEqual(empty.custom_domains, ['top.example.test']);
  assert.deepEqual(empty.routes, []);
  assert.equal(empty.workers_dev, false);
  assert.equal(empty.preview_urls, false);

  const explicit = normalizeWorkerRouting(top, 'explicit');
  assert.equal(explicit.worker, 'named');
  assert.deepEqual(explicit.custom_domains, []);
  assert.deepEqual(explicit.routes, []);
  assert.equal(explicit.workers_dev, true);
  assert.equal(explicit.preview_urls, true);

  const inherit = normalizeWorkerRouting(top, 'inherit');
  assert.equal(inherit.worker, 'worker-inherit');
  assert.deepEqual(inherit.custom_domains, []);
  assert.deepEqual(inherit.routes, [
    { pattern: '*.inherit.example.test/*', zone_name: 'example.test' },
  ]);
  assert.equal(inherit.workers_dev, false);
  assert.equal(inherit.preview_urls, false);

  const legacy = normalizeWorkerRouting({
    name: 'legacy',
    route: { pattern: 'legacy.example.test/*', zone_name: 'example.test' },
  });
  assert.deepEqual(legacy.routes, [
    { pattern: 'legacy.example.test/*', zone_name: 'example.test' },
  ]);
  assert.deepEqual(legacy.custom_domains, []);
  assert.equal(legacy.workers_dev, false);
  assert.equal(legacy.preview_urls, null);

  // An explicitly empty routes list wins over the legacy top-level route.
  const stripped = normalizeWorkerRouting({
    name: 'stripped',
    route: 'legacy.example.test/*',
    routes: [],
  });
  assert.deepEqual(stripped.routes, []);
  assert.deepEqual(stripped.custom_domains, []);
  assert.equal(stripped.workers_dev, true);

  // Top-level exposure flags inherit into environment blocks unless overridden.
  const inheritedPreview = normalizeWorkerRouting(
    { ...top, env: { local: { routes: [] } } },
    'local'
  );
  assert.equal(inheritedPreview.preview_urls, false);
  assert.equal(inheritedPreview.workers_dev, false);

  // A config with no routes defaults workers.dev on and leaves preview URLs unknown.
  const noRoutes = normalizeWorkerRouting({ name: 'bare' });
  assert.equal(noRoutes.workers_dev, true);
  assert.equal(noRoutes.preview_urls, null);
});

test('host overlap detection rejects same and wildcard hosts between Workers', () => {
  assert.equal(routeHost('HTTPS://API.Example.Test/*'), 'api.example.test');
  assert.equal(hostsOverlap('api.example.test/*', 'api.example.test'), true);
  assert.equal(hostsOverlap('*.example.test', 'api.example.test'), true);
  assert.equal(hostsOverlap('*.example.test', 'example.test'), false);
  assert.equal(hostsOverlap('a.example.test', 'b.example.test'), false);

  const overlapping = {
    version: SNAPSHOT_VERSION,
    workers: {
      'services/a/wrangler.jsonc': {
        production: {
          custom_domains: ['*.same.example.test'],
          preview_urls: false,
          routes: [],
          worker: 'a',
          workers_dev: false,
        },
      },
      'services/b/wrangler.jsonc': {
        production: {
          custom_domains: [],
          preview_urls: false,
          routes: [{ pattern: 'API.SAME.example.test/*', zone_name: 'example.test' }],
          worker: 'b',
          workers_dev: false,
        },
      },
    },
  };
  const overlaps = routingOverlaps(overlapping);
  assert.equal(overlaps.length, 1);
  assert.match(overlaps[0], /Worker b .* field routes/);
  assert.match(overlaps[0], /Worker a .* field custom_domains/);
  assert.match(overlaps[0], /Next step:/);

  withFixture(
    {
      'services/a/wrangler.jsonc': {
        name: 'a',
        workers_dev: false,
        routes: [{ pattern: '*.shared.example.test', zone_name: 'example.test' }],
      },
      'services/b/wrangler.jsonc': {
        name: 'b',
        workers_dev: false,
        routes: [{ pattern: 'api.shared.example.test/*', zone_name: 'example.test' }],
      },
    },
    root => {
      const snapshot = snapshotFor(root, [
        'services/a/wrangler.jsonc',
        'services/b/wrangler.jsonc',
      ]);
      assert.ok(routingOverlaps(snapshot).length > 0);
      writeFixture(root, 'scripts/ci/worker-routing.json', snapshot);
      const { errors } = checkRoutingOwnership({
        repoRoot: root,
        snapshotPath: join(root, 'scripts/ci/worker-routing.json'),
        configPaths: ['services/a/wrangler.jsonc', 'services/b/wrangler.jsonc'],
      });
      assert.ok(errors.some(error => /overlaps Worker/.test(error)));
    }
  );
});

test('the pull request check requires the ownership file to change with routing and exposure', () => {
  withFixture(SINGLE_WORKER, root => {
    const configPath = 'services/sts/wrangler.jsonc';
    const snapshotPath = join(root, 'scripts/ci/worker-routing.json');
    const check = () =>
      checkRoutingOwnership({ repoRoot: root, snapshotPath, configPaths: [configPath] });
    const refresh = () => {
      writeFixture(root, 'scripts/ci/worker-routing.json', snapshotFor(root, [configPath]));
    };
    refresh();
    assert.deepEqual(check().errors, []);

    const cases = [
      [
        'custom_domains',
        config => {
          config.routes[0].pattern = 'other.example.test';
        },
      ],
      [
        'routes',
        config => {
          config.routes.push({ pattern: 'extra.example.test/*', zone_name: 'example.test' });
        },
      ],
      [
        'workers_dev',
        config => {
          config.workers_dev = true;
        },
      ],
      [
        'preview_urls',
        config => {
          config.preview_urls = true;
        },
      ],
      [
        'worker',
        config => {
          config.name = 'other-worker';
        },
      ],
    ];
    for (const [field, mutate] of cases) {
      const config = structuredClone(STS_CONFIG);
      mutate(config);
      writeFixture(root, configPath, config);
      const { errors } = check();
      assert.ok(
        errors.some(
          error => error.includes('Worker services/sts') && error.includes(`field ${field} `)
        ),
        `${field}: ${errors.join(' | ')}`
      );
      assert.ok(errors.every(error => /Next step:/.test(error)));
      refresh();
      assert.deepEqual(check().errors, [], `${field}: updated ownership passes`);
      writeFixture(root, configPath, STS_CONFIG);
      refresh();
    }

    // Removing a custom domain or route also changes effective ownership.
    const removed = structuredClone(STS_CONFIG);
    removed.routes = [];
    writeFixture(root, configPath, removed);
    const { errors } = check();
    assert.ok(
      errors.some(error => error.includes('field custom_domains ')),
      errors.join(' | ')
    );
    writeFixture(root, configPath, STS_CONFIG);
    refresh();

    // A non-routing change needs no ownership update.
    const nonRouting = structuredClone(STS_CONFIG);
    nonRouting.vars = { EXTRA: '1' };
    writeFixture(root, configPath, nonRouting);
    assert.deepEqual(check().errors, []);
  });
});

test('the deploy guard allows unchanged routing and names Worker, field and next step on any change', () => {
  withFixture(SINGLE_WORKER, root => {
    const policyPath = join(root, 'approved-worker-routing.json');
    writeFileSync(policyPath, formatSnapshot(snapshotFor(root, ['services/sts/wrangler.jsonc'])));
    assert.deepEqual(
      checkDeploymentRouting(guardArgs(root, policyPath)),
      normalizeWorkerRouting(STS_CONFIG, 'production', 'services/sts/wrangler.jsonc')
    );

    const cases = [
      ['worker', { ...STS_CONFIG, name: 'other' }],
      [
        'routes',
        {
          ...STS_CONFIG,
          routes: [{ pattern: 'other.example.test/*', zone_name: 'example.test' }],
        },
      ],
      [
        'routes',
        {
          ...STS_CONFIG,
          routes: [
            ...STS_CONFIG.routes,
            { pattern: 'extra.example.test/*', zone_name: 'example.test' },
          ],
        },
      ],
      ['custom_domains', { ...STS_CONFIG, routes: [] }],
      ['workers_dev', { ...STS_CONFIG, workers_dev: true }],
      ['preview_urls', { ...STS_CONFIG, preview_urls: true }],
      ['preview_urls', { ...STS_CONFIG, preview_urls: undefined }],
    ];
    for (const [field, config] of cases) {
      writeFixture(root, 'services/sts/wrangler.jsonc', config);
      assertRoutingFailure(() => checkDeploymentRouting(guardArgs(root, policyPath)), {
        worker: 'services/sts',
        field,
      });
    }

    // Same zone, different host is a hijack, not an allowed zone match.
    writeFixture(root, 'services/sts/wrangler.jsonc', STS_CONFIG);
    const sameZone = structuredClone(STS_CONFIG);
    sameZone.routes = [
      { pattern: 'hijack.example.test', zone_name: 'example.test', custom_domain: true },
    ];
    writeFixture(root, 'services/sts/wrangler.jsonc', sameZone);
    assertRoutingFailure(() => checkDeploymentRouting(guardArgs(root, policyPath)), {
      worker: 'services/sts',
      field: 'custom_domains',
    });

    // The evaluated environment is the one passed to Wrangler, not production.
    writeFixture(root, 'services/sts/wrangler.jsonc', STS_CONFIG);
    assert.doesNotThrow(() =>
      checkDeploymentRouting(guardArgs(root, policyPath, { environment: 'dev' }))
    );
    const devChanged = structuredClone(STS_CONFIG);
    devChanged.env.dev.routes = [{ pattern: 'dev.example.test/*', zone_name: 'example.test' }];
    writeFixture(root, 'services/sts/wrangler.jsonc', devChanged);
    assertRoutingFailure(
      () => checkDeploymentRouting(guardArgs(root, policyPath, { environment: 'dev' })),
      { worker: 'services/sts', field: 'routes' }
    );
    assert.doesNotThrow(() =>
      checkDeploymentRouting(guardArgs(root, policyPath, { environment: 'production' }))
    );
  });
});

test('the deploy guard rejects a same-zone route pattern change', () => {
  const approved = {
    name: 'sts',
    workers_dev: false,
    preview_urls: false,
    routes: [{ pattern: 'sts.example.test/*', zone_name: 'example.test' }],
  };
  withFixture(SINGLE_WORKER, root => {
    writeFixture(root, 'services/sts/wrangler.jsonc', approved);
    const policyPath = join(root, 'approved-worker-routing.json');
    writeFileSync(policyPath, formatSnapshot(snapshotFor(root, ['services/sts/wrangler.jsonc'])));
    const hijack = {
      ...approved,
      routes: [{ pattern: 'hijack.example.test/*', zone_name: 'example.test' }],
    };
    writeFixture(root, 'services/sts/wrangler.jsonc', hijack);
    assertRoutingFailure(() => checkDeploymentRouting(guardArgs(root, policyPath)), {
      worker: 'services/sts',
      field: 'routes',
    });
  });
});

test('the deploy guard uses the approved workflow policy and fails closed on unreadable inventory', () => {
  withFixture(
    {
      ...SINGLE_WORKER,
      'scripts/ci/worker-routing.json': {
        version: SNAPSHOT_VERSION,
        workers: {
          'services/sts/wrangler.jsonc': {
            production: {
              custom_domains: ['candidate.example.test'],
              preview_urls: true,
              routes: [],
              worker: 'sts',
              workers_dev: true,
            },
          },
        },
      },
    },
    root => {
      const approvedPath = join(root, 'workflow-revision-worker-routing.json');
      writeFileSync(
        approvedPath,
        formatSnapshot(snapshotFor(root, ['services/sts/wrangler.jsonc']))
      );

      // A policy copied into the candidate checkout cannot authorize its own change.
      const changed = structuredClone(STS_CONFIG);
      changed.routes = [
        { pattern: 'candidate.example.test', zone_name: 'example.test', custom_domain: true },
      ];
      writeFixture(root, 'services/sts/wrangler.jsonc', changed);
      assertRoutingFailure(() => checkDeploymentRouting(guardArgs(root, approvedPath)), {
        worker: 'services/sts',
        field: 'custom_domains',
      });

      // A generated config is normalized as the effective deploy config, not the source.
      writeFixture(root, 'services/sts/wrangler.jsonc', STS_CONFIG);
      writeFixture(root, 'services/sts/wrangler.runtime-generated.json', changed);
      assertRoutingFailure(
        () =>
          checkDeploymentRouting(
            guardArgs(root, approvedPath, { config: 'wrangler.runtime-generated.json' })
          ),
        { worker: 'services/sts', field: 'custom_domains' }
      );
      assertRoutingFailure(
        () => checkDeploymentRouting(guardArgs(root, approvedPath, { worker: undefined })),
        { worker: '(unknown)', field: 'worker identity' }
      );
    }
  );

  withFixture(SINGLE_WORKER, root => {
    const workerDir = join(root, 'services/sts');
    const approvedPath = join(root, 'approved-worker-routing.json');
    writeFileSync(approvedPath, formatSnapshot(snapshotFor(root, ['services/sts/wrangler.jsonc'])));

    assertRoutingFailure(
      () => checkDeploymentRouting(guardArgs(root, join(root, 'missing.json'))),
      { worker: 'repository', field: 'inventory' }
    );
    writeFileSync(approvedPath, '{not json');
    assertRoutingFailure(() => checkDeploymentRouting(guardArgs(root, approvedPath)), {
      worker: 'repository',
      field: 'inventory',
    });
    writeFileSync(
      approvedPath,
      formatSnapshot({
        version: SNAPSHOT_VERSION,
        workers: {
          'services/sts/wrangler.jsonc': {
            production: {
              custom_domains: ['same.example.test'],
              preview_urls: null,
              routes: [],
              worker: 'sts',
              workers_dev: true,
            },
          },
          'services/other/wrangler.jsonc': {
            production: {
              custom_domains: ['same.example.test'],
              preview_urls: null,
              routes: [],
              worker: 'other',
              workers_dev: true,
            },
          },
        },
      })
    );
    assert.throws(() => checkDeploymentRouting(guardArgs(root, approvedPath)), /overlaps Worker/);

    writeFileSync(approvedPath, formatSnapshot({ version: SNAPSHOT_VERSION, workers: {} }));
    assertRoutingFailure(() => checkDeploymentRouting(guardArgs(root, approvedPath)), {
      worker: 'services/sts',
      field: 'ownership',
    });

    rmSync(join(workerDir, 'wrangler.jsonc'));
    assertRoutingFailure(() => checkDeploymentRouting(guardArgs(root, approvedPath)), {
      worker: 'services/sts',
      field: 'config',
    });
    writeFixture(root, 'services/sts/wrangler.jsonc', '{broken');
    assertRoutingFailure(() => checkDeploymentRouting(guardArgs(root, approvedPath)), {
      worker: 'services/sts',
      field: 'config',
    });
    writeFixture(root, 'services/sts/wrangler.jsonc', STS_CONFIG);
    assertRoutingFailure(
      () => checkDeploymentRouting(guardArgs(root, approvedPath, { worker: '' })),
      { worker: '(unknown)', field: 'worker identity' }
    );
    assertRoutingFailure(
      () => checkDeploymentRouting(guardArgs(root, approvedPath, { environment: 'missing' })),
      { worker: 'services/sts', field: 'config' }
    );
  });
});
