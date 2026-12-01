import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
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
    const rows = JSON.parse(readFileSync(catalog, 'utf8'));
    const missing = Object.keys(rows).find(path => typeof rows[path].summary === 'string');
    assert.ok(missing);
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
    writeFileSync(join(scratch, 'kilo'), '#!/bin/sh\ntouch "$CATALOG_CLI_MARKER"\nexit 87\n', {
      mode: 0o700,
    });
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
          ...process.env,
          CATALOG_CLI_MARKER: cliMarker,
          NODE_OPTIONS: `--require=${JSON.stringify(hook)}`,
          PATH: `${scratch}${delimiter}${process.env.PATH}`,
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
