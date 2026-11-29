import assert from 'node:assert/strict';
import test from 'node:test';

import { admitProjectConfig, runVercelBuildPreflight } from './vercel-build-preflight.mjs';
import { runPreflightStep } from './vercel-build-preflight-step.mjs';

const PROJECT = 'kilocode-app';

function project(overrides = {}) {
  return { framework: 'nextjs', buildCommand: 'pnpm run build', ...overrides };
}

function fakeApi(status, body) {
  const calls = [];
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers });
      return new Response(JSON.stringify(body ?? {}), { status });
    },
  };
}

test('a live project that runs its package build script is admitted', () => {
  for (const buildCommand of ['pnpm run build', 'pnpm build', 'npm run build']) {
    assert.deepEqual(admitProjectConfig({ project: PROJECT, config: project({ buildCommand }) }), {
      outcome: 'admitted',
      project: PROJECT,
      buildCommand,
    });
  }
});

test('an unset command is the framework default and is admitted', () => {
  // Next.js runs the package.json `build` script when the project has one, so only an explicit
  // override can bypass the exporter; the zero-receipt proof backstops the default path.
  for (const buildCommand of [undefined, null, '']) {
    assert.deepEqual(admitProjectConfig({ project: PROJECT, config: project({ buildCommand }) }), {
      outcome: 'admitted',
      project: PROJECT,
      buildCommand: 'default',
    });
  }
});

test('anything but the exact package script refuses, and the command is never echoed', () => {
  // A command that merely starts with the script can suppress the hook's failure, and one that
  // chains another command can too: only an exact allowlisted string is admitted.
  for (const buildCommand of [
    'next build',
    'pnpm --filter web build',
    'vite build',
    'deploy',
    'yarn run build',
    'yarn build',
    'pnpm run build && true',
    'pnpm run build; true',
    'pnpm run build || true',
    '(pnpm run build)',
    'pnpm run build --silent',
    ' pnpm run build',
    'pnpm run build ',
    'bash -c "pnpm run build"',
  ]) {
    const result = admitProjectConfig({ project: PROJECT, config: project({ buildCommand }) });
    assert.deepEqual(result, { outcome: 'bypasses_build_script' }, String(buildCommand));
    assert.deepEqual(Object.keys(result), ['outcome'], 'the refusal carries no command text');
  }
});

test('a project that is not the Next.js preset refuses, and malformed input is an error', () => {
  assert.deepEqual(admitProjectConfig({ project: PROJECT, config: project({ framework: null }) }), {
    outcome: 'unexpected_framework',
    framework: 'null',
  });
  assert.deepEqual(
    admitProjectConfig({ project: PROJECT, config: project({ framework: 'vite' }) }),
    {
      outcome: 'unexpected_framework',
      framework: 'vite',
    }
  );
  for (const config of [null, undefined, 'x', 1]) {
    assert.deepEqual(admitProjectConfig({ project: PROJECT, config }), {
      outcome: 'invalid_input',
    });
  }
});

test('the API read names the project, sends the token, and fails closed on any refusal', async () => {
  const admitted = fakeApi(200, project());
  assert.deepEqual(
    await runVercelBuildPreflight({
      project: PROJECT,
      projectId: 'prj_1',
      teamId: 'team_1',
      token: 'fixture-token',
      fetchImpl: admitted.fetchImpl,
    }),
    { outcome: 'admitted', project: PROJECT, buildCommand: 'pnpm run build' }
  );
  assert.equal(admitted.calls[0].url, 'https://api.vercel.com/v9/projects/prj_1?teamId=team_1');
  assert.equal(admitted.calls[0].headers.authorization, 'Bearer fixture-token');

  const bypass = fakeApi(200, project({ buildCommand: 'next build' }));
  assert.deepEqual(
    await runVercelBuildPreflight({
      project: PROJECT,
      projectId: 'prj_1',
      token: 'fixture-token',
      fetchImpl: bypass.fetchImpl,
    }),
    { outcome: 'bypasses_build_script' }
  );

  for (const [status, body] of [
    [404, {}],
    [500, {}],
  ]) {
    const refused = fakeApi(status, body);
    assert.deepEqual(
      await runVercelBuildPreflight({
        project: PROJECT,
        projectId: 'prj_1',
        token: 'fixture-token',
        fetchImpl: refused.fetchImpl,
      }),
      { outcome: 'unreadable', status }
    );
  }

  const throwing = async () => {
    throw new Error('network');
  };
  assert.deepEqual(
    await runVercelBuildPreflight({
      project: PROJECT,
      projectId: 'prj_1',
      token: 'fixture-token',
      fetchImpl: throwing,
    }),
    { outcome: 'unreadable' }
  );

  assert.deepEqual(
    await runVercelBuildPreflight({
      project: PROJECT,
      projectId: '',
      token: 't',
      fetchImpl: throwing,
    }),
    { outcome: 'invalid_input' }
  );
});

test('the step exits 0 only when admitted and never prints the token', async () => {
  const lines = [];
  const write = line => lines.push(line);
  const env = {
    VERCEL_PROJECT_ID: 'prj_1',
    VERCEL_ORG_ID: 'team_1',
    VERCEL_TOKEN: 'fixture-token',
  };

  assert.equal(
    await runPreflightStep({
      project: PROJECT,
      env,
      fetchImpl: fakeApi(200, project()).fetchImpl,
      write,
    }),
    0
  );
  assert.deepEqual(lines, [`preflight\t${PROJECT}\tadmitted\tpnpm run build`]);

  lines.length = 0;
  assert.equal(
    await runPreflightStep({
      project: PROJECT,
      env,
      fetchImpl: fakeApi(200, project({ buildCommand: null })).fetchImpl,
      write,
    }),
    0
  );
  assert.deepEqual(lines, [`preflight\t${PROJECT}\tadmitted\tdefault`]);

  lines.length = 0;
  const exit = await runPreflightStep({
    project: PROJECT,
    env,
    fetchImpl: fakeApi(200, project({ buildCommand: 'next build' })).fetchImpl,
    write,
  });
  assert.equal(exit, 1);
  assert.deepEqual(lines, [`build command override refused for ${PROJECT}`]);
  assert.equal(lines.join('\n').includes('next build'), false);
  assert.equal(lines.join('\n').includes('fixture-token'), false);

  // Without a token there is nothing to prove, so the step refuses rather than passing silently.
  assert.equal(
    await runPreflightStep({
      project: PROJECT,
      env: { VERCEL_PROJECT_ID: 'prj_1' },
      fetchImpl: async () => new Response('{}'),
      write,
    }),
    1
  );
});
