import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { readLocalPortOffset } from './auth/paths';
import { localSyncGrantOrigins } from './native-sync-grant';

void test('native sync grant resolves UTS, STS and Session Sync origins from one offset', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kilo-native-grant-'));
  const previous = process.env.KILO_PORT_OFFSET;
  try {
    mkdirSync(join(dir, 'dev', 'logs'), { recursive: true });
    writeFileSync(
      join(dir, 'dev', 'logs', 'manifest.json'),
      JSON.stringify({ session: 'kilo-dev', portOffset: 700, services: [] })
    );
    const offset = readLocalPortOffset({ KILO_PORT_OFFSET: 'auto' }, dir);
    assert.equal(offset, 700);
    assert.deepEqual(localSyncGrantOrigins(offset), {
      origin: 'http://localhost:9517',
      issuer: 'http://localhost:9500',
      stsOrigin: 'http://localhost:9525',
    });

    process.env.KILO_PORT_OFFSET = '900';
    assert.deepEqual(localSyncGrantOrigins(), {
      origin: 'http://localhost:9717',
      issuer: 'http://localhost:9700',
      stsOrigin: 'http://localhost:9725',
    });
  } finally {
    if (previous === undefined) delete process.env.KILO_PORT_OFFSET;
    else process.env.KILO_PORT_OFFSET = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
