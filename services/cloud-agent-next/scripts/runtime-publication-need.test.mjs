import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isRuntimeInputPath } from './runtime-input-paths.mjs';
import {
  catalogNeedsPublication,
  publicationNeeded,
  publishedShaFromRun,
  readLastPublishedSha,
  readRuntimeDiffFiles,
  readSourceCatalog,
  selectLastPublishedSha,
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

test('runtime input paths cover every runtime-affecting file and exclude Worker-only code', () => {
  for (const file of [
    'services/cloud-agent-next/Dockerfile.containers.runtime-free',
    'services/cloud-agent-next/runtime-targets.json',
    'services/cloud-agent-next/package.json',
    'services/cloud-agent-next/wrapper/build.ts',
    'services/cloud-agent-next/wrapper/src/index.ts',
    'services/cloud-agent-next/scripts/publish-runtime.ts',
    'services/cloud-agent-next/scripts/runtime-base.ts',
    'services/cloud-agent-next/scripts/resolve-runtime-source-sha.mjs',
    'services/cloud-agent-next/src/shared/runtime-distribution.ts',
    'services/cloud-agent-next/src/shared/kilo-cli-version.ts',
    'services/cloud-agent-next/src/sandbox-control/runtime-release.ts',
    'services/cloud-agent-next/src/sandbox-control/runtime-archive.ts',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'package.json',
    'patches/some.patch',
    '.github/workflows/cloud-agent-runtime-publish.yml',
  ]) {
    assert.equal(isRuntimeInputPath(file), true, file);
  }
  for (const file of [
    'apps/web/src/app/page.tsx',
    'services/session-sync/src/index.ts',
    'services/cloud-agent-next/src/index.ts',
    'services/cloud-agent-next/src/routes/worker.ts',
    'services/cloud-agent-next/wrapper-other/src/index.ts',
    '.github/workflows/deploy-cloud-agent-next.yml',
  ]) {
    assert.equal(isRuntimeInputPath(file), false, file);
  }
});

test('publication is skipped only when no runtime input changed since the last published SHA', () => {
  assert.equal(
    publicationNeeded({ sourceSha: newer, previousSha: older, files: ['apps/web/a.ts'] }),
    false
  );
  assert.equal(
    publicationNeeded({
      sourceSha: newer,
      previousSha: older,
      files: ['apps/web/a.ts', 'services/cloud-agent-next/wrapper/src/kilo-api.ts'],
    }),
    true
  );
  assert.equal(publicationNeeded({ sourceSha: older, previousSha: older, files: [] }), false);
  // Unknown previous publication or unreadable diff must fail closed to a full publication.
  assert.equal(
    publicationNeeded({ sourceSha: newer, previousSha: null, files: ['README.md'] }),
    true
  );
  assert.equal(
    publicationNeeded({ sourceSha: newer, previousSha: 'main', files: ['README.md'] }),
    true
  );
  assert.equal(publicationNeeded({ sourceSha: newer, previousSha: older, files: null }), true);
  assert.throws(
    () => publicationNeeded({ sourceSha: 'main', previousSha: older, files: [] }),
    /exact SHA/
  );
});

test('extracts the published SHA from a publication run', () => {
  assert.equal(
    publishedShaFromRun({
      display_title: 'Publish Cloud Agent runtime ' + older,
      head_sha: 'c'.repeat(40),
      event: 'workflow_run',
    }),
    older
  );
  assert.equal(
    publishedShaFromRun({
      display_title: 'Publish Cloud Agent runtime',
      head_sha: older,
      event: 'workflow_run',
    }),
    older
  );
  assert.equal(
    publishedShaFromRun({
      display_title: 'Publish Cloud Agent runtime ' + older,
      head_sha: older,
      event: 'workflow_dispatch',
    }),
    older
  );
  assert.equal(publishedShaFromRun({ display_title: 'Other', event: 'workflow_dispatch' }), null);
  assert.equal(
    publishedShaFromRun({ display_title: 'Other', head_sha: 'main', event: 'workflow_run' }),
    null
  );
});

test('selects the newest run whose full publish job succeeded', () => {
  const run = id => ({
    id,
    display_title: 'Publish Cloud Agent runtime ' + older,
    head_sha: 'c'.repeat(40),
    event: 'workflow_run',
  });
  assert.equal(
    selectLastPublishedSha([
      { run: run(1), jobs: [{ name: 'publish-sts', conclusion: 'skipped' }] },
      { run: run(2), jobs: [{ name: 'publish-sts', conclusion: 'success' }] },
    ]),
    older
  );
  assert.equal(
    selectLastPublishedSha([
      { run: run(1), jobs: [{ name: 'publish-sts', conclusion: 'failure' }] },
      { run: run(2), jobs: [{ name: 'publish-sts', conclusion: 'cancelled' }] },
    ]),
    null
  );
  assert.equal(
    selectLastPublishedSha([
      { run: run(1), jobs: [{ name: 'publish-sts', conclusion: 'success' }] },
      { run: run(2), jobs: [{ name: 'admit', conclusion: 'success' }] },
    ]),
    older
  );
});

test('reads the last published SHA from successful main runs with their jobs', async () => {
  const requested = [];
  const sha = await readLastPublishedSha('token', async url => {
    requested.push(url);
    if (url.includes('/workflows/cloud-agent-runtime-publish.yml/runs'))
      return Response.json({
        workflow_runs: [
          { id: 7, display_title: 'Publish Cloud Agent runtime ' + older },
          { id: 6, display_title: 'Publish Cloud Agent runtime ' + newer },
        ],
      });
    if (url.endsWith('/runs/7/jobs?per_page=100'))
      return Response.json({ jobs: [{ name: 'admit', conclusion: 'success' }] });
    return Response.json({ jobs: [{ name: 'publish-sts', conclusion: 'success' }] });
  });
  assert.equal(sha, newer);
  assert.equal(requested.length, 3);
  assert.match(
    requested[0],
    /\/actions\/workflows\/cloud-agent-runtime-publish\.yml\/runs\?branch=main&status=success/
  );
  assert.equal(
    requested[1],
    'https://api.github.com/repos/Kilo-Org/cloud/actions/runs/7/jobs?per_page=100'
  );
});

test('treats a rename out of runtime inputs as a runtime change', async () => {
  const files = await readRuntimeDiffFiles(older, newer, 'token', async () =>
    Response.json({
      status: 'ahead',
      files: [
        {
          filename: 'apps/web/src/moved-runtime-helper.ts',
          previous_filename: 'services/cloud-agent-next/wrapper/src/helper.ts',
        },
      ],
    })
  );
  assert.deepEqual(files, [
    'apps/web/src/moved-runtime-helper.ts',
    'services/cloud-agent-next/wrapper/src/helper.ts',
  ]);
  assert.equal(publicationNeeded({ sourceSha: newer, previousSha: older, files }), true);
});

test('fails closed when a rename source path is malformed', async () => {
  assert.equal(
    await readRuntimeDiffFiles(older, newer, 'token', async () =>
      Response.json({
        status: 'ahead',
        files: [{ filename: 'apps/web/a.ts', previous_filename: 42 }],
      })
    ),
    null
  );
  assert.equal(
    await readRuntimeDiffFiles(older, newer, 'token', async () =>
      Response.json({
        status: 'ahead',
        files: [{ filename: 'apps/web/a.ts', previous_filename: null }],
      })
    ),
    null
  );
});

test('reads changed files between two SHAs and fails closed on untrusted diffs', async () => {
  let url;
  const files = await readRuntimeDiffFiles(older, newer, 'token', async requested => {
    url = requested;
    return Response.json({
      status: 'ahead',
      files: [{ filename: 'apps/web/a.ts' }, { filename: 'README.md' }],
    });
  });
  assert.deepEqual(files, ['apps/web/a.ts', 'README.md']);
  assert.equal(url, `https://api.github.com/repos/Kilo-Org/cloud/compare/${older}...${newer}`);
  assert.deepEqual(
    await readRuntimeDiffFiles(older, newer, 'token', async () =>
      Response.json({ status: 'identical', files: [] })
    ),
    []
  );
  assert.equal(
    await readRuntimeDiffFiles(older, newer, 'token', async () =>
      Response.json({ status: 'diverged', files: [] })
    ),
    null
  );
  assert.equal(
    await readRuntimeDiffFiles(older, newer, 'token', async () =>
      Response.json({
        status: 'ahead',
        files: Array.from({ length: 300 }, () => ({ filename: 'x' })),
      })
    ),
    null
  );
  assert.equal(
    await readRuntimeDiffFiles(older, newer, 'token', async () =>
      Response.json({ status: 'ahead', files: [{ nope: true }] })
    ),
    null
  );
});
