import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  catalogNeedsPublication,
  publicationNeeded,
  readSourceCatalog,
} from './runtime-publication-need.mjs';

const preinstalled = { mode: 'preinstalled', image: 'all-in-one' };
const downloaded = { mode: 'downloaded', image: 'runtime-free' };
const older = 'a'.repeat(40);
const newer = 'b'.repeat(40);

test('every valid target needs publication and retired selections are rejected', () => {
  assert.throws(() => catalogNeedsPublication({ default: preinstalled, targets: {} }), /Invalid/);
  assert.throws(
    () => catalogNeedsPublication({ default: downloaded, targets: { production: preinstalled } }),
    /Invalid/
  );
  assert.equal(catalogNeedsPublication({ default: downloaded, targets: {} }), true);
  assert.throws(() => catalogNeedsPublication({ default: preinstalled }), /Invalid/);
});

test('reads the catalog at the exact source SHA', async () => {
  let url;
  const catalog = await readSourceCatalog(older, 'token', async requested => {
    url = requested;
    return new Response(JSON.stringify({ default: downloaded, targets: {} }));
  });
  assert.equal(
    url,
    'https://api.github.com/repos/Kilo-Org/cloud/contents/services/cloud-agent-next/runtime-targets.json?ref=' +
      older
  );
  assert.equal(catalogNeedsPublication(catalog), true);
  await assert.rejects(readSourceCatalog('main', 'token'), /exact SHA/);
  await assert.rejects(
    readSourceCatalog(older, 'token', async () => new Response('', { status: 404 })),
    /could not be read/
  );
});

test('a published marker cache hit skips publication; any miss fails closed', () => {
  assert.equal(publicationNeeded({ resolvedSha: older, cacheHit: true }), false);
  assert.equal(publicationNeeded({ resolvedSha: older, cacheHit: 'true' }), false);
  assert.equal(publicationNeeded({ resolvedSha: older, cacheHit: false }), true);
  assert.equal(publicationNeeded({ resolvedSha: older, cacheHit: 'false' }), true);
  assert.equal(publicationNeeded({ resolvedSha: older }), true);
  // Revert and rename-out commits have a new resolved SHA and therefore a cache miss.
  assert.equal(publicationNeeded({ resolvedSha: newer, cacheHit: false }), true);
  assert.throws(
    () => publicationNeeded({ resolvedSha: 'main', cacheHit: true }),
    /exact resolved runtime SHA/
  );
  assert.throws(() => publicationNeeded({ cacheHit: true }), /exact resolved runtime SHA/);
});
