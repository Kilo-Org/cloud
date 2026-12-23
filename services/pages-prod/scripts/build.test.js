import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'jsonc-parser';
import { readSource } from '../../pages/scripts/pinned.mjs';

const service = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('pins a valid Pages release in its own source.json', () => {
  const source = readSource(path.join(service, 'source.json'));
  assert.equal(source.repository, 'nteract/nteract');
  assert.match(source.tag, /^pages-[0-9a-f]{12}$/);
  assert.match(source.sha256, /^[0-9a-f]{64}$/);
});

test('configures the production pages Worker on pages.kiloapps.io', () => {
  const committed = parse(readFileSync(path.join(service, 'wrangler.jsonc'), 'utf8'));
  assert.equal(committed.name, 'pages');
  assert.equal(committed.vars.NOTEBOOK_CLOUD_PUBLIC_ORIGIN, 'https://pages.kiloapps.io');
  assert.equal(committed.vars.PAGES_KILO_AUDIENCE, 'pages');
  assert.deepEqual(committed.services, [
    {
      binding: 'STS',
      service: 'sts',
      entrypoint: 'SecretsBroker',
      props: { caller: 'pages' },
    },
  ]);
});
