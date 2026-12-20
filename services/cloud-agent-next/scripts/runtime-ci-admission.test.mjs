import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admitRuntimePublication, readAdmissionMetadata } from './runtime-ci-admission.mjs';
import * as ciAdmission from './runtime-ci-admission.mjs';
import * as admissionPolicy from './runtime-admission-policy.mjs';

test('re-exports the canonical admission policy for drift prevention', () => {
  for (const [name, value] of Object.entries(admissionPolicy)) {
    assert.equal(ciAdmission[name], value, name);
  }
});

function fixture() {
  const repository = { id: 42, full_name: 'Kilo-Org/cloud' };
  const workflow = { id: 8, name: 'CI', path: '.github/workflows/ci.yml', state: 'active' };
  const run = {
    id: 9,
    workflow_id: 8,
    name: 'CI',
    event: 'push',
    head_branch: 'main',
    status: 'completed',
    conclusion: 'success',
    head_sha: 'a'.repeat(40),
    repository,
    head_repository: repository,
  };
  return { repository, workflow, run, event: { repository, workflow_run: structuredClone(run) } };
}
test('reads admission metadata from the exact GitHub API resources', async () => {
  const urls = [];
  const metadata = await readAdmissionMetadata(9, 'token', async url => {
    urls.push(url);
    return new Response(JSON.stringify({ url }));
  });
  assert.deepEqual(urls, [
    'https://api.github.com/repos/Kilo-Org/cloud/actions/runs/9',
    'https://api.github.com/repos/Kilo-Org/cloud/actions/workflows/ci.yml',
    'https://api.github.com/repos/Kilo-Org/cloud',
  ]);
  assert.deepEqual(
    metadata.map(item => item.url),
    urls
  );
});
test('rejects non-OK admission metadata responses', async () => {
  await assert.rejects(
    readAdmissionMetadata(9, 'token', async () => new Response('{}', { status: 500 })),
    /CI admission metadata could not be verified/
  );
});
test('sends authenticated versioned GitHub API requests with a timeout', async () => {
  const requests = [];
  await readAdmissionMetadata(9, 'token', async (url, init) => {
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
test('admits only the exact successful main CI SHA', () => {
  const f = fixture();
  assert.equal(admitRuntimePublication(f.event, f.run, f.workflow, f.repository), 'a'.repeat(40));
});
for (const [name, mutate] of [
  [
    'pull request run',
    f => {
      f.run.event = 'pull_request';
    },
  ],
  [
    'merge queue run',
    f => {
      f.run.event = 'merge_group';
    },
  ],
  [
    'pull request trigger',
    f => {
      f.event.workflow_run.event = 'pull_request';
    },
  ],
  [
    'merge queue trigger',
    f => {
      f.event.workflow_run.event = 'merge_group';
    },
  ],
  [
    'run repository ID mismatch',
    f => {
      f.run.repository = { id: 99 };
    },
  ],
  [
    'different workflow name',
    f => {
      f.workflow.name = 'Other';
    },
  ],
  [
    'inactive workflow',
    f => {
      f.workflow.state = 'disabled_manually';
    },
  ],
  [
    'failed CI',
    f => {
      f.run.conclusion = 'failure';
    },
  ],
  [
    'cancelled CI',
    f => {
      f.event.workflow_run.conclusion = 'cancelled';
    },
  ],
  [
    'different branch',
    f => {
      f.run.head_branch = 'feature';
    },
  ],
  [
    'fork',
    f => {
      f.run.head_repository = { id: 99 };
    },
  ],
  [
    'forged repository name',
    f => {
      f.event.repository = { ...f.repository, full_name: 'fork/cloud' };
    },
  ],
  [
    'repository ID mismatch',
    f => {
      f.event.repository = { ...f.repository, id: 99 };
    },
  ],
  [
    'different workflow path',
    f => {
      f.workflow.path = '.github/workflows/other.yml';
    },
  ],
  [
    'different workflow ID',
    f => {
      f.run.workflow_id = 7;
    },
  ],
  [
    'different run',
    f => {
      f.event.workflow_run.id = 10;
    },
  ],
  [
    'different SHA',
    f => {
      f.event.workflow_run.head_sha = 'b'.repeat(40);
    },
  ],
  [
    'malformed SHA',
    f => {
      f.run.head_sha = 'main';
      f.event.workflow_run.head_sha = 'main';
    },
  ],
  [
    'incomplete run',
    f => {
      f.run.status = 'in_progress';
    },
  ],
])
  test('rejects ' + name, () => {
    const f = fixture();
    mutate(f);
    assert.throws(() => admitRuntimePublication(f.event, f.run, f.workflow, f.repository));
  });
