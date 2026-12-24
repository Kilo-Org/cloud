import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const WORKFLOW = readFileSync(
  new URL('../../.github/workflows/infra-apply.yml', import.meta.url),
  'utf8'
);
const STEPS = WORKFLOW.split(/^(?= {6}- name: )/m).slice(1);
const EXCHANGE = 'uses: ./.github/actions/vercel-oidc-token';

function stepIndex(name) {
  const index = STEPS.findIndex(step => step.startsWith(`      - name: ${name}\n`));
  assert.notEqual(index, -1, `missing step: ${name}`);
  return index;
}

test('plan and apply each use a Vercel token exchanged directly before them', () => {
  const cases = [
    ['Plan and report', 'vercel_oidc', "if: inputs.root == 'infra/vercel'"],
    [
      'Apply plan',
      'vercel_oidc_apply',
      "if: inputs.mode == 'apply' && inputs.root == 'infra/vercel'",
    ],
  ];
  for (const [name, id, condition] of cases) {
    const index = stepIndex(name);
    const exchange = STEPS[index - 1];
    assert.ok(exchange.includes(EXCHANGE), `${name} needs an exchange directly before it`);
    assert.ok(exchange.includes(`id: ${id}\n`));
    assert.ok(exchange.includes(`${condition}\n`));
    assert.ok(STEPS[index].includes(`VERCEL_API_TOKEN: \${{ steps.${id}.outputs.token }}\n`));
  }
});

test('no other step receives a Vercel token', () => {
  const receivers = STEPS.filter(step => /steps\.vercel_oidc\w*\.outputs/.test(step));
  assert.deepEqual(receivers, [
    STEPS[stepIndex('Plan and report')],
    STEPS[stepIndex('Apply plan')],
  ]);
  assert.equal(STEPS.filter(step => step.includes(EXCHANGE)).length, 2);
});
