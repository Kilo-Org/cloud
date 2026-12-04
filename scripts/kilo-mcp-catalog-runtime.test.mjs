import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('the real PR catalog command rejects a missing summary before writing or running Kilo', () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const catalog = join(root, 'services/kilo-mcp/catalog.json');
  const scratch = mkdtempSync(join(tmpdir(), 'catalog-pr-runtime-'));
  try {
    const fixture = join(scratch, 'catalog.json');
    const hook = join(scratch, 'fixture.cjs');
    const cliMarker = join(scratch, 'kilo-invoked');
    const env = {
      ...process.env,
      POSTGRES_SCRIPT_URL: 'postgres://catalog-dump.invalid:5432/catalog',
    };
    const probe = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '-e',
        `
          require('./src/lib/load-env');
          require('dotenv').config({ path: '.env.test' });
          const { rootRouter } = require('./src/routers/root-router');
          const { buildCatalogRows, collectCatalogLeaves, readCommittedSummaries } =
            require('./src/scripts/mcp-catalog/catalog');
          const { rows } = buildCatalogRows(collectCatalogLeaves(rootRouter), readCommittedSummaries());
          console.log('CATALOG_REGRESSION_PATH=' + (rows[0]?.path ?? ''));
        `,
      ],
      {
        cwd: join(root, 'apps/web'),
        env: { ...env, IS_SCRIPT: 'true', TSX_TSCONFIG_PATH: 'tsconfig.scripts.json' },
        encoding: 'utf8',
        timeout: 60_000,
      }
    );
    assert.ifError(probe.error);
    assert.equal(probe.status, 0, probe.stderr);
    const missing = /^CATALOG_REGRESSION_PATH=([\w.]+)$/m.exec(probe.stdout)?.[1];
    assert.ok(missing, 'the live router must have a procedure with a committed summary');
    const rows = JSON.parse(readFileSync(catalog, 'utf8'));
    assert.equal(typeof rows[missing]?.summary, 'string');
    delete rows[missing].summary;
    const before = JSON.stringify(rows);
    writeFileSync(fixture, before);
    // Redirect only the catalog read/write; the command loads its real router and dependencies.
    writeFileSync(
      hook,
      `
      const fs = require('node:fs');
      const catalog = ${JSON.stringify(catalog)};
      const fixture = ${JSON.stringify(fixture)};
      for (const method of ['readFileSync', 'writeFileSync']) {
        const original = fs[method];
        fs[method] = (path, ...args) => original(path === catalog ? fixture : path, ...args);
      }
      require('node:module').syncBuiltinESMExports();
    `
    );
    const kilo = join(scratch, 'kilo');
    writeFileSync(kilo, '#!/bin/sh\ntouch "$CATALOG_CLI_MARKER"\nexit 87\n', { mode: 0o700 });
    const result = spawnSync(
      'pnpm',
      [
        '--filter',
        'web',
        'script',
        'src/scripts/mcp-catalog/dump.ts',
        '--',
        '--require-committed-summaries',
      ],
      {
        cwd: root,
        env: {
          ...env,
          CATALOG_CLI_MARKER: cliMarker,
          KILO_BIN: kilo,
          NODE_OPTIONS: `--require=${JSON.stringify(hook)}`,
        },
        encoding: 'utf8',
        timeout: 60_000,
      }
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(
      result.stderr,
      /Missing committed summaries in services\/kilo-mcp\/catalog\.json:/
    );
    assert.ok(result.stderr.split('\n').includes(`  ${missing}`));
    assert.equal(readFileSync(fixture, 'utf8'), before);
    assert.equal(existsSync(cliMarker), false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
