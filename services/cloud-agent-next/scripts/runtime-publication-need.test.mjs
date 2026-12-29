import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  catalogNeedsPublication,
  publicationNeeded,
  readLastPublishedSha,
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

test('a published marker cache hit skips publication without reading run history', () => {
  assert.equal(
    publicationNeeded({ resolvedSha: older, lastPublishedSha: null, cacheHit: true }),
    false
  );
  assert.equal(
    publicationNeeded({ resolvedSha: older, lastPublishedSha: newer, cacheHit: 'true' }),
    false
  );
});

test('a cache miss publishes unless the last published SHA equals the resolved runtime SHA', () => {
  assert.equal(
    publicationNeeded({ resolvedSha: newer, lastPublishedSha: newer, cacheHit: false }),
    false
  );
  assert.equal(
    publicationNeeded({ resolvedSha: newer, lastPublishedSha: older, cacheHit: false }),
    true
  );
  // A revert commit is a new runtime-source commit even if its tree matches an older published SHA.
  const revert = 'c'.repeat(40);
  assert.equal(
    publicationNeeded({ resolvedSha: revert, lastPublishedSha: older, cacheHit: false }),
    true
  );
  assert.equal(
    publicationNeeded({ resolvedSha: newer, lastPublishedSha: null, cacheHit: false }),
    true
  );
  assert.throws(
    () => publicationNeeded({ resolvedSha: 'main', lastPublishedSha: newer }),
    /exact resolved runtime SHA/
  );
});

test('paginates successful main runs up to 5 pages and finds the newest publish-sts success', async () => {
  const requested = [];
  const run = (id, sha) => ({
    id,
    display_title: 'Publish Cloud Agent runtime ' + sha,
  });
  const request = async url => {
    requested.push(url);
    if (url.includes('/runs?branch=main&status=success&per_page=100&page=1')) {
      return Response.json({
        workflow_runs: Array.from({ length: 100 }, (_, index) => run(1000 + index, older)),
      });
    }
    if (url.includes('/runs?branch=main&status=success&per_page=100&page=2')) {
      return Response.json({ workflow_runs: [run(7, newer)] });
    }
    if (url.includes('/runs/7/jobs?per_page=100')) {
      return Response.json({ jobs: [{ name: 'publish-sts', conclusion: 'success' }] });
    }
    return Response.json({ jobs: [{ name: 'publish-sts', conclusion: 'skipped' }] });
  };
  assert.equal(await readLastPublishedSha('token', request), newer);
  assert.ok(
    requested.includes(
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=success&per_page=100&page=1'
    )
  );
  assert.ok(
    requested.includes(
      'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/cloud-agent-runtime-publish.yml/runs?branch=main&status=success&per_page=100&page=2'
    )
  );
  assert.equal(
    requested.filter(url =>
      url.includes('/actions/workflows/cloud-agent-runtime-publish.yml/runs?')
    ).length,
    2
  );
});

test('returns null after reading five full pages without a published runtime', async () => {
  let runPages = 0;
  const request = async url => {
    if (url.includes('/runs?branch=main&status=success&per_page=100&page=')) {
      runPages += 1;
      return Response.json({
        workflow_runs: Array.from({ length: 100 }, (_, index) => ({
          id: runPages * 1000 + index,
          display_title: 'Publish Cloud Agent runtime ' + older,
        })),
      });
    }
    return Response.json({ jobs: [{ name: 'publish-sts', conclusion: 'skipped' }] });
  };
  assert.equal(await readLastPublishedSha('token', request), null);
  assert.equal(runPages, 5);
});

test('stops paginating when a run page is shorter than 100 entries', async () => {
  let runPages = 0;
  const request = async url => {
    if (url.includes('/runs?branch=main&status=success&per_page=100&page=')) {
      runPages += 1;
      return Response.json({
        workflow_runs: [{ id: 1, display_title: 'Publish Cloud Agent runtime ' + older }],
      });
    }
    return Response.json({ jobs: [{ name: 'publish-sts', conclusion: 'skipped' }] });
  };
  assert.equal(await readLastPublishedSha('token', request), null);
  assert.equal(runPages, 1);
});
