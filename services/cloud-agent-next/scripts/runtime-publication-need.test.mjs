import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  catalogNeedsPublication,
  publicationNeeded,
  readSourceCatalog,
} from './runtime-publication-need.mjs';

const scriptPath = fileURLToPath(new URL('./runtime-publication-need.mjs', import.meta.url));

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

function runScript(env) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-publication-need-'));
  try {
    const preload = path.join(dir, 'stub-fetch.mjs');
    const output = path.join(dir, 'github-output.txt');
    const status = env.STUB_FETCH_STATUS ?? '200';
    const body =
      env.STUB_FETCH_BODY ??
      JSON.stringify({ default: downloaded, targets: { production: downloaded } });
    fs.writeFileSync(
      preload,
      `globalThis.fetch = async () => new Response(${JSON.stringify(body)}, { status: ${JSON.stringify(status)} });\n`
    );
    const result = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(preload).href, scriptPath],
      {
        env: {
          ...process.env,
          GITHUB_TOKEN: 'test-token',
          GITHUB_OUTPUT: output,
          STUB_FETCH_STATUS: status,
          STUB_FETCH_BODY: body,
          ...env,
        },
        encoding: 'utf8',
      }
    );
    const written = fs.existsSync(output) ? fs.readFileSync(output, 'utf8') : '';
    return { result, written };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('main skips publication on a published cache hit', () => {
  const { result, written } = runScript({
    SOURCE_SHA: older,
    RESOLVED_SHA: newer,
    PUBLISHED_CACHE_HIT: 'true',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(written, 'needed=false\n');
});

test('main requests publication on a cache miss', () => {
  for (const cacheHit of ['false', undefined]) {
    const env = { SOURCE_SHA: older, RESOLVED_SHA: newer };
    if (cacheHit !== undefined) env.PUBLISHED_CACHE_HIT = cacheHit;
    const { result, written } = runScript(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(written, 'needed=true\n');
  }
});

test('main fails closed to publication when the resolved SHA is invalid or missing', () => {
  for (const resolvedSha of ['main', undefined]) {
    const env = { SOURCE_SHA: older, PUBLISHED_CACHE_HIT: 'true' };
    if (resolvedSha !== undefined) env.RESOLVED_SHA = resolvedSha;
    const { result, written } = runScript(env);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(written, 'needed=true\n');
  }
});

test('main fails without writing output when the catalog cannot be read or validated', () => {
  for (const stub of [
    { STUB_FETCH_STATUS: '500', STUB_FETCH_BODY: '' },
    {
      STUB_FETCH_STATUS: '200',
      STUB_FETCH_BODY: '{"default":{"mode":"preinstalled","image":"all-in-one"}}',
    },
    { STUB_FETCH_STATUS: '200', STUB_FETCH_BODY: 'not json' },
  ]) {
    const { result, written } = runScript({
      SOURCE_SHA: older,
      RESOLVED_SHA: newer,
      PUBLISHED_CACHE_HIT: 'true',
      ...stub,
    });
    assert.notEqual(result.status, 0);
    assert.equal(written, '');
  }
});
