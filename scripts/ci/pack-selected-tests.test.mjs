import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { workspaceDirs } from '../affected-workspaces.mjs';
import { WORKSPACE_EXCLUDES } from './full-inventory.mjs';
import {
  MAX_BINS,
  MAX_MEMBERS_PER_BIN,
  PACKED_CONCURRENCY,
  SPECIAL_SUITES,
  TARGET_LANE_SECONDS,
  UNKNOWN_WEIGHT_SECONDS,
  commandFor,
  isHeavyWorkerdSuite,
  isPackable,
  logicalId,
  packMatrix,
  planFromEnv,
  WEIGHTS,
  weightFor,
} from './pack-selected-tests.mjs';

const MED = 'blacksmith-4vcpu-ubuntu-2404';
const DEF = 'blacksmith-2vcpu-ubuntu-2404';
const row = (name, dir, suite, runner = MED, extra = {}) => ({
  name,
  dir,
  ...(suite ? { suite } : {}),
  runner,
  ...extra,
});
function broad() {
  const rows = [];
  const plain = [
    '@kilocode/cloud-agent-profile:packages/cloud-agent-profile',
    'event-service:services/event-service',
    'cloudflare-ai-attribution:services/ai-attribution',
    '@kilocode/worker-utils:packages/worker-utils',
    'cloudflare-audit-relay:services/audit-relay',
    'kilo-code-review-worker:services/code-review-infra',
    'container-usage-meter:services/container-usage-meter',
    'auto-routing:services/auto-routing',
    'cloudflare-gmail-push:services/gmail-push',
    'cloudflare-git-token-service:services/git-token-service',
    'kiloclaw-billing:services/kiloclaw-billing',
    'cloudflare-model-eval-ingest:services/model-eval-ingest',
    'kiloclaw:services/kiloclaw',
    'cloudflare-o11y:services/o11y',
    'github-app-relay:services/github-app-relay',
    '@kilocode/sandbox-egress:packages/sandbox-egress',
    'cloudflare-security-auto-analysis:services/security-auto-analysis',
    'kiloclaw-inbound-email:services/kiloclaw-inbound-email',
    'cloudflare-security-sync:services/security-sync',
    'cloudflare-session-ingest:services/session-ingest',
    'cloudflare-models-health-check:services/models-health-check',
    'cloudflare-scim-sync:services/scim-sync',
    'cloudflare-usage-ingest:services/usage-ingest',
    'user-data-export:services/user-data-export',
    'cloudflare-uts-feed:services/uts-feed',
    'cloudflare-webhook-agent-ingest:services/webhook-agent-ingest',
    'cloudflare-web-health-check:services/web-health-check',
  ];
  plain.forEach((p, i) => {
    const [name, dir] = p.split(':');
    rows.push(row(name, dir, null, i % 2 ? DEF : MED));
  });
  for (const suite of ['mint-core', 'mint-policy', 'mint-ci', 'mint-refusals'])
    rows.push(row('cloudflare-sts', 'services/sts', suite));
  for (let i = 1; i <= 24; i++) rows.push(row('cloudflare-sts', 'services/sts', `rest-${i}`));
  for (let i = 1; i <= 4; i++) rows.push(row('cloudflare-sts', 'services/sts', `node-${i}`));
  for (let i = 1; i <= 2; i++)
    rows.push(row('cloudflare-internal-read-proxy', 'services/internal-read-proxy', `shard-${i}`));
  for (let i = 1; i <= 24; i++) rows.push(row('cloudflare-uts', 'services/uts', `shard-${i}`));
  for (let i = 1; i <= 8; i++) rows.push(row('cloudflare-uts', 'services/uts', `repo-script-${i}`));
  for (let i = 1; i <= 2; i++) rows.push(row('@kilocode/db', 'packages/db', `shard-${i}`, MED));
  for (let i = 1; i <= 8; i++)
    rows.push(row('auto-routing-benchmark', 'services/auto-routing-benchmark', `vitest-${i}`));
  for (const suite of ['deploy-1', 'deploy-2', 'legacy-cancel-1', 'legacy-cancel-2'])
    rows.push(row('auto-routing-benchmark', 'services/auto-routing-benchmark', suite));
  rows.push(row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'python'));
  for (let i = 1; i <= 6; i++) rows.push(row('kilo-chat', 'services/kilo-chat', `shard-${i}`));
  for (let i = 1; i <= 8; i++)
    rows.push(row('cloudflare-session-sync', 'services/session-sync', `shard-${i}`));
  rows.push(row('cloudflare-session-sync', 'services/session-sync', 'scripts'));
  for (let i = 1; i <= 4; i++)
    rows.push(row('notifications', 'services/notifications', `workers-${i}`));
  rows.push(row('notifications', 'services/notifications', 'node'));
  rows.push(row('cloudflare-latency-ingest', 'services/latency-ingest', null, DEF));
  for (let i = 1; i <= 2; i++) rows.push(row('kilo-extension', 'apps/extension', `shard-${i}`));
  return rows;
}
const flat = matrix =>
  matrix.flatMap(r => (r.bin ? r.members.map(({ lane: _lane, ...m }) => m) : [r]));
const ids = list => list.map(logicalId).sort();
const commands = list =>
  list
    .filter(m => {
      try {
        commandFor(m, ['services/session-sync/scripts/a.test.mjs']);
        return true;
      } catch {
        return false;
      }
    })
    .map(m => commandFor(m, ['services/session-sync/scripts/a.test.mjs']).join(' '))
    .sort();

test('broad selection preserves every logical workspace and suite exactly once', () => {
  const rows = broad();
  assert.equal(rows.length, 131);
  const { matrix, expected } = packMatrix(rows, {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
  });
  assert.deepEqual(ids(flat(matrix)), ids(rows));
  assert.deepEqual(
    commands(
      flat(matrix).filter(
        m => !['python'].includes(m.suite) && m.name !== 'kilo-extension' && !m.fast
      )
    ),
    commands(rows.filter(m => m.suite !== 'python' && m.name !== 'kilo-extension' && !m.fast))
  );
  const packed = matrix.filter(r => r.bin);
  assert.ok(packed.length > 48, 'the broad selection exceeds the old 48-bin ceiling');
  assert.ok(packed.length <= MAX_BINS);
  assert.equal(matrix.filter(r => !r.bin).length, 12);
  assert.equal(Object.keys(expected).length, packed.length);
  // Shard denominators are logical identity: /24 must survive.
  assert.ok(commands(flat(matrix)).some(c => c.includes('--shard=24/24')));
  assert.ok(!commands(flat(matrix)).some(c => /--shard=\d+\/(?:11|12)$/.test(c)));
});

test('every packable real workspace row carries an explicit measured weight', () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const ctx = { runnerMedium: MED, runnerDefault: DEF, heartbeatResponsible: false };
  const rows = [];
  for (const dir of workspaceDirs(root)) {
    if (WORKSPACE_EXCLUDES.some(entry => dir === entry || dir.startsWith(`${entry}/`))) continue;
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(`${root}/${dir}/package.json`, 'utf8'));
    } catch {
      continue;
    }
    if (!manifest.name || !manifest.scripts?.test) continue;
    const suites = SPECIAL_SUITES[manifest.name] ?? [undefined];
    for (const suite of suites) {
      const member = { name: manifest.name, dir, ...(suite ? { suite } : {}), runner: MED };
      if (isPackable(member, ctx)) rows.push(member);
    }
  }
  assert.ok(rows.length > broad().length, 'the real workspace inventory exceeds the fixture');
  assert.deepEqual(
    rows.filter(member => weightFor(member) === UNKNOWN_WEIGHT_SECONDS).map(logicalId),
    []
  );
});

test('single workspace and empty selection retain their original semantics', () => {
  assert.deepEqual(packMatrix([], { enabled: true }), { matrix: [], expected: {} });
  const one = [row('@kilocode/db', 'packages/db', null, DEF)];
  const out = packMatrix(one, { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  assert.deepEqual(out.matrix, one);
  assert.deepEqual(out.expected, {});
});

test('push and disabled packing preserve the original expanded matrix', () => {
  const rows = broad();
  for (const env of [
    { CI_PACK_TESTS: 'on', GITHUB_EVENT_NAME: 'push', RUNNER_MEDIUM: MED, RUNNER_DEFAULT: DEF },
    {
      CI_PACK_TESTS: 'off',
      GITHUB_EVENT_NAME: 'pull_request',
      RUNNER_MEDIUM: MED,
      RUNNER_DEFAULT: DEF,
    },
    { GITHUB_EVENT_NAME: 'pull_request', RUNNER_MEDIUM: MED, RUNNER_DEFAULT: DEF },
    {
      CI_PACK_TESTS: 'bogus',
      GITHUB_EVENT_NAME: 'pull_request',
      RUNNER_MEDIUM: MED,
      RUNNER_DEFAULT: DEF,
    },
  ]) {
    const out = planFromEnv(rows, env, () => {});
    assert.equal(JSON.stringify(out.matrix), JSON.stringify(rows));
    assert.deepEqual(out.expected, {});
  }
  const on = planFromEnv(
    rows,
    {
      CI_PACK_TESTS: 'on',
      GITHUB_EVENT_NAME: 'merge_group',
      RUNNER_MEDIUM: MED,
      RUNNER_DEFAULT: DEF,
    },
    () => {}
  );
  assert.ok(
    on.matrix.filter(r => r.bin).length > 0 && on.matrix.filter(r => r.bin).length <= MAX_BINS
  );
});

test('full mode never packs, whatever the event or variable', () => {
  const rows = broad();
  for (const env of [
    {
      CI_PACK_TESTS: 'on',
      GITHUB_EVENT_NAME: 'push',
      FORCE_FULL: 'true',
      RUNNER_MEDIUM: MED,
      RUNNER_DEFAULT: DEF,
    },
    {
      CI_PACK_TESTS: 'on',
      GITHUB_EVENT_NAME: 'pull_request',
      FORCE_FULL: 'true',
      RUNNER_MEDIUM: MED,
      RUNNER_DEFAULT: DEF,
    },
    {
      CI_PACK_TESTS: 'on',
      GITHUB_EVENT_NAME: 'merge_group',
      FORCE_FULL: 'true',
      RUNNER_MEDIUM: MED,
      RUNNER_DEFAULT: DEF,
    },
  ]) {
    const out = planFromEnv(rows, env, () => {});
    assert.equal(JSON.stringify(out.matrix), JSON.stringify(rows));
    assert.deepEqual(out.expected, {});
  }
});

test('repository-only STS and UTS selections never widen', () => {
  const rows = [
    row('cloudflare-sts', 'services/sts', 'node-1'),
    row('cloudflare-sts', 'services/sts', 'node-2'),
    row('cloudflare-sts', 'services/sts', 'node-3'),
    row('cloudflare-sts', 'services/sts', 'node-4'),
    row('cloudflare-uts', 'services/uts', 'repo-script-1'),
    row('cloudflare-uts', 'services/uts', 'repo-script-2'),
    row('cloudflare-uts', 'services/uts', 'repo-script-3'),
    row('cloudflare-uts', 'services/uts', 'repo-script-4'),
    row('cloudflare-uts', 'services/uts', 'repo-script-5'),
    row('cloudflare-uts', 'services/uts', 'repo-script-6'),
    row('cloudflare-uts', 'services/uts', 'repo-script-7'),
    row('cloudflare-uts', 'services/uts', 'repo-script-8'),
    row('@kilocode/db', 'packages/db', 'shard-1', DEF),
    row('@kilocode/db', 'packages/db', 'shard-2', DEF),
  ];
  const { matrix } = packMatrix(rows, { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  assert.deepEqual(ids(flat(matrix)), ids(rows));
});

test('cloudflare-latency-ingest is isolated by name without fast metadata', () => {
  const latency = row('cloudflare-latency-ingest', 'services/latency-ingest', null, DEF);
  assert.equal(isPackable(latency, { runnerMedium: MED, runnerDefault: DEF }), false);
  const packable = [
    'kiloclaw',
    '@kilocode/cloud-agent-profile',
    'event-service',
    'cloudflare-ai-attribution',
    '@kilocode/worker-utils',
    'cloudflare-audit-relay',
    'kilo-code-review-worker',
    'container-usage-meter',
    'auto-routing',
    'cloudflare-gmail-push',
    'cloudflare-git-token-service',
  ];
  const rows = [
    ...packable.map(name => row(name, 'services/' + name.replace(/^@/, ''), null, DEF)),
    latency,
  ];
  const { matrix } = packMatrix(rows, {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
  });
  const packed = matrix.filter(r => r.bin);
  assert.ok(packed.length > 0, 'the eligible rows actually pack into bins');
  assert.ok(
    packed.some(r => r.bin && r.members.length > 0),
    'packed bins have members'
  );
  assert.ok(
    matrix.some(r => !r.bin && r.name === 'cloudflare-latency-ingest'),
    'the latency-ingest row stays a standalone job'
  );
  assert.equal(
    flat(matrix.filter(r => r.bin)).some(m => m.name === 'cloudflare-latency-ingest'),
    false,
    'the latency-ingest row never joins a packed bin'
  );
});

test('isolated profiles retain their original runner and suite', () => {
  const { matrix } = packMatrix(broad(), { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  const iso = matrix.filter(r => !r.bin);
  assert.deepEqual(ids(iso), [
    'auto-routing-benchmark#python',
    'cloudflare-latency-ingest',
    'cloudflare-uts#repo-script-1',
    'cloudflare-uts#repo-script-2',
    'cloudflare-uts#repo-script-3',
    'cloudflare-uts#repo-script-4',
    'cloudflare-uts#repo-script-5',
    'cloudflare-uts#repo-script-6',
    'cloudflare-uts#repo-script-7',
    'cloudflare-uts#repo-script-8',
    'kilo-extension#shard-1',
    'kilo-extension#shard-2',
  ]);
  assert.ok(
    iso.some(r => r.name === 'cloudflare-latency-ingest'),
    'latency-ingest stays isolated without fast metadata'
  );
  // Python must never land in an ordinary bin.
  assert.ok(!flat(matrix.filter(r => r.bin)).some(m => m.suite === 'python'));
  for (const extra of [
    row('@kilocode/harness-sdk', 'packages/harness-sdk', null),
    row('@kilocode/github-egress', 'packages/github-egress', null, DEF),
    row('kilo-mcp', 'services/kilo-mcp', null),
  ]) {
    const out = packMatrix([...broad().slice(0, 5), extra], {
      enabled: true,
      runnerMedium: MED,
      runnerDefault: DEF,
    });
    assert.ok(
      out.matrix.some(r => !r.bin && r.name === extra.name),
      extra.name
    );
  }
});

test('packed bins are nonempty bounded and deterministic', () => {
  const a = packMatrix(broad(), { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  const b = packMatrix(broad(), { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  assert.equal(JSON.stringify(a.matrix), JSON.stringify(b.matrix));
  assert.ok(a.matrix.filter(r => r.bin).length <= MAX_BINS);
  for (const bin of a.matrix.filter(r => r.bin)) {
    assert.ok(bin.members.length >= 1 && bin.members.length <= MAX_MEMBERS_PER_BIN);
    assert.equal(bin.runner, MED);
    // The heaviest packed member weighs 68s and runs alone in its lane,
    // so no predicted bin wall exceeds it; light lanes balance near the
    // 22s target instead of the old 70s lane budget.
    assert.ok(bin.predictedSeconds <= 68, `bin ${bin.bin} predicted ${bin.predictedSeconds}`);
  }
});

test('lane budget is 22s with two concurrent lanes per warm bin', () => {
  assert.equal(TARGET_LANE_SECONDS, 22);
  assert.equal(MAX_BINS, 96);
  assert.equal(PACKED_CONCURRENCY, 2);
});

test('light lanes stay within the 22s lane target on broad selection', () => {
  const { matrix } = packMatrix(broad(), { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  let lightLanes = 0;
  for (const bin of matrix.filter(r => r.bin)) {
    for (const lane of [0, 1]) {
      const members = bin.members.filter(m => m.lane === lane);
      if (members.length === 0) continue;
      if (members.some(m => weightFor(m) > TARGET_LANE_SECONDS)) continue;
      lightLanes += 1;
      const laneLoad = members.reduce((sum, m) => sum + weightFor(m), 0);
      assert.ok(
        laneLoad <= TARGET_LANE_SECONDS,
        `bin ${bin.bin} lane ${lane} stacks ${members.map(logicalId).join(',')} to ${laneLoad}s > ${TARGET_LANE_SECONDS}s`
      );
    }
  }
  assert.ok(lightLanes > 0, 'broad selection has light lanes');
});

test('a member heavier than the lane target occupies its lane alone', () => {
  const { matrix } = packMatrix(broad(), { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  let heavyLanes = 0;
  for (const bin of matrix.filter(r => r.bin)) {
    for (const lane of [0, 1]) {
      const members = bin.members.filter(m => m.lane === lane);
      const heavy = members.filter(m => weightFor(m) > TARGET_LANE_SECONDS);
      if (heavy.length === 0) continue;
      heavyLanes += 1;
      assert.equal(
        members.length,
        1,
        `bin ${bin.bin} lane ${lane} stacks ${members.map(logicalId).join(',')} behind a heavy row`
      );
    }
  }
  assert.ok(heavyLanes > 0, 'broad selection has heavy rows');
});

test('every heavy row lands in its own empty solo bin on broad selection', () => {
  const { matrix } = packMatrix(broad(), {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
  });
  const packed = matrix.filter(r => r.bin);
  const heavy = packed.flatMap(bin => bin.members).filter(m => weightFor(m) > TARGET_LANE_SECONDS);
  assert.ok(heavy.length > 0, 'broad selection has heavy rows');
  for (const member of heavy) {
    const bin = packed.find(r => r.members.some(m => logicalId(m) === logicalId(member)));
    assert.ok(bin, `heavy ${logicalId(member)} is packed`);
    assert.equal(
      bin.members.length,
      1,
      `bin ${bin.bin} shares with heavy solo row ${logicalId(member)}`
    );
    assert.equal(bin.members[0].lane, 0);
  }
});

test('heavy rows pair up when solo bins would exceed the 96-bin ceiling', () => {
  const heavyRows = Array.from({ length: MAX_BINS + 1 }, (_, index) =>
    row(
      `solo-heavy-${String(index + 1).padStart(3, '0')}`,
      `services/solo-heavy-${index + 1}`,
      null,
      DEF
    )
  );
  const lightRows = [
    'cloudflare-ai-attribution',
    '@kilocode/worker-utils',
    'container-usage-meter',
    'kiloclaw-inbound-email',
  ].map(name => row(name, `services/${name.replace(/^@[^/]+\//, '')}`, null, MED));
  for (const member of heavyRows)
    assert.ok(weightFor(member) > TARGET_LANE_SECONDS, `${member.name} is heavy`);
  for (const member of lightRows)
    assert.ok(weightFor(member) <= TARGET_LANE_SECONDS, `${member.name} is light`);
  const rows = [...heavyRows, ...lightRows];
  const { matrix } = packMatrix(rows, { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  assert.deepEqual(ids(flat(matrix)), ids(rows));
  const packed = matrix.filter(r => r.bin);
  assert.ok(packed.length <= MAX_BINS, `packed into ${packed.length} bins`);
  let pairedHeavyBins = 0;
  for (const bin of packed) {
    const heavyMembers = bin.members.filter(m => weightFor(m) > TARGET_LANE_SECONDS);
    if (heavyMembers.length === 0) continue;
    assert.equal(
      bin.members.length,
      heavyMembers.length,
      `bin ${bin.bin} shares a light row with a heavy row`
    );
    assert.equal(new Set(heavyMembers.map(m => m.lane)).size, heavyMembers.length);
    if (heavyMembers.length === 2) pairedHeavyBins += 1;
  }
  assert.ok(pairedHeavyBins > 0, 'heavy rows pair two per bin under the ceiling');
});

test('heavy workerd suites never share a packed bin', () => {
  const { matrix } = packMatrix(broad(), { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  let workerd = 0;
  for (const bin of matrix.filter(r => r.bin)) {
    const members = bin.members.filter(isHeavyWorkerdSuite);
    if (members.length === 0) continue;
    workerd += members.length;
    assert.equal(
      members.length,
      1,
      `bin ${bin.bin} co-locates ${members.map(logicalId).join(',')}`
    );
    assert.equal(
      bin.members.length,
      1,
      `bin ${bin.bin} shares a container with ${members.map(logicalId).join(',')}`
    );
  }
  assert.equal(workerd, 56);
});

test('mixed heavy and light selection packs without counting heavy solo-lane seconds', () => {
  // Heavy rows (63s + 59s + 30s, same workspace) plus seven light rows (45s).
  // Heavy rows each get a closed solo bin; the light rows pack into two more
  // bins, so the selection uses 5 bins without stacking a heavy lane.
  const rows = [
    row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-3'),
    row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'deploy-1'),
    row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-4'),
    row('@kilocode/cloud-agent-profile', 'packages/cloud-agent-profile', null, DEF),
    row('@kilocode/worker-utils', 'packages/worker-utils', null, DEF),
    row('cloudflare-ai-attribution', 'services/ai-attribution', null, DEF),
    row('container-usage-meter', 'services/container-usage-meter', null, DEF),
    row('cloudflare-gmail-push', 'services/gmail-push', null, DEF),
    row('cloudflare-models-health-check', 'services/models-health-check', null, DEF),
    row('cloudflare-web-health-check', 'services/web-health-check', null, DEF),
  ];
  const weights = {
    ...WEIGHTS,
    'auto-routing-benchmark#vitest-3': 63,
    'auto-routing-benchmark#deploy-1': 59,
    'auto-routing-benchmark#vitest-4': 30,
  };
  const { matrix } = packMatrix(rows, {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
    weights,
  });
  const packed = matrix.filter(r => r.bin);
  assert.equal(packed.length, 5, `packed into ${packed.length} bins`);
  assert.deepEqual(ids(flat(matrix)), ids(rows));
  for (const bin of packed) {
    assert.ok(bin.members.length >= 1 && bin.members.length <= MAX_MEMBERS_PER_BIN);
    assert.ok(bin.predictedSeconds <= 68, `bin ${bin.bin} predicted ${bin.predictedSeconds}`);
    const laneByName = new Map();
    for (const m of bin.members) {
      if (laneByName.has(m.name))
        assert.equal(laneByName.get(m.name), m.lane, `${m.name} in bin ${bin.bin}`);
      laneByName.set(m.name, m.lane);
    }
    if (bin.members.some(m => weights[logicalId(m)] > TARGET_LANE_SECONDS)) {
      assert.equal(bin.members.length, 1, `bin ${bin.bin} shares a heavy solo bin`);
      assert.equal(bin.members[0].lane, 0);
    }
  }
});

test('selection filling the 96-bin ceiling packs without stacking heavy lanes', () => {
  const lightNames = [
    'cloudflare-ai-attribution',
    '@kilocode/worker-utils',
    'container-usage-meter',
    'kiloclaw-inbound-email',
    'cloudflare-gmail-push',
    'kiloclaw-billing',
    'cloudflare-model-eval-ingest',
    'cloudflare-security-sync',
    '@kilocode/sandbox-egress',
    'cloudflare-security-auto-analysis',
  ];
  const heavyRows = Array.from({ length: 2 * MAX_BINS - 4 }, (_, index) =>
    row(`heavy-ws-${String(index + 1).padStart(3, '0')}`, `services/heavy-${index + 1}`, null, DEF)
  );
  const lightRows = lightNames.map(name =>
    row(name, `services/${name.replace(/^@[^/]+\//, '')}`, null, MED)
  );
  for (const heavy of heavyRows)
    assert.ok(weightFor(heavy) > TARGET_LANE_SECONDS, `${heavy.name} is heavy`);
  for (const light of lightRows)
    assert.ok(weightFor(light) <= TARGET_LANE_SECONDS, `${light.name} is light`);
  const rows = [...heavyRows, ...lightRows];
  const { matrix } = packMatrix(rows, { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  assert.deepEqual(ids(flat(matrix)), ids(rows));
  const packed = matrix.filter(r => r.bin);
  assert.ok(packed.length >= 1 && packed.length <= MAX_BINS);
  for (const bin of packed) {
    assert.ok(bin.members.length >= 1 && bin.members.length <= MAX_MEMBERS_PER_BIN);
    const laneByName = new Map();
    for (const member of bin.members) {
      if (laneByName.has(member.name))
        assert.equal(laneByName.get(member.name), member.lane, `${member.name} in bin ${bin.bin}`);
      laneByName.set(member.name, member.lane);
    }
    for (const lane of [0, 1]) {
      const members = bin.members.filter(m => m.lane === lane);
      if (members.some(m => weightFor(m) > TARGET_LANE_SECONDS))
        assert.equal(members.length, 1, `bin ${bin.bin} lane ${lane} stacks a heavy row`);
    }
  }
});

test('same-workspace heavy rows each get their own empty solo bin', () => {
  const rows = [
    row('notifications', 'services/notifications', 'workers-1'),
    row('notifications', 'services/notifications', 'workers-2'),
    row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'deploy-1'),
    row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'deploy-2'),
    row('cloudflare-internal-read-proxy', 'services/internal-read-proxy', 'shard-1'),
    row('cloudflare-internal-read-proxy', 'services/internal-read-proxy', 'shard-2'),
  ];
  const weights = Object.fromEntries(rows.map(member => [logicalId(member), 40]));
  const { matrix, bins } = packMatrix(rows, {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
    weights,
    minPackedRows: 1,
  });
  // Each heavy row gets a closed solo bin even when same-workspace pairs
  // previously forced an extra shared bin.
  assert.equal(bins.length, 6);
  assert.equal(matrix.filter(r => r.bin).length, 6);
  assert.deepEqual(ids(flat(matrix)), ids(rows));
  for (const bin of bins) {
    assert.equal(bin.members.length, 1, `bin ${bin.bin} shares with another member`);
    assert.equal(bin.members[0].lane, 0);
    assert.ok(weights[logicalId(bin.members[0])] > TARGET_LANE_SECONDS);
  }
});

test('a selection beyond the 96-bin ceiling fails closed instead of stacking heavy lanes', () => {
  const rows = Array.from({ length: 2 * MAX_BINS + 2 }, (_, index) =>
    row(
      `overflow-ws-${String(index + 1).padStart(3, '0')}`,
      `services/overflow-${index + 1}`,
      null,
      DEF
    )
  );
  assert.throws(
    () => packMatrix(rows, { enabled: true, runnerMedium: MED, runnerDefault: DEF }),
    /packed bin capacity of 96 cannot place/
  );
});

test('same workspace never executes in parallel within a bin', () => {
  const { matrix } = packMatrix(broad(), { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  for (const bin of matrix.filter(r => r.bin)) {
    const laneByName = new Map();
    for (const m of bin.members) {
      if (laneByName.has(m.name))
        assert.equal(laneByName.get(m.name), m.lane, `${m.name} in bin ${bin.bin}`);
      laneByName.set(m.name, m.lane);
    }
  }
});

test('unknown workspace weights do not remove obligations', () => {
  const rows = [
    row('totally-new-ws', 'services/new', null, DEF),
    row('another-new', 'services/new2', null, MED),
    row('@kilocode/db', 'packages/db', null, DEF),
  ];
  assert.equal(weightFor(rows[0]), 45);
  const { matrix } = packMatrix(rows, { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  assert.deepEqual(ids(flat(matrix)), ids(rows));
});

test('every pair and triple of weighted workspaces plans without throwing', () => {
  // Plain (unsuited) weighted workspaces; packing forced below the small-
  // selection threshold so the placement path itself is exercised.
  const plain = Object.keys(WEIGHTS)
    .filter(id => !id.includes('#'))
    .map(name => row(name, `x/${name}`, null, DEF));
  const combos = [];
  for (let i = 0; i < plain.length; i++)
    for (let j = i + 1; j < plain.length; j++) {
      combos.push([plain[i], plain[j]]);
      for (let k = j + 1; k < plain.length; k++) combos.push([plain[i], plain[j], plain[k]]);
    }
  for (const rows of combos) {
    const { matrix } = packMatrix(rows, {
      enabled: true,
      runnerMedium: MED,
      runnerDefault: DEF,
      minPackedRows: 2,
    });
    assert.deepEqual(ids(flat(matrix)), ids(rows));
    for (const bin of matrix.filter(r => r.bin)) assert.ok(bin.members.length > 0);
  }
});

test('selections below the packing threshold keep their parallel jobs', () => {
  const nine = broad().slice(0, 9);
  const below = packMatrix(nine, { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  assert.equal(JSON.stringify(below.matrix), JSON.stringify(nine));
  assert.deepEqual(below.expected, {});
  const ten = broad().slice(0, 10);
  const at = packMatrix(ten, { enabled: true, runnerMedium: MED, runnerDefault: DEF });
  assert.ok(
    at.matrix.some(r => r.bin),
    'ten eligible rows pack'
  );
  assert.deepEqual(ids(flat(at.matrix)), ids(ten));
});

test('light rows reserve enough first-fit-decreasing lanes to stay within the lane target', () => {
  const weights = [18, 16, 14, 13, 13, 12, 12, 11, 10, 6];
  const rows = weights.map((_, index) => {
    const name = `ws-light-${index + 1}`;
    return row(name, `services/${name}`, null, DEF);
  });
  const weightByName = Object.fromEntries(
    rows.map((member, index) => [member.name, weights[index]])
  );
  const { matrix } = packMatrix(rows, {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
    weights: weightByName,
  });
  const packed = matrix.filter(r => r.bin);
  assert.equal(packed.length, 4);
  assert.deepEqual(ids(flat(matrix)), ids(rows));
  for (const bin of packed) {
    for (const lane of [0, 1]) {
      const members = bin.members.filter(m => m.lane === lane);
      if (members.length === 0) continue;
      const laneLoad = members.reduce((sum, m) => sum + weightByName[m.name], 0);
      assert.ok(
        laneLoad <= TARGET_LANE_SECONDS,
        `bin ${bin.bin} lane ${lane} stacks to ${laneLoad}s > ${TARGET_LANE_SECONDS}s`
      );
    }
  }
});

test('light rows reserve the exact first-fit-decreasing lane count', () => {
  const weights = [18, 16, 13, 13, 6, 6, 6, 6, 2, 2];
  const rows = weights.map((_, index) => {
    const name = `ws-counterexample-${index + 1}`;
    return row(name, `services/${name}`, null, DEF);
  });
  const weightByName = Object.fromEntries(
    rows.map((member, index) => [member.name, weights[index]])
  );
  const { matrix } = packMatrix(rows, {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
    weights: weightByName,
  });
  const packed = matrix.filter(r => r.bin);
  assert.equal(packed.length, 3);
  assert.deepEqual(ids(flat(matrix)), ids(rows));
  for (const bin of packed) {
    for (const lane of [0, 1]) {
      const members = bin.members.filter(m => m.lane === lane);
      if (members.length === 0) continue;
      const laneLoad = members.reduce((sum, m) => sum + weightByName[m.name], 0);
      assert.ok(
        laneLoad <= TARGET_LANE_SECONDS,
        `bin ${bin.bin} lane ${lane} stacks to ${laneLoad}s > ${TARGET_LANE_SECONDS}s`
      );
    }
  }
});

test('same-workspace heavy plus non-divisible light rows allocate enough packed bins', () => {
  // auto-routing-benchmark#vitest-1..4 are all packable non-solo suites in one workspace.
  // One 45s heavy row + three 20s light rows (60s total, but no two 20s rows fit in a 22s lane)
  // require 4 bins (1 heavy + 3 light), whereas count + ceil(60/30) would only allocate 3.
  const rows = [
    row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-1', MED),
    row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-2', MED),
    row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-3', MED),
    row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-4', MED),
    row('@kilocode/encryption', 'packages/encryption', null, DEF),
    row('cloudflare-models-health-check', 'services/models-health-check', null, DEF),
    row('cloudflare-scim-sync', 'services/scim-sync', null, DEF),
    row('pages', 'apps/pages', null, DEF),
  ];
  const { matrix } = packMatrix(rows, {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
    minPackedRows: 2,
    weights: {
      'auto-routing-benchmark#vitest-1': 45,
      'auto-routing-benchmark#vitest-2': 20,
      'auto-routing-benchmark#vitest-3': 20,
      'auto-routing-benchmark#vitest-4': 20,
      '@kilocode/encryption': 3,
      'cloudflare-models-health-check': 2,
      'cloudflare-scim-sync': 3,
      pages: 2,
    },
  });
  const packed = matrix.filter(r => r.bin);
  assert.equal(packed.length, 4, 'all 8 rows pack into 4 bins (none isolated)');
  assert.equal(matrix.length, 4);
  assert.deepEqual(ids(flat(matrix)), ids(rows));
  const heavyBins = packed.filter(bin => bin.members.some(m => m.suite === 'vitest-1'));
  assert.equal(heavyBins.length, 1, 'heavy row is genuinely packed inside a bin');
  const lightBins = packed.filter(bin => !bin.members.some(m => m.suite === 'vitest-1'));
  assert.equal(lightBins.length, 3, 'each 20s same-workspace light row gets its own non-heavy bin');
  for (const bin of lightBins) {
    assert.ok(
      bin.predictedSeconds <= 22,
      `light bin stays within 22s target (${bin.predictedSeconds}s)`
    );
  }
});

test('same-workspace light lanes respect the 22s lane budget boundary', () => {
  const plan = lightWeights => {
    const rows = [
      row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-1', MED),
      ...lightWeights.map((_, index) =>
        row('auto-routing-benchmark', 'services/auto-routing-benchmark', `vitest-${index + 2}`, MED)
      ),
    ];
    const weights = {
      'auto-routing-benchmark#vitest-1': 45,
      ...Object.fromEntries(
        lightWeights.map((weight, index) => [`auto-routing-benchmark#vitest-${index + 2}`, weight])
      ),
    };
    return packMatrix(rows, {
      enabled: true,
      runnerMedium: MED,
      runnerDefault: DEF,
      minPackedRows: 2,
      weights,
    });
  };

  // 12s + 11s = 23s exceeds the 22s lane target, so same-workspace lights
  // need two separate light bins after the 45s heavy solo bin.
  const split = plan([12, 11]);
  const splitPacked = split.matrix.filter(r => r.bin);
  assert.equal(splitPacked.length, 3);
  assert.equal(split.bins.length, 3);
  const splitLightBins = splitPacked.filter(bin => !bin.members.some(m => m.suite === 'vitest-1'));
  assert.equal(splitLightBins.length, 2, '12s and 11s light rows occupy distinct bins');
  assert.deepEqual(
    splitLightBins.map(bin => bin.predictedSeconds).sort((a, b) => a - b),
    [11, 12]
  );
  for (const bin of splitLightBins)
    assert.ok(
      bin.predictedSeconds <= TARGET_LANE_SECONDS,
      `light bin ${bin.bin} predicted ${bin.predictedSeconds}s`
    );

  // 11s + 11s = 22s fits exactly at the lane target, so both lights share
  // one lane and one light bin after the 45s heavy solo bin.
  const shared = plan([11, 11]);
  const sharedPacked = shared.matrix.filter(r => r.bin);
  assert.equal(sharedPacked.length, 2);
  assert.equal(shared.bins.length, 2);
  const sharedLightBins = sharedPacked.filter(
    bin => !bin.members.some(m => m.suite === 'vitest-1')
  );
  assert.equal(sharedLightBins.length, 1);
  assert.equal(sharedLightBins[0].predictedSeconds, TARGET_LANE_SECONDS);
});

test('light rows reserve descending first-fit-decreasing lanes for unsorted weights', () => {
  const build = weights => {
    const rows = weights.map((_, index) => {
      const name = `ws-unsorted-${index + 1}`;
      return row(name, `services/${name}`, null, DEF);
    });
    const weightByName = Object.fromEntries(
      rows.map((member, index) => [member.name, weights[index]])
    );
    const { matrix } = packMatrix(rows, {
      enabled: true,
      runnerMedium: MED,
      runnerDefault: DEF,
      minPackedRows: 2,
      weights: weightByName,
    });
    const packed = matrix.filter(r => r.bin);
    assert.deepEqual(ids(flat(matrix)), ids(rows));
    for (const bin of packed) {
      for (const lane of [0, 1]) {
        const members = bin.members.filter(m => m.lane === lane);
        if (members.length === 0) continue;
        const laneLoad = members.reduce((sum, m) => sum + weightByName[m.name], 0);
        assert.ok(
          laneLoad <= TARGET_LANE_SECONDS,
          `bin ${bin.bin} lane ${lane} stacks to ${laneLoad}s > ${TARGET_LANE_SECONDS}s`
        );
      }
    }
    const lanes = packed
      .flatMap(bin => {
        const byLane = [0, 1].map(lane =>
          bin.members
            .filter(m => m.lane === lane)
            .map(m => m.name)
            .sort()
        );
        return byLane.filter(lane => lane.length > 0);
      })
      .sort((a, b) => {
        const left = a.join(',');
        const right = b.join(',');
        return left < right ? -1 : left > right ? 1 : 0;
      });
    return { bins: packed.length, lanes };
  };

  assert.equal(build([6, 6, 6, 6, 6, 16, 16, 16, 16, 16]).bins, 3);
  // Ascending first-fit would allocate 5 lanes (3 light bins) here, while
  // descending first-fit-decreasing needs 4 lanes (2 light bins).
  assert.equal(build([1, 1, 5, 6, 8, 9, 10, 10, 14, 14]).bins, 2);
  // A lightest-lane-first pick loads 18+3 and 19+2, then overflows the last
  // 2s row onto a 21s lane; first-fit-decreasing pairs 19+3 and 18+2+2.
  const fragmented = build([2, 2, 3, 18, 19]);
  assert.equal(fragmented.bins, 1);
  assert.deepEqual(fragmented.lanes, [
    ['ws-unsorted-1', 'ws-unsorted-2', 'ws-unsorted-4'],
    ['ws-unsorted-3', 'ws-unsorted-5'],
  ]);
});

test('light rows keep stable first-fit lane grouping across workspace constraints', () => {
  const plan = (rows, weights) =>
    packMatrix(rows, {
      enabled: true,
      runnerMedium: MED,
      runnerDefault: DEF,
      minPackedRows: 2,
      weights,
    });
  const laneNames = bin => {
    const lanes = [0, 1]
      .map(lane =>
        bin.members
          .filter(m => m.lane === lane)
          .map(logicalId)
          .sort()
      )
      .filter(lane => lane.length > 0);
    return lanes.sort((a, b) => {
      const left = a.join(',');
      const right = b.join(',');
      return left < right ? -1 : left > right ? 1 : 0;
    });
  };
  const binGroups = packed =>
    packed.map(laneNames).sort((a, b) => {
      const left = JSON.stringify(a);
      const right = JSON.stringify(b);
      return left < right ? -1 : left > right ? 1 : 0;
    });

  // The second same-workspace row must join the first row's lane instead of
  // skipping the bin: the workspace's other lane is blocked by the first row.
  const shared = plan(
    [
      row('event-service', 'services/event-service', null, DEF),
      row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-1', DEF),
      row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-2', DEF),
    ],
    {
      'event-service': 15,
      'auto-routing-benchmark#vitest-1': 9,
      'auto-routing-benchmark#vitest-2': 6,
    }
  );
  const sharedPacked = shared.matrix.filter(r => r.bin);
  assert.equal(sharedPacked.length, 1);
  assert.equal(sharedPacked[0].predictedSeconds, 15);
  assert.deepEqual(binGroups(sharedPacked), [
    [['auto-routing-benchmark#vitest-1', 'auto-routing-benchmark#vitest-2'], ['event-service']],
  ]);

  // Same-workspace rows stay serial in one lane while independent rows share
  // the other lane; scanning lanes per bin (instead of by lane across bins or
  // keeping the last fit) keeps the planned bin grouping.
  const constrained = plan(
    [
      row('event-service', 'services/event-service', null, DEF),
      row('cloudflare-git-token-service', 'services/git-token-service', null, DEF),
      row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-1', DEF),
      row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-4', DEF),
      row('cloudflare-audit-relay', 'services/audit-relay', null, DEF),
      row('kiloclaw', 'services/kiloclaw', null, DEF),
      row('auto-routing-benchmark', 'services/auto-routing-benchmark', 'vitest-2', DEF),
    ],
    {
      'event-service': 18,
      'cloudflare-git-token-service': 4,
      'auto-routing-benchmark#vitest-1': 10,
      'auto-routing-benchmark#vitest-4': 4,
      'cloudflare-audit-relay': 11,
      kiloclaw: 20,
      'auto-routing-benchmark#vitest-2': 14,
    }
  );
  const constrainedPacked = constrained.matrix.filter(r => r.bin);
  assert.equal(constrainedPacked.length, 3);
  assert.deepEqual(
    constrainedPacked.map(bin => bin.predictedSeconds).sort((a, b) => a - b),
    [10, 18, 22]
  );
  assert.deepEqual(binGroups(constrainedPacked), [
    [['auto-routing-benchmark#vitest-1']],
    [
      ['auto-routing-benchmark#vitest-2', 'cloudflare-git-token-service'],
      ['cloudflare-audit-relay'],
    ],
    [['auto-routing-benchmark#vitest-4', 'event-service'], ['kiloclaw']],
  ]);
});

test('mixed placement keeps a light row beside a heavy row in the free lane', () => {
  // 191 heavy rows fill the paired bins past the ceiling, so placement falls
  // back to mixed mode with one free lane in the last bin. A light row must
  // scan past the heavy lane and use that free lane instead of opening bin 97.
  const heavyRows = Array.from({ length: 2 * MAX_BINS - 1 }, (_, index) =>
    row(
      `mixed-heavy-${String(index + 1).padStart(3, '0')}`,
      `services/mixed-heavy-${index + 1}`,
      null,
      DEF
    )
  );
  const light = row('@kilocode/encryption', 'packages/encryption', null, DEF);
  for (const member of heavyRows)
    assert.ok(weightFor(member) > TARGET_LANE_SECONDS, `${member.name} is heavy`);
  const rows = [...heavyRows, light];
  const { matrix, bins } = packMatrix(rows, {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
    weights: { '@kilocode/encryption': 3 },
  });
  assert.deepEqual(ids(flat(matrix)), ids(rows));
  assert.equal(bins.length, MAX_BINS);
  const lightBin = bins.find(bin => bin.members.some(m => m.name === light.name));
  assert.ok(lightBin, 'light row is packed');
  assert.equal(lightBin.members.length, 2);
  const heavyMember = lightBin.members.find(m => m.name !== light.name);
  const lightMember = lightBin.members.find(m => m.name === light.name);
  assert.notEqual(heavyMember.lane, lightMember.lane);
  assert.equal(lightBin.predictedSeconds, UNKNOWN_WEIGHT_SECONDS);
});

test('missing duplicate and malformed members fail planning', () => {
  assert.throws(() => packMatrix([{ name: 'x' }], { enabled: true }), /dir|runner/);
  const dup = [
    row('@kilocode/db', 'packages/db', null, DEF),
    row('@kilocode/db', 'packages/db', null, DEF),
  ];
  assert.throws(
    () => packMatrix(dup, { enabled: true, runnerMedium: MED, runnerDefault: DEF }),
    /duplicate/
  );
  assert.throws(
    () =>
      packMatrix([{ ...row('@kilocode/db', 'packages/db', null, DEF), bin: 1 }], { enabled: true }),
    /unexpected field/
  );
  assert.throws(() => packMatrix('nope', { enabled: true }), /not an array/);
});

test('repo-script shards carry Node commands and run as isolated jobs', () => {
  assert.deepEqual(SPECIAL_SUITES['cloudflare-uts'], [
    ...Array.from({ length: 24 }, (_, index) => `shard-${index + 1}`),
    'repo-script-1',
    'repo-script-2',
    'repo-script-3',
    'repo-script-4',
    'repo-script-5',
    'repo-script-6',
    'repo-script-7',
    'repo-script-8',
  ]);
  const rows = Array.from({ length: 8 }, (_, index) =>
    row('cloudflare-uts', 'services/uts', `repo-script-${index + 1}`)
  );
  for (let shard = 1; shard <= 8; shard++) {
    const member = rows[shard - 1];
    assert.equal(weightFor(member), 29);
    assert.equal(isPackable(member, { runnerMedium: MED, runnerDefault: DEF }), false);
    assert.deepEqual(commandFor(member), [
      'pnpm',
      '--filter',
      'cloudflare-uts',
      'exec',
      'vitest',
      'run',
      '--config',
      'vitest.node.config.ts',
      '--project',
      'unit',
      '--project',
      'repo',
      '--project',
      'script',
      `--shard=${shard}/8`,
    ]);
  }
  assert.equal(Object.hasOwn(WEIGHTS, 'cloudflare-uts#repo-script'), false);
  assert.throws(
    () => commandFor(row('cloudflare-uts', 'services/uts', 'repo-script')),
    /no packed command/
  );
  const { matrix } = packMatrix(rows, {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
    minPackedRows: 1,
  });
  assert.equal(matrix.length, 8);
  assert.equal(matrix.filter(r => r.bin).length, 0);
  const broadBins = packMatrix(broad(), {
    enabled: true,
    runnerMedium: MED,
    runnerDefault: DEF,
  }).matrix.filter(r => r.bin);
  const repoScriptBins = broadBins.filter(bin =>
    bin.members.some(m => m.name === 'cloudflare-uts' && m.suite?.startsWith('repo-script-'))
  );
  assert.equal(repoScriptBins.length, 0);
  const root = fileURLToPath(new URL('../..', import.meta.url));
  for (const rel of [
    'scripts/ci/pack-selected-tests.mjs',
    'scripts/ci/run-packed-tests.mjs',
    'scripts/ci/check-cache-key.mjs',
    'scripts/ci/full-verdict.mjs',
    'scripts/ci/selected-obligations.mjs',
    '.github/workflows/ci.yml',
  ]) {
    assert.doesNotMatch(
      readFileSync(`${root}/${rel}`, 'utf8'),
      /cloudflare-uts#repo-script(?!-)/,
      `${rel} has no stale single repo-script suite`
    );
  }
});

test('split suites keep their widened denominators and per-file commands', () => {
  assert.deepEqual(SPECIAL_SUITES['cloudflare-sts'], [
    'mint-core',
    'mint-policy',
    'mint-ci',
    'mint-refusals',
    ...Array.from({ length: 24 }, (_, index) => `rest-${index + 1}`),
    'node-1',
    'node-2',
    'node-3',
    'node-4',
  ]);
  assert.deepEqual(SPECIAL_SUITES.notifications, [
    'workers-1',
    'workers-2',
    'workers-3',
    'workers-4',
    'node',
  ]);
  assert.deepEqual(SPECIAL_SUITES['kilo-chat'], [
    'shard-1',
    'shard-2',
    'shard-3',
    'shard-4',
    'shard-5',
    'shard-6',
  ]);
  assert.deepEqual(SPECIAL_SUITES['cloudflare-session-sync'], [
    ...Array.from({ length: 8 }, (_, index) => `shard-${index + 1}`),
    'scripts',
  ]);
  assert.deepEqual(SPECIAL_SUITES['auto-routing-benchmark'], [
    ...Array.from({ length: 8 }, (_, index) => `vitest-${index + 1}`),
    'deploy-1',
    'deploy-2',
    'legacy-cancel-1',
    'legacy-cancel-2',
    'python',
  ]);
  for (const suite of ['mint-core', 'mint-policy', 'mint-ci', 'mint-refusals']) {
    assert.deepEqual(commandFor(row('cloudflare-sts', 'services/sts', suite)), [
      'pnpm',
      '--filter',
      'cloudflare-sts',
      'run',
      'test:workers',
      `test/worker/${suite}.test.ts`,
    ]);
  }
  assert.deepEqual(commandFor(row('notifications', 'services/notifications', 'workers-1')), [
    'pnpm',
    '--filter',
    'notifications',
    'exec',
    'vitest',
    'run',
    '--shard=1/4',
  ]);
  assert.deepEqual(commandFor(row('notifications', 'services/notifications', 'node')), [
    'pnpm',
    '--filter',
    'notifications',
    'exec',
    'vitest',
    'run',
    '--config',
    'vitest.node.config.ts',
  ]);
});
