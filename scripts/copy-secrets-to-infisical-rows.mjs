// The reviewed row table of the one-shot copiers of CI secrets into Infisical
// (.github/workflows/copy-secrets-to-infisical.yml and copy-ci-secrets-oidc.yml) and the checks
// that hold it to the STS CI policies that read the copied values. Their tests import it. Delete
// this file with the last of those workflows.
//
// The policies arrive with the CI bundle change, so on main the policy files may be absent.
// POLICY_SNAPSHOT is the reviewed copy of their workloads, environments and secret names. The rows
// must equal the snapshot, and every snapshot policy present in the policy directory must equal it,
// so the comparison runs for real wherever the policy files exist, or on demand against any tree:
//
//   git archive <ref> services/sts/policy | tar -x -C /tmp/policy-check
//   COPY_POLICY_DIR=/tmp/policy-check/services/sts/policy node --test <copier test>
//
// With COPY_POLICY_DIR set, every snapshot policy must be present.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { load } from 'js-yaml';

export const POLICY_DIR =
  process.env.COPY_POLICY_DIR || fileURLToPath(new URL('../services/sts/policy/', import.meta.url));
export const REQUIRE_POLICIES = Boolean(process.env.COPY_POLICY_DIR);

// <GitHub secret> <Infisical environment> <Infisical path> <Infisical name>: the reviewed copy list.
export const COPY_LIST = [
  'VERCEL_TOKEN_APP production /ci/ci-vercel-stage-production-app VERCEL_TOKEN_APP',
  'VERCEL_TOKEN_AI_GATEWAY production /ci/ci-vercel-stage-production-ai-gateway VERCEL_TOKEN_AI_GATEWAY',
  'VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY production /ci/ci-vercel-stage-production-ai-gateway-secure-proxy VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY',
  'VERCEL_TOKEN_APP production /ci/ci-vercel-stage-staging-app VERCEL_TOKEN_APP',
  'VERCEL_TOKEN_AI_GATEWAY production /ci/ci-vercel-stage-staging-ai-gateway VERCEL_TOKEN_AI_GATEWAY',
  'VERCEL_TOKEN production /ci/ci-vercel-promote VERCEL_TOKEN',
  'AXIOM_ANNOTATION_TOKEN production /ci/ci-vercel-promote AXIOM_ANNOTATION_TOKEN',
  'SENTRY_AUTH_TOKEN production /ci/ci-cloud-agent-sentry SENTRY_AUTH_TOKEN',
  'SENTRY_AUTH_TOKEN production /ci/ci-cloud-agent-sentry-staging SENTRY_AUTH_TOKEN',
  'EXPO_TOKEN production /ci/ci-kilo-app-release EXPO_TOKEN',
  'DOC_WEBHOOK_URL production /ci/ci-auto-docs DOC_WEBHOOK_URL',
  'DOC_WEBHOOK_SECRET production /ci/ci-auto-docs DOC_WEBHOOK_SECRET',
  'FLY_DEV_API_TOKEN staging /ci/ci-kiloclaw-dev-push FLY_DEV_API_TOKEN',
];

// The cloud CI policies that read these values: workload -> the manager environments it reads and
// its secret names. A policy reads the folder /ci/<workload> in each of its environments.
export const POLICY_SNAPSHOT = {
  'ci-vercel-stage-production-app': { environments: ['production'], secrets: ['VERCEL_TOKEN_APP'] },
  'ci-vercel-stage-production-ai-gateway': {
    environments: ['production'],
    secrets: ['VERCEL_TOKEN_AI_GATEWAY'],
  },
  'ci-vercel-stage-production-ai-gateway-secure-proxy': {
    environments: ['production'],
    secrets: ['VERCEL_TOKEN_AI_GATEWAY_SECURE_PROXY'],
  },
  'ci-vercel-stage-staging-app': { environments: ['production'], secrets: ['VERCEL_TOKEN_APP'] },
  'ci-vercel-stage-staging-ai-gateway': {
    environments: ['production'],
    secrets: ['VERCEL_TOKEN_AI_GATEWAY'],
  },
  'ci-vercel-promote': {
    environments: ['production'],
    secrets: ['VERCEL_TOKEN', 'AXIOM_ANNOTATION_TOKEN'],
  },
  'ci-cloud-agent-sentry': { environments: ['production'], secrets: ['SENTRY_AUTH_TOKEN'] },
  'ci-cloud-agent-sentry-staging': { environments: ['production'], secrets: ['SENTRY_AUTH_TOKEN'] },
  'ci-kilo-app-release': { environments: ['production'], secrets: ['EXPO_TOKEN'] },
  'ci-auto-docs': {
    environments: ['production'],
    secrets: ['DOC_WEBHOOK_URL', 'DOC_WEBHOOK_SECRET'],
  },
  'ci-kiloclaw-dev-push': { environments: ['staging'], secrets: ['FLY_DEV_API_TOKEN'] },
};

// Policies that read the copied names from the manager's `/shared` folder, with no `/ci` row: D115
// forbids recreating a local duplicate. Each entry is pinned exactly like a snapshot entry (its
// manager environments and secret names) and may name only secrets the copy list targets, so a
// rename or a split still fails the check. A later shared-only policy is one more entry here.
export const SHARED_ONLY_POLICIES = {
  'ci-vercel-decision': {
    environments: ['production'],
    secrets: ['VERCEL_TOKEN_APP', 'VERCEL_TOKEN_AI_GATEWAY'],
  },
};

// The rows of ALL_ROWS in a copy step's script, each with the GitHub secret its variable is bound to.
export function workflowRows(step) {
  const table = step.run.match(/readonly ALL_ROWS=\(\n([\s\S]*?)\n\s*\)\n/);
  assert.ok(table, 'the copy step declares ALL_ROWS');
  return table[1]
    .split('\n')
    .map(line => line.trim())
    .map(line => {
      const row = line.match(
        /^"(V_[A-Z0-9_]+) (production|staging) (\/ci\/[a-z0-9-]+) ([A-Z0-9_]+)"$/
      );
      assert.ok(row, `row has the shape "<var> <environment> <path> <name>": ${line}`);
      const [, variable, environment, path, name] = row;
      const binding = step.env[variable];
      assert.ok(binding, `${variable} is bound in the copy step's env`);
      const secret = binding.match(/^\$\{\{ secrets\.([A-Z0-9_]+) \}\}$/);
      assert.ok(secret, `${variable} is bound to exactly one secret`);
      assert.equal(variable, `V_${secret[1]}`, `${variable} is named after its secret`);
      return `${secret[1]} ${environment} ${path} ${name}`;
    });
}

function snapshotRows() {
  return Object.entries(POLICY_SNAPSHOT).flatMap(([workload, { environments, secrets }]) =>
    environments.flatMap(environment => secrets.map(secret => ({ workload, environment, secret })))
  );
}

// Each row is a secret of its policy, in that policy folder and environment, and every policy
// secret has a row.
export function assertRowsMatchSnapshot() {
  const targets = COPY_LIST.map(row => row.split(' ').slice(1).join(' ')).sort();
  const expected = snapshotRows()
    .map(({ workload, environment, secret }) => `${environment} /ci/${workload} ${secret}`)
    .sort();
  assert.deepEqual(targets, expected);
  // The GitHub secret carries the same name as its target.
  for (const row of COPY_LIST) {
    const [secret, , , name] = row.split(' ');
    assert.equal(secret, name, row);
  }
  assert.equal(new Set(targets).size, targets.length, 'no target is listed twice');
}

// The policy files present match the snapshot.
export function assertPoliciesMatchSnapshot() {
  const files = existsSync(POLICY_DIR)
    ? readdirSync(POLICY_DIR).filter(file => file.endsWith('.yaml'))
    : [];
  const policies = Object.fromEntries(
    files.map(file => [
      file.slice(0, -'.yaml'.length),
      load(readFileSync(join(POLICY_DIR, file), 'utf8')),
    ])
  );
  const present = Object.keys(POLICY_SNAPSHOT).filter(workload => policies[workload]);
  const sharedOnly = Object.keys(SHARED_ONLY_POLICIES).filter(workload => policies[workload]);
  if (REQUIRE_POLICIES) {
    assert.deepEqual(present, Object.keys(POLICY_SNAPSHOT), 'every snapshot policy is present');
    assert.deepEqual(
      sharedOnly,
      Object.keys(SHARED_ONLY_POLICIES),
      'every shared-only policy is present'
    );
  }
  for (const workload of Object.keys(SHARED_ONLY_POLICIES)) {
    assert.equal(
      POLICY_SNAPSHOT[workload],
      undefined,
      `${workload} is both a copied row and a shared-only policy`
    );
  }
  const copied = new Set(COPY_LIST.map(row => row.split(' ')[3]));
  // A shared-only policy reads the manager's `/shared` values, so it pins exactly the names the
  // copy list sources and no `/ci` row targets it.
  for (const workload of sharedOnly) {
    const policy = policies[workload];
    assert.equal(policy.workload, workload);
    assert.equal(policy.identity.kind, 'github-oidc', workload);
    assert.equal(policy.identity.repository, 'Kilo-Org/cloud', workload);
    assert.deepEqual(
      { environments: policy.environments, secrets: policy.secrets },
      SHARED_ONLY_POLICIES[workload],
      workload
    );
    for (const secret of policy.secrets ?? []) {
      assert.ok(copied.has(secret), `${workload} reads ${secret}, which this copy does not source`);
    }
  }
  for (const workload of present) {
    const policy = policies[workload];
    assert.equal(policy.workload, workload);
    assert.equal(policy.identity.kind, 'github-oidc', workload);
    assert.equal(policy.identity.repository, 'Kilo-Org/cloud', workload);
    assert.deepEqual(
      { environments: policy.environments, secrets: policy.secrets },
      POLICY_SNAPSHOT[workload],
      workload
    );
  }
  // No other cloud CI policy reads one of the copied names: a renamed or split folder (a stage
  // policy shared by several projects, say) would leave the copy targeting a folder no job reads.
  for (const [workload, policy] of Object.entries(policies)) {
    if (
      POLICY_SNAPSHOT[workload] ||
      SHARED_ONLY_POLICIES[workload] ||
      policy?.identity?.repository !== 'Kilo-Org/cloud'
    )
      continue;
    for (const secret of policy.secrets ?? []) {
      assert.ok(
        !copied.has(secret),
        `${workload} reads ${secret}, which this copy does not target`
      );
    }
  }
}
