import assert from 'node:assert/strict';
import test from 'node:test';
import { checkPlanNoDestroy } from './check-plan-no-destroy.mjs';

test('allows empty and no-op plans', () => {
  assert.deepEqual(checkPlanNoDestroy({}), { ok: true, violations: [], error: null });
  assert.deepEqual(
    checkPlanNoDestroy({
      resource_changes: [
        { address: 'cloudflare_d1_database.pages_auth', change: { actions: ['no-op'] } },
      ],
    }),
    { ok: true, violations: [], error: null }
  );
});

test('allows create and update-in-place plans', () => {
  const result = checkPlanNoDestroy({
    resource_changes: [
      { address: 'cloudflare_d1_database.new_db', change: { actions: ['create'] } },
      { address: 'cloudflare_r2_bucket.pages_assets', change: { actions: ['update'] } },
    ],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.violations, []);
});

test('blocks delete actions', () => {
  const result = checkPlanNoDestroy({
    resource_changes: [
      { address: 'cloudflare_d1_database.pages_auth', change: { actions: ['delete'] } },
    ],
  });
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0].address, 'cloudflare_d1_database.pages_auth');
});

test('blocks replace actions (delete+create and create+delete)', () => {
  const result = checkPlanNoDestroy({
    resource_changes: [
      { address: 'cloudflare_d1_database.pages_auth', change: { actions: ['delete', 'create'] } },
      { address: 'cloudflare_r2_bucket.pages_assets', change: { actions: ['create', 'delete'] } },
    ],
  });
  assert.equal(result.ok, false);
  assert.equal(result.violations.length, 2);
});

test('import-only mode allows imports and rejects every resource change', () => {
  const plan = (...actions) => ({
    resource_changes: [{ address: 'cloudflare_queue.all["x"]', change: { actions } }],
  });
  const importOnly = { importOnly: true };
  assert.equal(checkPlanNoDestroy(plan('no-op'), importOnly).ok, true);
  assert.equal(checkPlanNoDestroy(plan('read'), importOnly).ok, true);
  assert.equal(checkPlanNoDestroy(plan('update'), importOnly).ok, false);
  assert.equal(checkPlanNoDestroy(plan('create'), importOnly).ok, false);
  assert.equal(checkPlanNoDestroy(plan('delete'), importOnly).ok, false);
  assert.equal(checkPlanNoDestroy(plan(), importOnly).ok, false);
});

test('fails closed on malformed plan objects', () => {
  assert.equal(checkPlanNoDestroy(null).ok, false);
  assert.equal(checkPlanNoDestroy([]).ok, false);
  assert.equal(checkPlanNoDestroy({ resource_changes: 'bad' }).ok, false);
  assert.equal(checkPlanNoDestroy({ resource_changes: [{ address: 'x', change: {} }] }).ok, false);
});
