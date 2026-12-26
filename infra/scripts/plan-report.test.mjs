import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { UNREPORTED_ATTRIBUTES } from './plan-report.mjs';

const SCRIPT = fileURLToPath(new URL('./plan-report.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CANARY = 'CANARY_PLAN_REPORT_7f2a9b1c4d';
const REAL_TOFU = (() => {
  for (const dir of (process.env.PATH || '').split(':')) {
    const candidate = join(dir, 'tofu');
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // Keep looking.
    }
  }
  return null;
})();

const FAKE_TOFU = `#!/usr/bin/env bash
set -u
cmd="\${1:-}"
shift || true
has_arg() { local want="$1"; shift; for arg in "$@"; do [ "$arg" = "$want" ] && return 0; done; return 1; }
has_arg -no-color "$@" || exit 97
if [ -n "\${FAKE_ENV_LOG:-}" ]; then
  echo "$cmd $(env | grep -E '^(AXIOM_API_TOKEN|CLOUDFLARE_API_TOKEN|GITHUB_TOKEN|INFISICAL_TOKEN|STRIPE_API_KEY|SUPABASE_ACCESS_TOKEN|VERCEL_API_TOKEN)=.*-test$' | sort | paste -sd ' ' -)" >> "$FAKE_ENV_LOG"
fi
is_saved_plan() { [ "\${1##*/}" = tfplan ] && cmp -s "$1" "$FAKE_PLAN_JSON"; }
case "$cmd" in
  init)
    echo "init stdout \${FAKE_CANARY:-canary}"
    if [ -n "\${FAKE_INIT_STDERR:-}" ]; then printf '%s\\n' "$FAKE_INIT_STDERR" >&2; else echo "init stderr \${FAKE_CANARY:-canary}" >&2; fi
    exit "\${FAKE_INIT_EXIT:-0}"
    ;;
  plan)
    out=""
    for arg in "$@"; do
      case "$arg" in
        -out=*) out="\${arg#-out=}" ;;
      esac
    done
    printf '%s\\n' "\${FAKE_PLAN_STDOUT:-plan stdout \${FAKE_CANARY:-canary}}"
    if [ -n "\${FAKE_PLAN_STDERR:-}" ]; then printf '%s\\n' "$FAKE_PLAN_STDERR" >&2; else echo "plan stderr \${FAKE_CANARY:-canary}" >&2; fi
    has_arg -detailed-exitcode "$@" || exit 97
    code="\${FAKE_PLAN_EXIT:-0}"
    if [ "$code" = "0" ] || [ "$code" = "2" ]; then
      if [ -n "$out" ] && [ "\${FAKE_PLAN_WRITE:-1}" = "1" ]; then
        cp "$FAKE_PLAN_JSON" "$out"
      fi
    fi
    exit "$code"
    ;;
  show)
    is_saved_plan "\${!#}" || exit 97
    code="\${FAKE_SHOW_EXIT:-0}"
    if [ "$code" != "0" ]; then
      if [ -n "\${FAKE_SHOW_STDERR:-}" ]; then printf '%s\\n' "$FAKE_SHOW_STDERR" >&2; else echo "show error \${FAKE_CANARY:-canary}" >&2; fi
      exit "$code"
    fi
    cat "$FAKE_PLAN_JSON"
    echo "show stderr \${FAKE_CANARY:-canary}" >&2
    exit 0
    ;;
  apply)
    # Only the saved plan that the guards checked can be applied.
    is_saved_plan "\${!#}" || exit 97
    echo "apply stdout \${FAKE_CANARY:-canary}"
    if [ -n "\${FAKE_APPLY_STDERR:-}" ]; then printf '%s\\n' "$FAKE_APPLY_STDERR" >&2; else echo "apply stderr \${FAKE_CANARY:-canary}" >&2; fi
    exit "\${FAKE_APPLY_EXIT:-0}"
    ;;
  *)
    echo "unknown command" >&2
    exit 99
    ;;
esac
`;

const DEFAULT_HCL = `variable "names" {
  default = {
    allowed_key = "x"
    "allowed-key" = "y"
  }
}
resource "cloudflare_queue" "jobs" {}
resource "cloudflare_queue" "broken" {}
resource "cloudflare_queue" "second" {}
resource "cloudflare_d1_database" "first" {}
resource "cloudflare_zone" "healthy" {}
data "external" "lookup" {}
`;

function resourceChange(
  address,
  actions,
  {
    before = { input: CANARY },
    after = { input: CANARY },
    afterUnknown = {},
    fields = {},
    resourceFields = {},
  } = {}
) {
  return {
    address,
    mode: 'managed',
    type: address.split('.')[0],
    name: address.split('.').slice(1).join('.'),
    provider_name: 'test',
    ...resourceFields,
    change: {
      actions,
      before,
      after,
      after_unknown: afterUnknown,
      before_sensitive: false,
      after_sensitive: false,
      ...fields,
    },
  };
}

function plan(resourceChanges = [], extra = {}) {
  return {
    format_version: '1.2',
    terraform_version: '1.9.1',
    planned_values: { root_module: {} },
    resource_changes: resourceChanges,
    errored: false,
    complete: true,
    ...extra,
  };
}

function setup({ hcl = DEFAULT_HCL, planText, planObject, env = {} } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'plan-report-test-'));
  const root = join(base, 'root');
  const runnerTemp = join(base, 'runner');
  const planDir = join(base, 'plan');
  const binDir = join(base, 'bin');
  const planJsonPath = join(base, 'fixture-plan.json');
  mkdirSync(root, { recursive: true });
  mkdirSync(runnerTemp, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(root, 'main.tf'), hcl);
  writeFileSync(join(binDir, 'tofu'), FAKE_TOFU, { mode: 0o755 });
  writeFileSync(planJsonPath, planText ?? JSON.stringify(planObject ?? plan()), 'utf8');
  return { base, root, runnerTemp, planDir, binDir, planJsonPath, env };
}

const PROVIDER_TIMEOUT = 120000;

function processLimit(deadline) {
  return { timeout: Math.max(1, deadline - Date.now()), killSignal: 'SIGKILL' };
}

function run(fixture, args, env = {}, deadline = Date.now() + PROVIDER_TIMEOUT) {
  const baseEnv = { ...process.env };
  for (const name of Object.keys(baseEnv)) {
    if (name.startsWith('TF_LOG') || name === 'TOFU_BIN') delete baseEnv[name];
  }
  const result = spawnSync(process.execPath, [SCRIPT, ...args], {
    ...processLimit(deadline),
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {
      ...baseEnv,
      PATH: `${fixture.binDir}:${process.env.PATH}`,
      RUNNER_TEMP: fixture.runnerTemp,
      FAKE_PLAN_JSON: fixture.planJsonPath,
      FAKE_CANARY: CANARY,
      ...fixture.env,
      ...env,
    },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.stdout.includes(CANARY), false, `stdout leaked canary:\n${result.stdout}`);
  assert.equal(result.stderr.includes(CANARY), false, `stderr leaked canary:\n${result.stderr}`);
  return result;
}

function cleanup(fixture) {
  rmSync(fixture.base, { recursive: true, force: true });
}

function assertNoLogsLeft(fixture) {
  assert.deepEqual(readdirSync(fixture.runnerTemp), []);
}

test('clean plan prints clean state, zero counts, and no values', () => {
  const fixture = setup({
    planObject: plan(
      [
        resourceChange('terraform_data.unchanged', ['no-op'], {
          before: { id: CANARY, input: CANARY },
          after: { id: CANARY, input: CANARY },
        }),
      ],
      {
        output_changes: {
          unchanged: { actions: ['no-op'], before: CANARY, after: CANARY },
        },
      }
    ),
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root], { FAKE_PLAN_EXIT: '0' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^root: ${fixture.root}$`, 'm'));
    assert.match(result.stdout, /^state: clean$/m);
    assert.match(
      result.stdout,
      /^counts: import=0 create=0 update=0 delete=0 replace=0 forget=0 move=0$/m
    );
    assert.match(result.stdout, /^not in plan: 0$/m);
    assert.equal(result.stdout.trim().split('\n').length, 4);
    assert.equal(result.stdout.includes('terraform_data'), false);
    assertNoLogsLeft(fixture);
  } finally {
    cleanup(fixture);
  }
});

test('import-only plan accepts quoted and identifier for_each keys and redacts others', () => {
  const fixture = setup({
    planObject: plan([
      resourceChange('cloudflare_queue.jobs["allowed_key"]', ['no-op'], {
        before: { name: CANARY },
        after: { name: CANARY },
        fields: { importing: { id: CANARY } },
      }),
      resourceChange('cloudflare_queue.jobs["allowed-key"]', ['no-op'], {
        before: { name: CANARY },
        after: { name: CANARY },
        fields: { importing: { id: CANARY } },
      }),
      resourceChange(`cloudflare_queue.jobs["confidential-${CANARY}"]`, ['no-op'], {
        before: { name: CANARY },
        after: { name: CANARY },
        fields: { importing: { id: CANARY } },
      }),
    ]),
    env: { FAKE_PLAN_EXIT: '2' },
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /^state: drift$/m);
    assert.match(
      result.stdout,
      /^counts: import=3 create=0 update=0 delete=0 replace=0 forget=0 move=0$/m
    );
    assert.match(result.stdout, /^cloudflare_queue\.jobs\["allowed_key"\]: import$/m);
    assert.match(result.stdout, /^cloudflare_queue\.jobs\["allowed-key"\]: import$/m);
    assert.match(result.stdout, /^cloudflare_queue\.jobs\["<redacted>"\]: import$/m);
    assert.equal(result.stdout.includes('confidential-'), false);
    assertNoLogsLeft(fixture);
  } finally {
    cleanup(fixture);
  }
});

test('update plan prints changed attribute names only', () => {
  const fixture = setup({
    planObject: plan([
      resourceChange('cloudflare_r2_bucket.main', ['update'], {
        before: {
          name: `${CANARY}_old`,
          settings: { mode: `${CANARY}_old` },
          untouched: CANARY,
        },
        after: {
          name: `${CANARY}_new`,
          settings: { mode: `${CANARY}_new` },
          untouched: CANARY,
        },
      }),
    ]),
    env: { FAKE_PLAN_EXIT: '2' },
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /^state: drift$/m);
    assert.match(
      result.stdout,
      /^counts: import=0 create=0 update=1 delete=0 replace=0 forget=0 move=0$/m
    );
    assert.match(result.stdout, /^cloudflare_r2_bucket\.main: update \[name, settings\]$/m);
    assert.equal(result.stdout.includes('untouched'), false);
    assert.equal(result.stdout.includes(CANARY), false);
  } finally {
    cleanup(fixture);
  }
});

test('drift not in the plan is listed without changing state, counts, or exit code', () => {
  const fixture = setup({
    planObject: plan(
      [
        resourceChange('cloudflare_queue.jobs', ['no-op']),
        resourceChange('cloudflare_queue.declared', ['update'], {
          before: { name: `${CANARY}_old` },
          after: { name: `${CANARY}_new` },
        }),
      ],
      {
        resource_drift: [
          {
            address: 'cloudflare_queue.jobs',
            mode: 'managed',
            type: 'cloudflare_queue',
            name: 'jobs',
            change: {
              actions: ['update'],
              before: {
                etag: `${CANARY}_old`,
                password_protection: CANARY,
                untouched: CANARY,
              },
              after: {
                etag: `${CANARY}_new`,
                password_protection: `${CANARY}_new`,
                untouched: CANARY,
              },
              before_unknown: {},
              after_unknown: {},
            },
          },
          {
            address: 'vercel_project.private',
            mode: 'managed',
            type: 'vercel_project',
            name: 'private',
            change: {
              actions: ['update'],
              before: { password_protection: `${CANARY}_old` },
              after: { password_protection: `${CANARY}_new` },
              before_unknown: {},
              after_unknown: {},
            },
          },
          {
            address: 'terraform_data.gone',
            mode: 'managed',
            type: 'terraform_data',
            name: 'gone',
            change: {
              actions: ['delete'],
              before: { input: CANARY },
              after: null,
              before_unknown: {},
              after_unknown: {},
            },
          },
          {
            address: 'terraform_data.created',
            mode: 'managed',
            type: 'terraform_data',
            name: 'created',
            change: {
              actions: ['create'],
              before: null,
              after: { input: CANARY },
              before_unknown: {},
              after_unknown: {},
            },
          },
          {
            address: 'cloudflare_queue.declared',
            mode: 'managed',
            type: 'cloudflare_queue',
            name: 'declared',
            change: {
              actions: ['update'],
              before: { etag: `${CANARY}_old`, name: `${CANARY}_new` },
              after: { etag: `${CANARY}_new`, name: `${CANARY}_old` },
              before_unknown: {},
              after_unknown: {},
            },
          },
        ],
      }
    ),
    env: { FAKE_PLAN_EXIT: '2' },
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /^state: drift$/m);
    assert.match(
      result.stdout,
      /^counts: import=0 create=0 update=1 delete=0 replace=0 forget=0 move=0$/m
    );
    assert.match(result.stdout, /^cloudflare_queue\.declared: update \[name\]$/m);
    assert.match(result.stdout, /^not in plan: 3$/m);
    assert.match(result.stdout, /^cloudflare_queue\.declared: update \[etag\]$/m);
    assert.match(result.stdout, /^cloudflare_queue\.jobs: update \[etag\]$/m);
    assert.match(result.stdout, /^terraform_data\.gone: delete \[input\]$/m);
    assert.equal(result.stdout.includes('password_protection'), false);
    assert.equal(result.stdout.includes(CANARY), false);
    assertNoLogsLeft(fixture);
  } finally {
    cleanup(fixture);
  }
});

test('every Vercel ignore_changes attribute is excluded from drift not in the plan', () => {
  const dir = join(REPO_ROOT, 'infra/vercel');
  const found = [];
  for (const file of readdirSync(dir).filter(name => name.endsWith('.tf'))) {
    const text = readFileSync(join(dir, file), 'utf8').replace(/#.*$/gm, '');
    for (const match of text.matchAll(/ignore_changes\s*=\s*\[([^\]]*)\]/g)) {
      for (const name of match[1].split(/[,\s]+/).filter(Boolean)) found.push(name);
    }
  }
  assert.ok(found.length > 0);
  for (const name of found) {
    assert.ok(UNREPORTED_ATTRIBUTES.has(name), `${name} missing from UNREPORTED_ATTRIBUTES`);
  }
});

test('moves and imports preserve live changes not in the plan', () => {
  const moved = resourceChange('terraform_data.moved', ['no-op'], {
    resourceFields: { previous_address: 'terraform_data.old' },
  });
  const imported = resourceChange('terraform_data.imported', ['no-op'], {
    fields: { importing: { id: CANARY } },
  });
  const fixture = setup({
    planObject: plan([moved, imported], {
      resource_drift: [moved, imported].map(({ address }) =>
        resourceChange(address, ['update'], { before: { input: 'old' } })
      ),
    }),
    env: { FAKE_PLAN_EXIT: '2' },
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stdout, /^not in plan: 2$/m);
    assert.match(result.stdout, /^terraform_data\.moved: update \[input\]$/m);
    assert.match(result.stdout, /^terraform_data\.imported: update \[input\]$/m);
  } finally {
    cleanup(fixture);
  }
});

test('delete, replace, forget, and move plans report each category', () => {
  const cases = [
    {
      name: 'delete',
      change: resourceChange('terraform_data.gone', ['delete'], {
        before: { input: CANARY },
        after: null,
      }),
      action: 'delete',
      expected: 'counts: import=0 create=0 update=0 delete=1 replace=0 forget=0 move=0',
    },
    {
      name: 'replace',
      change: resourceChange('terraform_data.replaced', ['delete', 'create'], {
        before: { input: `${CANARY}_old` },
        after: { input: `${CANARY}_new` },
      }),
      action: 'replace',
      expected: 'counts: import=0 create=0 update=0 delete=0 replace=1 forget=0 move=0',
    },
    {
      name: 'forget',
      change: resourceChange('terraform_data.forgotten', ['forget'], {
        before: { id: CANARY, input: CANARY },
        after: null,
      }),
      action: 'forget',
      expected: 'counts: import=0 create=0 update=0 delete=0 replace=0 forget=1 move=0',
    },
    {
      name: 'move',
      change: resourceChange('terraform_data.moved', ['no-op'], {
        before: { input: CANARY },
        after: { input: CANARY },
        resourceFields: { previous_address: `terraform_data.old["confidential-${CANARY}"]` },
      }),
      action: 'move',
      expected: 'counts: import=0 create=0 update=0 delete=0 replace=0 forget=0 move=1',
      address: 'terraform_data.moved',
    },
  ];
  for (const item of cases) {
    const fixture = setup({ planObject: plan([item.change]), env: { FAKE_PLAN_EXIT: '2' } });
    try {
      const result = run(fixture, ['plan', '--root', fixture.root]);
      assert.equal(result.status, 2, `${item.name}: ${result.stderr}`);
      assert.match(result.stdout, /^state: drift$/m);
      assert.ok(result.stdout.includes(item.expected), `${item.name}: ${result.stdout}`);
      const address = item.address ?? item.change.address;
      assert.match(
        result.stdout,
        new RegExp(`^${address.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: ${item.action}$`, 'm')
      );
      assert.equal(result.stdout.includes('confidential-'), false);
      assertNoLogsLeft(fixture);
    } finally {
      cleanup(fixture);
    }
  }
});

test('malformed plans are unchecked even when the plan exit code says drift', () => {
  for (const planText of [
    '{"resource_changes":"bad"}',
    '{not json',
    '{"resource_changes":[{"address":"x","change":{}}]}',
    '{"resource_changes":[{"address":"x","change":{"actions":[]}}]}',
    '{"resource_drift":"bad"}',
    '{"resource_drift":[null]}',
    '{"resource_drift":[{"address":1,"change":{"actions":["update"]}}]}',
    '{"resource_drift":[{"address":"x","change":{}}]}',
    '{"resource_drift":[{"address":"x","change":{"actions":["update","bad"]}}]}',
    '{"output_changes":{"x":{"actions":[]}}}',
  ]) {
    const fixture = setup({ planText, env: { FAKE_PLAN_EXIT: '2' } });
    try {
      const result = run(fixture, ['plan', '--root', fixture.root]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /^state: unchecked$/m);
      assert.match(result.stdout, /^stage: parse$/m);
      assert.match(result.stdout, /^error: malformed_plan$/m);
      assert.equal(result.stdout.includes('counts:'), false);
      assertNoLogsLeft(fixture);
    } finally {
      cleanup(fixture);
    }
  }
});

test('403 failure prints strict HTTP status, permission, and masked address only', () => {
  const fixture = setup({
    hcl: DEFAULT_HCL,
    planObject: plan(),
    env: {
      FAKE_PLAN_EXIT: '1',
      FAKE_PLAN_STDERR: [
        `Error 403 ${CANARY}`,
        `  with cloudflare_queue.jobs["confidential-${CANARY}"],`,
        '  on cloudflare_queues.tf line 12, in resource "cloudflare_queue" "jobs":',
        "Permission 'storage.buckets.get' denied",
      ].join('\n'),
    },
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^state: unchecked$/m);
    assert.match(result.stdout, /^stage: plan$/m);
    assert.match(result.stdout, /^resource: cloudflare_queue\.jobs\["<redacted>"\]$/m);
    assert.match(result.stdout, /^error: http_403 permission=storage\.buckets\.get$/m);
    assert.equal(result.stdout.includes('failed to read queue'), false);
    assert.equal(result.stdout.includes('cloudflare_queues.tf'), false);
    assert.equal(result.stderr, '');
    assertNoLogsLeft(fixture);
  } finally {
    cleanup(fixture);
  }
});

const titleHash = title => createHash('sha256').update(title).digest('hex').slice(0, 12);

test('sign-in failure prints plan_failed, keeps the real exit code, and hides provider text', () => {
  const fixture = setup({
    planObject: plan(),
    env: {
      FAKE_PLAN_EXIT: '7',
      FAKE_PLAN_STDERR: `Error: failed to sign in to Cloudflare: invalid credentials ${CANARY}`,
    },
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root]);
    assert.equal(result.status, 7);
    assert.match(result.stdout, /^state: unchecked$/m);
    assert.match(result.stdout, /^stage: plan$/m);
    assert.match(result.stdout, /^error: plan_failed title=[0-9a-f]{12}$/m);
    assert.equal(result.stdout.includes('invalid credentials'), false);
    assert.equal(result.stdout.includes('failed to sign in'), false);
  } finally {
    cleanup(fixture);
  }
});

test('init failure keeps the real exit code and never prints output', () => {
  const fixture = setup({
    planObject: plan(),
    env: {
      FAKE_INIT_EXIT: '5',
      FAKE_INIT_STDERR: `Error: failed to read state: Error 500 ${CANARY}`,
    },
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root]);
    assert.equal(result.status, 5);
    assert.match(result.stdout, /^state: unchecked$/m);
    assert.match(result.stdout, /^stage: init$/m);
    assert.match(result.stdout, /^error: http_500$/m);
    assert.equal(result.stdout.includes('failed to read state'), false);
  } finally {
    cleanup(fixture);
  }
});

test('failures never use the exit code that means the plan has changes', () => {
  const badUsage = spawnSync(process.execPath, [SCRIPT, 'plan', '--root', '/missing-root'], {
    encoding: 'utf8',
  });
  assert.equal(badUsage.status, 64);

  const fixture = setup();
  try {
    const result = run(fixture, ['plan', '--root', fixture.root], { FAKE_INIT_EXIT: '2' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^state: unchecked$/m);
  } finally {
    cleanup(fixture);
  }
});

test('provider permission errors name the status and permission only', () => {
  const cases = [
    [
      `googleapi: Error 403: ${CANARY} does not have\nstorage.buckets.get access to ${CANARY}`,
      /^error: http_403 permission=storage\.buckets\.get$/m,
    ],
    [`GET "https://example.test/${CANARY}": 403 Forbidden {"${CANARY}"}`, /^error: http_403$/m],
    [
      `Error: ${CANARY}\n\n  on main.tf line 5, in data "external" "lookup":\n   5: value = "${CANARY}"`,
      /^resource: data\.external\.lookup$/m,
    ],
  ];
  for (const [stderr, expected] of cases) {
    const fixture = setup();
    try {
      const result = run(fixture, ['plan', '--root', fixture.root], {
        FAKE_PLAN_EXIT: '1',
        FAKE_PLAN_STDERR: stderr,
      });
      assert.equal(result.status, 1);
      assert.match(result.stdout, expected);
      assert.ok(!`${result.stdout}${result.stderr}`.includes(CANARY));
    } finally {
      cleanup(fixture);
    }
  }
});

test('a failed Vercel request names the cause and the declared resource only', () => {
  const hcl = `provider "vercel" {}
resource "vercel_project" "app" {}
resource "vercel_project_domain" "all" {}
resource "vercel_project_crons" "all" {}
resource "vercel_project_deployment_retention" "all" {}
resource "vercel_project_rolling_release" "all" {}
resource "vercel_project_speed_insights" "app" {}
resource "vercel_project_web_analytics" "app" {}
resource "vercel_blob_store" "all" {}
resource "vercel_team_config" "team" {}
locals {
  id     = "prj_declared"
  store  = "store_declared"
  domain = "docs.example.test"
}
`;
  // The texts keep the provider's own wording and OpenTofu's line wrapping.
  const cases = [
    [
      `Error: Error reading project\n\nCould not get project team_${CANARY}\nprj_declared, unexpected error: unable to get project:\nforbidden - Not authorized ${CANARY}`,
      'resource: vercel_project (prj_declared)\nerror: http_403\n',
    ],
    [
      `Error: Error reading project domain configuration\n\nCould not get DNS configuration for domain docs.example.test and project\nprj_declared, unexpected error: unable to get domain config: forbidden - Not\nauthorized ${CANARY}`,
      'resource: vercel_project_domain (docs.example.test)\nerror: http_403\n',
    ],
    [
      `Error: Error reading project crons\n\nCould not get project crons team_${CANARY} prj_declared, unexpected\nerror: unable to get project: forbidden - ${CANARY}`,
      'resource: vercel_project_crons (prj_declared)\nerror: http_403\n',
    ],
    [
      `Error: Error reading project deployment retention\n\nCould not get project deployment retention team_${CANARY}\nprj_declared, unexpected error: forbidden - ${CANARY}`,
      'resource: vercel_project_deployment_retention (prj_declared)\nerror: http_403\n',
    ],
    [
      `Error: Error reading project rolling release\n\nCould not get project rolling release team_${CANARY}\nprj_declared, unexpected error: error getting rolling-release: forbidden -\n${CANARY}`,
      'resource: vercel_project_rolling_release (prj_declared)\nerror: http_403\n',
    ],
    [
      `Error: Error reading Project Speed Insights\n\nCould not get Project Speed Insights team_${CANARY} prj_declared,\nunexpected error: forbidden - ${CANARY}`,
      'resource: vercel_project_speed_insights (prj_declared)\nerror: http_403\n',
    ],
    [
      `Error: Error importing project Web Analytics\n\nunable to get project: forbidden - ${CANARY}`,
      'resource: vercel_project_web_analytics\nerror: http_403\n',
    ],
    [
      `Error: Error importing Blob store\n\nCould not read Blob store team_${CANARY} store_declared, unexpected\nerror: forbidden - ${CANARY}`,
      'resource: vercel_blob_store (store_declared)\nerror: http_403\n',
    ],
    [
      `Error: Error importing Blob store\n\nCould not read Blob store store_declared, unexpected error: error performing\nAPI request: 403 {"${CANARY}":1}`,
      'resource: vercel_blob_store (store_declared)\nerror: http_403\n',
    ],
    [
      `Error: Error importing Blob store\n\nCould not read Blob store store_declared, unexpected error: error\nunmarshaling response for status code 502: ${CANARY} Error 404 HTTP 500`,
      'resource: vercel_blob_store (store_declared)\nerror: http_502\n',
    ],
    [
      `Error: Error reading team\n\nCould not get team team_${CANARY}, unexpected error: forbidden - ${CANARY}`,
      'resource: vercel_team_config\nerror: http_403\n',
    ],
    [
      `Error: Unexpected error reading Vercel Team\n\n  with provider["registry.opentofu.org/vercel/vercel"],\n  on versions.tf line 21, in provider "vercel":\n  21: provider "vercel" {\n\nCould not read Vercel Team team_${CANARY}, unexpected error:\nforbidden - Not authorized ${CANARY}`,
      'resource: provider.vercel\nerror: http_403\n',
    ],
    [
      `Error: Error reading project\n\nCould not get project prj_${CANARY}, unexpected error: forbidden - docs.example.test`,
      'resource: vercel_project\nerror: http_403\n',
    ],
    [
      `Error: Error reading ${CANARY.replace(/[^A-Z]/g, ' ')}\n\nunexpected error: forbidden - ${CANARY}`,
      'stage: plan\nerror: http_403\n',
    ],
    [
      `Error: Cannot import disabled Web Analytics \n\nWeb Analytics is not enabled for project prj_${CANARY}.`,
      'stage: plan\nresource: vercel_project_web_analytics\nerror: not_enabled\n',
    ],
    [
      `Error: Cannot import disabled Project Speed Insights\n\nSpeed Insights is not enabled for project prj_${CANARY}`,
      'stage: plan\nresource: vercel_project_speed_insights\nerror: not_enabled\n',
    ],
    [
      `Error: Error reading project\n\nforbidden - ${CANARY}`,
      `stage: plan\nerror: plan_failed title=${titleHash('Error reading project')}\n`,
    ],
    [
      `Error: Unknown ${CANARY}\n\n${CANARY}`,
      `stage: plan\nerror: plan_failed title=${titleHash(`Unknown ${CANARY}`)}\n`,
    ],
  ];
  for (const [stderr, expected] of cases) {
    const fixture = setup({ hcl });
    try {
      const result = run(fixture, ['plan', '--root', fixture.root], {
        FAKE_PLAN_EXIT: '1',
        FAKE_PLAN_STDERR: stderr,
      });
      assert.equal(result.status, 1);
      assert.ok(result.stdout.endsWith(expected), result.stdout);
    } finally {
      cleanup(fixture);
    }
  }
});

const PROVIDER_OLD = `${CANARY}_provider_old`;
const PROVIDER_NEW = `${CANARY}_provider_new`;
const PROVIDER_SERVER = `
const http = require('node:http');
let object = { id: '1', name: 'x', etag: ${JSON.stringify(PROVIDER_OLD)} };
http
  .createServer((req, res) => {
    let body = '';
    req.on('data', chunk => (body += chunk));
    req.on('end', () => {
      if (req.url === '/mutate') {
        object = { ...object, etag: ${JSON.stringify(PROVIDER_NEW)} };
        res.end('ok');
        return;
      }
      if (req.method === 'POST' || req.method === 'PUT') {
        object = { ...JSON.parse(body || '{}'), id: '1', etag: ${JSON.stringify(PROVIDER_OLD)} };
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(object));
    });
  })
  .listen(0, '127.0.0.1', function () {
    process.stdout.write('PORT=' + this.address().port + '\\n');
  });
`;

test(
  'real provider reports drift not in the plan with exit 0 and prints names only',
  { skip: REAL_TOFU ? false : 'tofu not installed', timeout: PROVIDER_TIMEOUT },
  async () => {
    const deadline = Date.now() + PROVIDER_TIMEOUT;
    const server = spawn(process.execPath, ['-e', PROVIDER_SERVER], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const port = await new Promise((resolve, reject) => {
      let output = '';
      server.stdout.on('data', chunk => {
        output += chunk;
        const match = /^PORT=(\d+)$/m.exec(output);
        if (match) resolve(Number(match[1]));
      });
      server.once('exit', code => reject(new Error(`provider server exited with ${code}`)));
    });
    const fixture = setup({
      hcl: `terraform {
  required_providers {
    restapi = { source = "Mastercard/restapi", version = "2.0.1" }
  }
}
provider "restapi" {
  uri                  = "http://127.0.0.1:${port}"
  write_returns_object = true
}
resource "restapi_object" "f" {
  path                      = "/objects"
  data                      = jsonencode({ name = "x" })
  ignore_all_server_changes = true
}
`,
    });
    try {
      const init = spawnSync(REAL_TOFU, ['init', '-input=false', '-no-color'], {
        ...processLimit(deadline),
        cwd: fixture.root,
        encoding: 'utf8',
      });
      assert.equal(init.status, 0, init.stderr);
      const apply = spawnSync(REAL_TOFU, ['apply', '-auto-approve', '-input=false', '-no-color'], {
        ...processLimit(deadline),
        cwd: fixture.root,
        encoding: 'utf8',
      });
      assert.equal(apply.status, 0, apply.stderr);
      const mutate = spawnSync(
        process.execPath,
        [
          '-e',
          `fetch('http://127.0.0.1:${port}/mutate').then(() => process.exit(0), () => process.exit(1))`,
        ],
        { ...processLimit(deadline), encoding: 'utf8' }
      );
      assert.equal(mutate.status, 0);
      const env = { TOFU_BIN: REAL_TOFU };
      const result = run(fixture, ['plan', '--root', fixture.root], env, deadline);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /^state: clean$/m);
      assert.match(
        result.stdout,
        /^counts: import=0 create=0 update=0 delete=0 replace=0 forget=0 move=0$/m
      );
      assert.match(result.stdout, /^not in plan: 1$/m);
      assert.match(result.stdout, /^restapi_object\.f: update \[api_data, api_response\]$/m);
      assert.equal(result.stdout.includes(CANARY), false);
      assertNoLogsLeft(fixture);
    } finally {
      server.kill();
      if (server.exitCode === null) await new Promise(resolve => server.once('exit', resolve));
      cleanup(fixture);
    }
  }
);

test('known nested values in after_unknown are not reported as changed', () => {
  const value = { name: 'x', labels: { a: 'b' }, rules: [{ id: 1 }], etag: 'old' };
  const fixture = setup({
    planObject: plan([
      resourceChange('cloudflare_queue.jobs', ['update'], {
        before: value,
        after: { ...value, etag: null },
        afterUnknown: { labels: {}, rules: [{ id: false }], etag: true },
      }),
    ]),
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root], { FAKE_PLAN_EXIT: '2' });
    assert.match(result.stdout, /^cloudflare_queue\.jobs: update \[etag\]$/m);
  } finally {
    cleanup(fixture);
  }
});

test('a plan with unknown actions or output names is refused without printing them', () => {
  const cases = [
    plan([resourceChange('cloudflare_queue.jobs', ['update', CANARY])]),
    plan([], { output_changes: { url: { actions: ['create', CANARY] } } }),
    plan([], { output_changes: { [`${CANARY} x`]: { actions: ['create'] } } }),
  ];
  for (const planObject of cases) {
    const fixture = setup({ planObject });
    try {
      const result = run(fixture, ['plan', '--root', fixture.root], { FAKE_PLAN_EXIT: '2' });
      assert.equal(result.status, 1);
      assert.match(result.stdout, /^error: malformed_plan$/m);
    } finally {
      cleanup(fixture);
    }
  }
});

test('every TF_LOG variable is refused', () => {
  for (const name of ['TF_LOG_PROVIDER', 'TF_LOG_PROVIDER_CLOUDFLARE', 'TF_LOG_SDK']) {
    const fixture = setup();
    try {
      const result = run(fixture, ['plan', '--root', fixture.root], { [name]: 'TRACE' });
      assert.equal(result.status, 1);
      assert.match(result.stdout, /^error: config_failed$/m);
    } finally {
      cleanup(fixture);
    }
  }
});

test('a warning on stdout never replaces the failing resource', () => {
  const fixture = setup();
  try {
    const result = run(fixture, ['plan', '--root', fixture.root], {
      FAKE_PLAN_EXIT: '1',
      FAKE_PLAN_STDOUT: 'Warning: deprecated\n\n  with cloudflare_zone.healthy,\n',
      FAKE_PLAN_STDERR: 'Error: HTTP 403\n\n  with cloudflare_queue.broken,\n',
    });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^resource: cloudflare_queue\.broken$/m);
    assert.equal(result.stdout.includes('healthy'), false);
  } finally {
    cleanup(fixture);
  }
});

test('provider text that imitates OpenTofu output is never printed', () => {
  const real = '\nError: request failed\n\n  with cloudflare_queue.jobs,\n\nupstream said:\n';
  const forged = [
    `Error: x\n  with x.${CANARY},`,
    `Error: x\n  with cloudflare_queue.${CANARY},`,
    `Error: x\n  with module.${CANARY}.cloudflare_queue.jobs,`,
    `Error: x\n  with cloudflare_queue.jobs["${CANARY}"],`,
    `Error: x\n  on a line 1, in resource "x" "${CANARY}":`,
    `Error: x\n  on a line 1, in data "${CANARY}" "lookup":`,
    "Error: x\nPermission 'secretdb.internal.example' denied",
    'Error: x\nPermission storage.internal.example.secretdb',
  ];
  for (const text of forged) {
    const fixture = setup();
    try {
      // run() fails the test when the canary reaches stdout or stderr.
      const result = run(fixture, ['plan', '--root', fixture.root], {
        FAKE_PLAN_EXIT: '1',
        FAKE_PLAN_STDERR: `${real}${text}`,
      });
      assert.match(result.stdout, /^resource: cloudflare_queue\.jobs$/m);
      assert.equal(result.stdout.includes('secretdb'), false, result.stdout);
      assert.equal(result.stdout.includes('storage.internal'), false, result.stdout);
    } finally {
      cleanup(fixture);
    }
  }
});

test('each error is reported with its own resource', () => {
  const fixture = setup();
  try {
    const result = run(fixture, ['plan', '--root', fixture.root], {
      FAKE_PLAN_EXIT: '1',
      FAKE_PLAN_STDERR: [
        `\nError: timeout ${CANARY}\n\n  with cloudflare_d1_database.first,\n`,
        `\nError: HTTP 403 ${CANARY}\n\n  with cloudflare_queue.second,\n`,
        `\nError: HTTP 403 ${CANARY}\n\n  with cloudflare_queue.second,\n`,
      ].join(''),
    });
    assert.equal(result.status, 1);
    assert.ok(
      result.stdout.endsWith(
        `stage: plan\nresource: cloudflare_d1_database.first\nerror: plan_failed title=${titleHash(`timeout ${CANARY}`)}\nresource: cloudflare_queue.second\nerror: http_403\n`
      ),
      result.stdout
    );
  } finally {
    cleanup(fixture);
  }
});

test('TF_LOG set fails the script before running tofu', () => {
  const fixture = setup({ planObject: plan() });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root], { TF_LOG: 'TRACE' });
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^state: unchecked$/m);
    assert.match(result.stdout, /^stage: config$/m);
    assert.match(result.stdout, /^error: config_failed$/m);
  } finally {
    cleanup(fixture);
  }
});

test('canary near permission, address, credential, and status words never leaks', () => {
  const fixture = setup({
    planObject: plan(),
    env: {
      FAKE_PLAN_EXIT: '1',
      FAKE_PLAN_STDERR: [
        `credential ${CANARY}`,
        `permission ${CANARY}`,
        `address ${CANARY}`,
        `status ${CANARY}`,
        `status code: ${CANARY}`,
        `HTTP ${CANARY}`,
        `Error ${CANARY}`,
        `Permission '${CANARY}' denied`,
        `Permission ${CANARY}`,
        `with ${CANARY},`,
      ].join('\n'),
    },
  });
  try {
    const result = run(fixture, ['plan', '--root', fixture.root]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /^state: unchecked$/m);
    assert.match(result.stdout, /^stage: plan$/m);
    assert.match(result.stdout, /^error: plan_failed$/m);
    assert.equal(result.stdout.includes('resource:'), false);
    assert.equal(result.stdout.includes('permission='), false);
    assert.equal(result.stdout.includes('http_'), false);
  } finally {
    cleanup(fixture);
  }
});

test('only tofu plan and tofu apply receive the provider tokens', () => {
  const fixture = setup();
  const log = join(fixture.base, 'env.log');
  const tokens = {
    AXIOM_API_TOKEN: 'ax-test',
    CLOUDFLARE_API_TOKEN: 'cf-test',
    GITHUB_TOKEN: 'gh-test',
    INFISICAL_TOKEN: 'infisical-test',
    STRIPE_API_KEY: 'st-test',
    SUPABASE_ACCESS_TOKEN: 'sb-test',
    VERCEL_API_TOKEN: 'vc-test',
  };
  const all = Object.entries(tokens)
    .map(([name, value]) => `${name}=${value}`)
    .join(' ');
  const env = { FAKE_ENV_LOG: log, UNRELATED_TOKEN: 'unrelated-test', ...tokens };
  const args = ['--root', fixture.root, '--plan-dir', fixture.planDir];
  try {
    assert.equal(run(fixture, ['plan', ...args], env).status, 0);
    assert.equal(run(fixture, ['apply', ...args], env).status, 0);
    assert.deepEqual(readFileSync(log, 'utf8').trimEnd().split('\n'), [
      'init ',
      `plan ${all}`,
      'show ',
      `apply ${all}`,
    ]);
  } finally {
    cleanup(fixture);
  }
});

test('apply prints summary counts from the saved plan and masks apply failures', () => {
  const fixture = setup({
    planObject: plan([
      resourceChange('cloudflare_queue.jobs["allowed-key"]', ['update'], {
        before: { name: `${CANARY}_old` },
        after: { name: `${CANARY}_new` },
        fields: { importing: { id: CANARY } },
      }),
    ]),
  });
  try {
    const planned = run(fixture, ['plan', '--root', fixture.root, '--plan-dir', fixture.planDir], {
      FAKE_PLAN_EXIT: '2',
    });
    assert.equal(planned.status, 2, planned.stderr);
    assert.equal(statSync(fixture.planDir).mode & 0o077, 0);
    assert.equal(statSync(join(fixture.planDir, 'tfplan')).mode & 0o077, 0);
    assert.equal(statSync(join(fixture.planDir, 'tfplan.json')).mode & 0o077, 0);
    assert.deepEqual(readdirSync(fixture.planDir).sort(), ['tfplan', 'tfplan.json']);
    assertNoLogsLeft(fixture);

    const applied = run(fixture, ['apply', '--root', fixture.root, '--plan-dir', fixture.planDir]);
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /^state: applied$/m);
    assert.match(
      applied.stdout,
      /^counts: import=1 create=0 update=1 delete=0 replace=0 forget=0 move=0$/m
    );
    assert.match(
      applied.stdout,
      /^cloudflare_queue\.jobs\["allowed-key"\]: import,update \[name\]$/m
    );
    assertNoLogsLeft(fixture);

    const failed = run(fixture, ['apply', '--root', fixture.root, '--plan-dir', fixture.planDir], {
      FAKE_APPLY_EXIT: '9',
      FAKE_APPLY_STDERR: [
        `HTTP 403 ${CANARY}`,
        `  with cloudflare_queue.jobs["allowed-key"],`,
        "Permission 'storage.buckets.get' denied",
      ].join('\n'),
    });
    assert.equal(failed.status, 9);
    assert.match(failed.stdout, /^state: unchecked$/m);
    assert.match(failed.stdout, /^stage: apply$/m);
    assert.match(failed.stdout, /^resource: cloudflare_queue\.jobs\["allowed-key"\]$/m);
    assert.match(failed.stdout, /^error: http_403 permission=storage\.buckets\.get$/m);
    assert.equal(failed.stdout.includes('Forbidden'), false);
    assertNoLogsLeft(fixture);
  } finally {
    cleanup(fixture);
  }
});
