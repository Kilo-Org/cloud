import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  admitManualRuntimePublication,
  readManualAdmissionMetadata,
} from './runtime-manual-admission.mjs';
import * as manualAdmission from './runtime-manual-admission.mjs';
import * as admissionPolicy from './runtime-admission-policy.mjs';

test('re-exports the canonical admission policy for drift prevention', () => {
  for (const [name, value] of Object.entries(admissionPolicy)) {
    assert.equal(manualAdmission[name], value, name);
  }
});

function fixture() {
  const repository = { id: 42, full_name: 'Kilo-Org/cloud' };
  const workflow = { id: 8, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' };
  const run = {
    id: 9,
    workflow_id: 8,
    name: 'CI',
    path: '.github/workflows/ci.yml',
    event: 'push',
    head_branch: 'main',
    status: 'completed',
    conclusion: 'success',
    head_sha: 'a'.repeat(40),
    repository,
    head_repository: repository,
  };
  return {
    repository,
    workflow,
    run,
    sourceSha: 'a'.repeat(40),
    ref: 'refs/heads/main',
    runs: [run],
  };
}

function admit(f) {
  return admitManualRuntimePublication({
    sourceSha: f.sourceSha,
    ref: f.ref,
    runs: f.runs,
    workflow: f.workflow,
    repository: f.repository,
  });
}

test('admits a manual main SHA with a successful trusted CI run', () => {
  const f = fixture();
  assert.equal(admit(f), 'a'.repeat(40));
});

for (const [name, mutate] of [
  [
    'a non-main ref',
    f => {
      f.ref = 'refs/heads/feature';
    },
  ],
  [
    'a tag ref',
    f => {
      f.ref = 'refs/tags/v1';
    },
  ],
  [
    'a malformed SHA',
    f => {
      f.sourceSha = 'main';
    },
  ],
  [
    'a different SHA',
    f => {
      f.sourceSha = 'b'.repeat(40);
    },
  ],
  [
    'a failed run',
    f => {
      f.run.conclusion = 'failure';
    },
  ],
  [
    'an incomplete run',
    f => {
      f.run.status = 'in_progress';
    },
  ],
  [
    'a pull request run',
    f => {
      f.run.event = 'pull_request';
    },
  ],
  [
    'a non-main branch',
    f => {
      f.run.head_branch = 'feature';
    },
  ],
  [
    'a fork',
    f => {
      f.run.head_repository = { id: 99 };
    },
  ],
  [
    'a different workflow path',
    f => {
      f.run.path = '.github/workflows/other.yml';
    },
  ],
  [
    'an inactive workflow',
    f => {
      f.workflow.state = 'disabled_manually';
    },
  ],
  [
    'a different repository name',
    f => {
      f.repository.full_name = 'fork/cloud';
    },
  ],
  [
    'a missing run',
    f => {
      f.runs = [];
    },
  ],
  [
    'a missing run ID',
    f => {
      f.run.id = undefined;
    },
  ],
  [
    'a run repository ID mismatch',
    f => {
      f.run.repository = { id: 99 };
    },
  ],
  [
    'a different workflow ID',
    f => {
      f.run.workflow_id = 7;
    },
  ],
  [
    'a different workflow name',
    f => {
      f.workflow.name = 'Other';
    },
  ],
])
  test('rejects ' + name, () => {
    const f = fixture();
    mutate(f);
    assert.throws(() => admit(f));
  });

test('reads only the CI workflow, repository and successful main CI run list', async () => {
  const f = fixture();
  const urls = [];
  const metadata = await readManualAdmissionMetadata(f.sourceSha, 'token', async url => {
    urls.push(url);
    if (url.includes('/runs?head_sha=')) {
      return new Response(JSON.stringify({ workflow_runs: [f.run] }));
    }
    if (url.endsWith('/actions/workflows/ci.yml')) {
      return new Response(JSON.stringify(f.workflow));
    }
    return new Response(JSON.stringify(f.repository));
  });
  assert.deepEqual(urls, [
    'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/ci.yml',
    'https://api.github.com/repos/Kilo-Org/cloud',
    'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/ci.yml/runs?head_sha=' +
      f.sourceSha +
      '&event=push&status=success&per_page=10',
  ]);
  assert.deepEqual(metadata.runs, [f.run]);
  assert.equal(
    admitManualRuntimePublication({
      sourceSha: f.sourceSha,
      ref: f.ref,
      runs: metadata.runs,
      workflow: metadata.workflow,
      repository: metadata.repository,
    }),
    f.sourceSha
  );
});

test('rejects non-OK manual admission metadata responses', async () => {
  await assert.rejects(
    readManualAdmissionMetadata(
      'a'.repeat(40),
      'token',
      async () => new Response('{}', { status: 500 })
    ),
    /CI admission metadata could not be verified/
  );
});

test('sends authenticated versioned GitHub API requests with a timeout', async () => {
  const requests = [];
  await readManualAdmissionMetadata('a'.repeat(40), 'token', async (url, init) => {
    requests.push({ url, init });
    return new Response(JSON.stringify({}));
  });
  assert.equal(requests.length, 3);
  for (const { init } of requests) {
    assert.equal(init.headers.Authorization, 'Bearer token');
    assert.equal(init.headers.Accept, 'application/vnd.github+json');
    assert.equal(init.headers['X-GitHub-Api-Version'], '2022-11-28');
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test('treats a missing workflow_runs list as no candidates', async () => {
  const metadata = await readManualAdmissionMetadata('a'.repeat(40), 'token', async url => {
    if (url.includes('/runs?head_sha=')) return new Response(JSON.stringify({}));
    return new Response(JSON.stringify({}));
  });
  assert.deepEqual(metadata.runs, []);
});

test('rejects a malformed manual SHA before any request', async () => {
  await assert.rejects(
    readManualAdmissionMetadata('main', 'token', async () => {
      throw new Error('unexpected request');
    })
  );
});
