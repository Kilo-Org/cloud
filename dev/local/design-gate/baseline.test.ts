import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

/* oxlint-disable typescript/no-floating-promises -- node:test schedules each test without an awaited return value. */

import { ProofManifestSchema, readProofManifest, targetReadiness } from './baseline';
import {
  BIG_TEXT,
  PRODUCT,
  TARGET,
  UNMARKED,
  bigDump,
  manifest,
  probeDump,
  readinessRun,
  unmarkedManifest,
} from './baseline-test-helpers';

const SLOT_TARGET = { ...TARGET, diagnostic: { component: PRODUCT, props: {} } };

test('a bare string in a node slot is refused with the descriptor guidance', () => {
  for (const slot of [
    'headerRight',
    'inlineActions',
    'titleContent',
    'titleAccessory',
    'subtitlePlaceholder',
    'eyebrowPlaceholder',
  ]) {
    const result = ProofManifestSchema.safeParse({
      version: 1,
      targets: [{ ...SLOT_TARGET, diagnostic: { component: PRODUCT, props: { [slot]: 'Save' } } }],
    });
    assert.equal(result.success, false);
    const issue = result.error.issues.find(
      candidate => !candidate.message.includes('Invalid input')
    );
    assert.ok(issue !== undefined, `no refusal for ${slot}`);
    assert.match(issue.message, /"headerRight"|Save|"\$element"/);
    assert.match(issue.path.join('/'), new RegExp(slot));
  }
  // A string slot outside the node-slot list is the component's own data.
  assert.equal(
    ProofManifestSchema.safeParse({
      version: 1,
      targets: [{ ...SLOT_TARGET, diagnostic: { component: PRODUCT, props: { title: 'Save' } } }],
    }).success,
    true
  );
});

test('a descriptor is legal only under a documented node slot', () => {
  // A prop outside the node-slot list (`title`, an unknown key) is component
  // data: a descriptor there would silently paint a Save cluster the
  // component never asked for.
  for (const props of [
    { title: { $element: 'save-cluster' }, headerRight: { $element: 'save-cluster' } },
    { heading: { $element: 'save-cluster' } },
  ]) {
    const result = ProofManifestSchema.safeParse({
      version: 1,
      targets: [{ ...SLOT_TARGET, diagnostic: { component: PRODUCT, props: props as object } }],
    });
    assert.equal(result.success, false, JSON.stringify(props));
    assert.match(
      result.error.issues.map(issue => issue.message).join('\n'),
      /is not a node-slot prop name; the diagnostic rule matches these prop names on any component/u
    );
  }
  // The rule is keyed on the prop name, not on the component: a descriptor on
  // a non-slot prop of a component other than ScreenHeader is refused the same
  // way, and the message names the prop-name scope rather than one component.
  const foreign = ProofManifestSchema.safeParse({
    version: 1,
    targets: [
      {
        ...SLOT_TARGET,
        diagnostic: { component: PRODUCT, props: { trailing: { $element: 'save-cluster' } } },
      },
    ],
  });
  assert.equal(foreign.success, false);
  const foreignMessage = foreign.error.issues.map(issue => issue.message).join('\n');
  assert.match(foreignMessage, /"trailing" is not a node-slot prop name/u);
  assert.match(foreignMessage, /matches these prop names on any component/u);
  // A plain object under a slot is refused even when the descriptor sits inside
  // it: the slot paints its value directly in a `View`, so a shell object with a
  // descriptor anywhere below it renders as an object child, not as the cluster.
  for (const props of [
    { headerRight: { row: [{ $element: 'save-cluster' }] } },
    { headerRight: {} },
  ]) {
    const shell = ProofManifestSchema.safeParse({
      version: 1,
      targets: [{ ...SLOT_TARGET, diagnostic: { component: PRODUCT, props } }],
    });
    assert.equal(shell.success, false, JSON.stringify(props));
    assert.match(
      shell.error.issues[0]?.message ?? '',
      /"headerRight" must be \{ "\$element": "save-cluster" \}/u
    );
  }
  // An array of descriptors is the allowed composition, so the same descriptor
  // in a list stays legal.
  assert.equal(
    ProofManifestSchema.safeParse({
      version: 1,
      targets: [
        {
          ...SLOT_TARGET,
          diagnostic: {
            component: PRODUCT,
            props: { headerRight: [{ $element: 'save-cluster' }, null], title: 'Review' },
          },
        },
      ],
    }).success,
    true
  );
});

test('a descriptor at the root of props is refused', () => {
  const result = ProofManifestSchema.safeParse({
    version: 1,
    targets: [
      {
        ...SLOT_TARGET,
        diagnostic: { component: PRODUCT, props: { $element: 'save-cluster' } },
      },
    ],
  });
  assert.equal(result.success, false);
  assert.match(
    result.error.issues.map(issue => issue.message).join('\n'),
    /A diagnostic's props must be an object of prop names/u
  );
});

test('a node slot accepts only descriptors, arrays of them, or null/false', () => {
  for (const [label, value] of [
    ['string', 'Save'],
    ['number', 42],
    ['true-boolean', true],
    ['bare-object', { width: 140 }],
  ] as const) {
    const result = ProofManifestSchema.safeParse({
      version: 1,
      targets: [
        {
          ...SLOT_TARGET,
          diagnostic: { component: PRODUCT, props: { headerRight: value as object } },
        },
      ],
    });
    assert.equal(result.success, false, label);
    assert.match(
      result.error.issues[0]?.message ?? '',
      /"headerRight" must be \{ "\$element": "save-cluster" \}, an array of those, or null\/false/u,
      label
    );
  }
  for (const value of [null, false]) {
    // Both render nothing and are in the slot type, so both pass.
    assert.equal(
      ProofManifestSchema.safeParse({
        version: 1,
        targets: [
          { ...SLOT_TARGET, diagnostic: { component: PRODUCT, props: { headerRight: value } } },
        ],
      }).success,
      true
    );
  }
});

test('a descriptor of an unknown kind is refused', () => {
  assert.equal(
    ProofManifestSchema.safeParse({
      version: 1,
      targets: [
        {
          ...TARGET,
          diagnostic: {
            component: PRODUCT,
            props: { headerRight: { $element: 'rocket' }, title: 'Review' },
          },
        },
      ],
    }).success,
    false
  );
});

test('an element descriptor in a picker-sheet diagnostic is refused at the schema', () => {
  const result = ProofManifestSchema.safeParse({
    version: 1,
    targets: [
      {
        ...TARGET,
        screen: '(app)/design-proof-card',
        diagnostic: {
          component: PRODUCT,
          presentation: 'picker-sheet',
          props: { headerRight: { $element: 'save-cluster' }, title: 'Review' },
        },
      },
    ],
  });
  assert.equal(result.success, false);
  const issue = result.error.issues.find(candidate => !candidate.message.includes('Invalid input'));
  assert.ok(issue !== undefined);
  assert.match(
    issue.message,
    /An element descriptor needs the bare card presentation, not picker-sheet/u
  );
  // An array is the allowed composition under a slot, so only the inner string
  // is refused here; the expansion still splices the descriptor beside it.
  const nested = ProofManifestSchema.safeParse({
    version: 1,
    targets: [
      {
        ...TARGET,
        diagnostic: {
          component: PRODUCT,
          props: { headerRight: [{ $element: 'save-cluster' }, ['Save']] },
        },
      },
    ],
  });
  assert.equal(nested.success, false);
  assert.match(
    nested.error.issues.map(entry => entry.message).join('\n'),
    /"headerRight" must be \{ "\$element": "save-cluster" \}/u
  );
});

test('a plain object under a node slot names the slot path', () => {
  const result = ProofManifestSchema.safeParse({
    version: 1,
    targets: [
      {
        ...TARGET,
        diagnostic: { component: PRODUCT, props: { headerRight: { row: ['Save'] } } },
      },
    ],
  });
  assert.equal(result.success, false);
  assert.equal(result.error.issues[0]?.path.join('/'), 'targets/0/diagnostic/props/headerRight');
  assert.match(result.error.issues[0]?.message ?? '', /"headerRight" must be/u);
});
test('a target the probe could not read makes readiness inconclusive and names the cause', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-gate-skip-'));
  const readiness = targetReadiness(
    {
      cells: [{ id: 'base', screens: [] }],
      findings: [],
      skipped: [{ cell: 'base', target: TARGET.id, reason: 'InfraError: no debugger page' }],
    },
    manifest,
    dir
  );
  // The skip replaces the anonymous "missing screen" reason: a comparison that
  // sees it must say which target was never read and why.
  assert.deepEqual(readiness, [
    'base: target coverage differs from manifest',
    `base/${TARGET.id}: target could not be read (InfraError: no debugger page)`,
  ]);
});

test('manifest screen identity uses the raw segments.join producer key, not a route path', () => {
  const screen = ['(app)', '(tabs)', 'profile'].join('/');
  const parsed = ProofManifestSchema.parse({
    version: 1,
    targets: [
      {
        id: 'profile',
        link: 'kiloapp:///profile',
        route: '/profile',
        screen,
        readyTestID: 'profile-ready',
      },
    ],
  });
  assert.equal(parsed.targets[0].screen, '(app)/(tabs)/profile');
  assert.equal(manifest.targets[0].screen, ['(auth)', 'design-proof-card'].join('/'));
  assert.equal(
    ProofManifestSchema.safeParse({
      version: 1,
      targets: [{ ...TARGET, screen: '/design-proof-card' }],
    }).success,
    false
  );
});
test('manifest accepts a target without readyTestID and rejects an empty marker', () => {
  assert.equal(
    ProofManifestSchema.parse({ version: 1, targets: [UNMARKED] }).targets[0].readyTestID,
    undefined
  );
  assert.equal(
    ProofManifestSchema.safeParse({ version: 1, targets: [{ ...UNMARKED, readyTestID: '' }] })
      .success,
    false
  );
  assert.equal(
    ProofManifestSchema.safeParse({
      version: 1,
      targets: [{ ...UNMARKED, readyTestID: 'r'.repeat(129) }],
    }).success,
    false
  );
});

test('a target without readyTestID is ready by its declared route, screen and a visible node', t => {
  const run = readinessRun(
    t,
    UNMARKED,
    probeDump({
      route: UNMARKED.route,
      screen: UNMARKED.screen,
      nodes: [{ parent: -1, tag: 'View', rect: [0, 0, 400, 800] }],
    })
  );
  assert.deepEqual(targetReadiness(run.outcome, unmarkedManifest, run.out), []);
});

test('a target without readyTestID is not ready on another screen or with no visible node', t => {
  const otherScreen = readinessRun(
    t,
    UNMARKED,
    probeDump({ route: UNMARKED.route, screen: '(app)/(tabs)/chats' })
  );
  assert.deepEqual(targetReadiness(otherScreen.outcome, unmarkedManifest, otherScreen.out), [
    `base/${UNMARKED.id}: target not ready or screen identity differs (${UNMARKED.route}, (app)/(tabs)/chats)`,
  ]);
  const hidden = readinessRun(
    t,
    UNMARKED,
    probeDump({
      route: UNMARKED.route,
      screen: UNMARKED.screen,
      nodes: [{ parent: -1, tag: 'View', rect: [0, 0, 400, 800], style: { display: 'none' } }],
    })
  );
  assert.deepEqual(targetReadiness(hidden.outcome, unmarkedManifest, hidden.out), [
    `base/${UNMARKED.id}: target not ready or screen identity differs (${UNMARKED.route}, ${UNMARKED.screen})`,
  ]);
});

test('a target with readyTestID is not ready when that node is absent', t => {
  const run = readinessRun(t, TARGET, probeDump({ ready: false }));
  assert.deepEqual(targetReadiness(run.outcome, manifest, run.out), [
    `base/${TARGET.id}: target not ready or screen identity differs (${TARGET.route}, ${TARGET.screen})`,
  ]);
});

test('a tab route keeps a marker-less target ready when the link leaves the route unchanged', t => {
  const run = readinessRun(
    t,
    UNMARKED,
    probeDump({
      route: UNMARKED.route,
      screen: UNMARKED.screen,
      nodes: [{ parent: -1, tag: 'View', rect: [0, 0, 400, 800] }],
    })
  );
  run.outcome.findings.push({
    cell: 'base',
    target: UNMARKED.id,
    rule: 'link-unopened',
    severity: 'warning',
    expected: 'the deep link changes the screen',
    message: 'deep link did not open',
  } as never);
  assert.deepEqual(targetReadiness(run.outcome, unmarkedManifest, run.out), []);
});

test('a target that declares a marker keeps failing on the landing notice', t => {
  const run = readinessRun(t, TARGET, probeDump({ ready: true }));
  run.outcome.findings.push({
    cell: 'base',
    target: TARGET.id,
    rule: 'link-unopened',
    severity: 'warning',
    expected: 'the deep link changes the screen',
    message: 'deep link did not open',
  } as never);
  assert.deepEqual(targetReadiness(run.outcome, manifest, run.out), [
    `base/${TARGET.id}: target not ready or screen identity differs (${TARGET.route}, ${TARGET.screen})`,
  ]);
});

test('a marker-less target stays not ready when its cell config did not apply', t => {
  const run = readinessRun(
    t,
    UNMARKED,
    probeDump({
      route: UNMARKED.route,
      screen: UNMARKED.screen,
      nodes: [{ parent: -1, tag: 'View', rect: [0, 0, 400, 800] }],
    })
  );
  run.outcome.findings.push({
    cell: 'base',
    target: UNMARKED.id,
    rule: 'env-mismatch',
    severity: 'error',
    expected: 'probe env matches the cell config',
    message: 'Cell config did not apply (isRTL false, expected true)',
  } as never);
  assert.deepEqual(targetReadiness(run.outcome, unmarkedManifest, run.out), [
    `base/${UNMARKED.id}: target not ready or screen identity differs (${UNMARKED.route}, ${UNMARKED.screen})`,
  ]);
});

test('a marker-less target stays not ready when another target landed on its screen', t => {
  const run = readinessRun(
    t,
    UNMARKED,
    probeDump({
      route: UNMARKED.route,
      screen: UNMARKED.screen,
      nodes: [{ parent: -1, tag: 'View', rect: [0, 0, 400, 800] }],
    })
  );
  run.outcome.findings.push({
    cell: 'base',
    target: UNMARKED.id,
    rule: 'env-mismatch',
    severity: 'warning',
    expected: 'a distinct screen per target',
    message: 'showed the same screen as profile',
  } as never);
  assert.deepEqual(targetReadiness(run.outcome, unmarkedManifest, run.out), [
    `base/${UNMARKED.id}: target not ready or screen identity differs (${UNMARKED.route}, ${UNMARKED.screen})`,
  ]);
});

test('a marker-less target stays not ready when the capture itself is unusable', t => {
  const run = readinessRun(
    t,
    UNMARKED,
    probeDump({
      route: UNMARKED.route,
      screen: UNMARKED.screen,
      nodes: [{ parent: -1, tag: 'View', rect: [0, 0, 400, 800] }],
    })
  );
  run.outcome.findings.push({
    cell: 'base',
    target: UNMARKED.id,
    rule: 'unsettled',
    severity: 'warning',
    message: 'layout kept changing',
  } as never);
  assert.deepEqual(targetReadiness(run.outcome, unmarkedManifest, run.out), [
    `base/${UNMARKED.id}: target not ready or screen identity differs (${UNMARKED.route}, ${UNMARKED.screen})`,
  ]);
});
test('readiness accepts a capture dump above the document bound', t => {
  const run = readinessRun(t, TARGET, bigDump());
  const size = fs.statSync(path.join(run.out, 'screen.json')).size;
  assert.ok(size > 1024 * 1024 && size < 8 * 1024 * 1024, `capture dump is ${size} bytes`);
  assert.deepEqual(targetReadiness(run.outcome, manifest, run.out), []);
});
test('a manifest above the document bound is still refused', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'design-gate-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'proof-manifest.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, padding: BIG_TEXT }));
  assert.throws(() => readProofManifest(file), /Proof JSON exceeds 1048576 bytes/u);
});
