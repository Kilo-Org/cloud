import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

/* oxlint-disable typescript/no-floating-promises -- node:test schedules each test without an awaited return value. */

import type { Finding } from './findings';
import type { ProbeDump } from './tree';

import {
  compareProof,
  prepareProof,
  ProofManifestSchema,
  readPreparation,
  sourceMarker,
  targetReadiness,
  validatePreparedSource,
  verifyRuntimeSource,
} from './baseline';
import {
  FORMATTED_INTENT,
  INTENT,
  PRODUCT,
  TARGET,
  UNMARKED,
  bigDump,
  capture,
  error,
  logBoxOverlay,
  manifest,
  syntheticRepo,
  unmarkedManifest,
} from './baseline-test-helpers';

test('a save-cluster descriptor prepares and the generated route splices the element', async t => {
  const fixture = syntheticRepo(
    t,
    ProofManifestSchema.parse({
      version: 1,
      targets: [
        {
          ...TARGET,
          diagnostic: {
            component: PRODUCT,
            props: { title: 'Review', headerRight: { $element: 'save-cluster' } },
          },
        },
      ],
    })
  );
  const preparation = await prepareProof(fixture);
  const route = fs.readFileSync(
    path.join(preparation.base.directory, 'apps/mobile/src/app/(auth)/design-proof-card.tsx'),
    'utf8'
  );
  // The descriptor never reaches the component as data: the cluster is a
  // createElement expansion, the string slot example of the LogBox defect is
  // gone, and the helper carries the two accessibility labels the fixture has.
  assert.match(route, /const saveCluster = React\.createElement\(/u);
  assert.match(route, /accessibilityLabel: 'Fixture save'/u);
  assert.match(route, /accessibilityLabel: 'Fixture secondary'/u);
  assert.match(route, /"headerRight": saveCluster/u);
  assert.doesNotMatch(route, /"headerRight":"Save"/u);
  assert.match(route, /import \{ Pressable, View \} from 'react-native';/u);
  assert.match(route, /import \{ Text \} from '@\/components\/ui\/text';/u);
  const intent = fs.readFileSync(path.join(preparation.base.directory, INTENT), 'utf8');
  assert.match(intent, /design-proof-card/u);
});
// The wrapped declaration form is covered by the formatted-intent test above;
// this pins the other half, that a declaration the tool cannot find fails.
test('an intent with neither declaration form is refused', async t => {
  const fixture = syntheticRepo(t);
  fs.writeFileSync(
    path.join(fixture.repo, INTENT),
    'export function otherRedirect({ path, initial }: { path: string; initial: boolean }) {\n  return initial ? path : null;\n}\n'
  );
  fixture.git('add', '.');
  fixture.git('commit', '-m', 'unrelated intent');
  await assert.rejects(() => prepareProof({ ...fixture, head: fixture.git('rev-parse', 'HEAD') }), {
    message: 'Unsupported native-intent diagnostic insertion point',
  });
});
test('real git preparation keeps true base/head product and generates identical diagnostic plumbing', async t => {
  const fixture = syntheticRepo(t);
  const originalIntent = fs.readFileSync(path.join(fixture.repo, INTENT), 'utf8');
  const env = path.join(fixture.repo, '.env.local');
  fs.writeFileSync(env, 'SYNTHETIC_DO_NOT_COPY=preserved\n');
  const preparation = await prepareProof(fixture);
  assert.match(
    fs.readFileSync(path.join(preparation.base.directory, PRODUCT), 'utf8'),
    /base product/
  );
  assert.match(
    fs.readFileSync(path.join(preparation.head.directory, PRODUCT), 'utf8'),
    /head product/
  );
  const route = 'apps/mobile/src/app/(auth)/design-proof-card.tsx';
  assert.equal(
    fs.readFileSync(path.join(preparation.base.directory, route), 'utf8'),
    fs.readFileSync(path.join(preparation.head.directory, route), 'utf8')
  );
  assert.match(
    fs.readFileSync(path.join(preparation.base.directory, route), 'utf8'),
    /if \(!__DEV__\) return React.createElement\(Redirect, \{ href: '\/\(auth\)\/login' \}\)/
  );
  assert.match(
    fs.readFileSync(path.join(preparation.base.directory, INTENT), 'utf8'),
    new RegExp(sourceMarker(preparation, 'base'))
  );
  assert.match(
    fs.readFileSync(path.join(preparation.base.directory, INTENT), 'utf8'),
    /return "\/\(auth\)\/design-proof-card"/
  );
  assert.equal(fs.existsSync(path.join(preparation.base.directory, '.env.local')), false);
  assert.equal(fs.readFileSync(env, 'utf8'), 'SYNTHETIC_DO_NOT_COPY=preserved\n');
  assert.equal(fs.readFileSync(path.join(fixture.repo, INTENT), 'utf8'), originalIntent);
  assert.equal(fixture.git('rev-parse', 'HEAD'), fixture.head);
  assert.deepEqual(readPreparation(path.join(fixture.out, 'preparation.json')), preparation);
  validatePreparedSource(preparation, 'base', preparation.base.directory);
  validatePreparedSource(preparation, 'head', preparation.head.directory);
  await assert.rejects(() => prepareProof(fixture), /EEXIST/);
});

test('a formatted native-intent declaration still receives the generated diagnostic branch', async t => {
  const fixture = syntheticRepo(t, manifest, FORMATTED_INTENT);
  const preparation = await prepareProof(fixture);
  validatePreparedSource(preparation, 'head', preparation.head.directory);
  const generated = fs.readFileSync(path.join(preparation.head.directory, INTENT), 'utf8');
  assert.match(
    generated,
    /export function redirectSystemPath\(\{\n {2}path,\n {2}initial,\n\}: \{/
  );
  const returned = generated.indexOf('return "/(auth)/design-proof-card"');
  assert.ok(returned > generated.indexOf('export function redirectSystemPath('));
  // The branch is the branch's own line inside the body, not a rewrite of the
  // formatted declaration around it.
  assert.match(generated, /\{\n {2}if \(__DEV__ && !initial/);
});

test('preparation rejects symbolic refs, unrelated histories and unsafe executable-source manifests', async t => {
  const fixture = syntheticRepo(t);
  await assert.rejects(() => prepareProof({ ...fixture, base: 'HEAD~1' }));
  assert.equal(fs.existsSync(fixture.out), false);
  await assert.rejects(() => prepareProof({ ...fixture, base: fixture.head, head: fixture.base }));
  for (const component of [
    '../card.tsx',
    'apps/mobile/src/app/_layout.tsx',
    'apps/mobile/src/app/(app)/_layout.tsx',
    'apps/mobile/src/app/(app)/agent-chat/+not-found.tsx',
    'apps/mobile/src/app/../components/card.tsx',
    'apps/mobile/src/app/(app)/agent-chat/repo-picker.ts',
    'apps/mobile/src/components/../auth.tsx',
  ]) {
    assert.equal(
      ProofManifestSchema.safeParse({
        version: 1,
        targets: [{ ...TARGET, diagnostic: { component } }],
      }).success,
      false
    );
  }
  // A screen file is a valid diagnostic source: a change that only alters the
  // props a route passes to a shared component is invisible to a component
  // target, because that component renders the same on both revisions.
  for (const component of [
    'apps/mobile/src/app/(app)/agent-chat/repo-picker.tsx',
    'apps/mobile/src/app/(app)/(tabs)/(3_profile)/profiles/[profileId]/index.tsx',
  ]) {
    assert.equal(
      ProofManifestSchema.safeParse({
        version: 1,
        targets: [{ ...TARGET, diagnostic: { component } }],
      }).success,
      true
    );
  }
  assert.equal(
    ProofManifestSchema.safeParse({ version: 1, targets: [{ ...TARGET, copy: PRODUCT }] }).success,
    false
  );
  assert.equal(
    ProofManifestSchema.safeParse({
      version: 1,
      targets: [{ ...TARGET, link: 'https://production.example/card' }],
    }).success,
    false
  );
  assert.equal(
    ProofManifestSchema.safeParse({ version: 1, targets: [TARGET, TARGET] }).success,
    false
  );
  assert.equal(
    ProofManifestSchema.safeParse({ version: 1, targets: [{ ...TARGET, screen: '/login' }] })
      .success,
    false
  );
  // A presentation the app does not have must be refused, not silently ignored:
  // the capture would then measure a sheet header at the window origin.
  assert.equal(
    ProofManifestSchema.safeParse({
      version: 1,
      targets: [{ ...TARGET, diagnostic: { component: PRODUCT, presentation: 'dialog' } }],
    }).success,
    false
  );
});

test('preparation refuses a tracked product file at a generated picker-sheet route', async t => {
  const fixture = syntheticRepo(
    t,
    ProofManifestSchema.parse({
      version: 1,
      targets: [
        {
          ...TARGET,
          screen: '(app)/design-proof-card',
          diagnostic: { component: PRODUCT, presentation: 'picker-sheet' },
        },
      ],
    })
  );
  const tracked = path.join(fixture.repo, 'apps/mobile/src/app/(app)/design-proof-card.tsx');
  fs.mkdirSync(path.dirname(tracked), { recursive: true });
  fs.writeFileSync(tracked, 'export default function Real() { return "product"; }\n');
  fixture.git('add', '.');
  fixture.git('commit', '-m', 'tracked product file at the generated route');
  await assert.rejects(
    () =>
      prepareProof({
        ...fixture,
        head: fixture.git('rev-parse', 'HEAD'),
      }),
    /would overwrite existing product source/
  );
  assert.equal(fs.existsSync(path.join(fixture.out, 'preparation.json')), false);
});

test('a picker-sheet diagnostic presents the screen the way the app presents that route', async t => {
  const fixture = syntheticRepo(
    t,
    ProofManifestSchema.parse({
      version: 1,
      targets: [
        {
          ...TARGET,
          screen: '(app)/design-proof-card',
          diagnostic: { component: PRODUCT, presentation: 'picker-sheet' },
        },
      ],
    })
  );
  const preparation = await prepareProof(fixture);
  // The route lives in the signed-in shell, where the picker routes live and
  // where the sheet is pushed over the tabs.
  const route = fs.readFileSync(
    path.join(preparation.base.directory, 'apps/mobile/src/app/(app)/design-proof-card.tsx'),
    'utf8'
  );
  // The screen registers its own sheet options and only opens warm.
  assert.match(route, /import \{ useFormSheetScreenOptions \} from '@\/lib\/form-sheet'/);
  assert.match(route, /React\.createElement\(Stack\.Screen, \{ options \}\)/);
  assert.match(route, /sheetAllowedDetents: \[0\.5\]/);
  const intent = fs.readFileSync(
    path.join(preparation.base.directory, 'apps/mobile/src/app/+native-intent.tsx'),
    'utf8'
  );
  assert.match(intent, /!initial &&/);
});

test('a painted diagnostic pads the screen with the top safe-area inset', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const route = fs.readFileSync(
    path.join(preparation.base.directory, 'apps/mobile/src/app/(auth)/design-proof-card.tsx'),
    'utf8'
  );
  // The hook runs before the __DEV__ early return so it always runs, and the
  // component is wrapped in a view whose pad keeps top text clear of the
  // status-bar inset the safe-area rule measures against.
  assert.match(route, /import \{ useSafeAreaInsets \} from 'react-native-safe-area-context'/);
  assert.match(route, /const insets = useSafeAreaInsets\(\);/);
  const hookAt = route.indexOf('const insets = useSafeAreaInsets();');
  const earlyAt = route.indexOf('if (!__DEV__) return');
  assert.ok(
    hookAt !== -1 && earlyAt !== -1 && hookAt < earlyAt,
    'hook runs before the early return'
  );
  assert.match(
    route,
    /React\.createElement\(\n {6}View,\n {6}\{ style: \{ flex: 1, paddingTop: insets\.top \} \},\n {6}React\.createElement\(Component, JSON\.parse\("\{\\"title\\":\\"Diagnostic data\\"\}"\)\)\n {4}\)/u
  );
});

test('diagnostic prerequisite must exist on base, never copied from head', async t => {
  const fixture = syntheticRepo(t);
  const component = 'apps/mobile/src/components/head-only.tsx';
  fs.writeFileSync(
    path.join(fixture.repo, component),
    'export default function HeadOnly() { return null; }'
  );
  fixture.git('add', '.');
  fixture.git('commit', '-m', 'new head only product');
  fs.writeFileSync(
    fixture.targets,
    JSON.stringify({ version: 1, targets: [{ ...TARGET, diagnostic: { component } }] })
  );
  await assert.rejects(
    () => prepareProof({ ...fixture, head: fixture.git('rev-parse', 'HEAD') }),
    /Missing regular source file/
  );
  assert.equal(fs.existsSync(fixture.out), false);
});

test('prepared run rejects changed product, changed fixtures and unrelated files', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const base = preparation.base.directory;
  const product = path.join(base, PRODUCT);
  const original = fs.readFileSync(product, 'utf8');
  fs.writeFileSync(product, 'head product copied over base');
  assert.throws(
    () => validatePreparedSource(preparation, 'base', base),
    /Unrelated product source/
  );
  fs.writeFileSync(product, original);
  const fixtureFile = path.join(base, 'apps/mobile/src/app/(auth)/design-proof-card.tsx');
  const generated = fs.readFileSync(fixtureFile, 'utf8');
  fs.writeFileSync(fixtureFile, `${generated}\n// tampered\n`);
  assert.throws(
    () => validatePreparedSource(preparation, 'base', base),
    /diagnostic source changed/
  );
  fs.writeFileSync(fixtureFile, generated);
  fs.writeFileSync(
    path.join(base, 'apps/mobile/src/components/unrelated.tsx'),
    'export default null;'
  );
  assert.throws(
    () => validatePreparedSource(preparation, 'base', base),
    /Unrelated product source/
  );
  assert.throws(
    () => validatePreparedSource(preparation, 'base', preparation.head.directory),
    /Run from prepared base/
  );
});
test('actual compare operation attributes only ready same-screen exact-source captures', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  capture(preparation, 'base', baseRun);
  capture(preparation, 'head', headRun, { findings: [error] });
  const result = await compareProof(
    preparation,
    baseRun,
    headRun,
    path.join(fixture.root, 'comparison')
  );
  assert.equal(result.status, 'comparable');
  assert.equal(result.introduced.length, 1);
  assert.deepEqual(result.reasons, []);
});

test('a comparison whose base run never started a cell names that cell as inconclusive', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  // The runner applied the cell and could not switch the app's language, so the
  // artifact has no CellRun for it and names the target under `run.skipped`.
  capture(preparation, 'base', baseRun, {
    omitCell: true,
    skipped: [{ cell: 'base', target: TARGET.id, reason: 'InfraError: no debugger page' }],
  });
  capture(preparation, 'head', headRun);
  const result = await compareProof(
    preparation,
    baseRun,
    headRun,
    path.join(fixture.root, 'comparison')
  );
  assert.equal(result.status, 'inconclusive');
  assert.match(
    result.reasons.join(' '),
    new RegExp(
      `base: base/${TARGET.id}: target could not be read \\(InfraError: no debugger page\\)`
    )
  );
});

test('pre-existing findings are not attributed to head', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  capture(preparation, 'base', baseRun, { findings: [error] });
  capture(preparation, 'head', headRun, { findings: [error] });
  assert.equal(
    (await compareProof(preparation, baseRun, headRun, path.join(fixture.root, 'comparison')))
      .introduced.length,
    0
  );
});

test('a screen captured under a LogBox error makes the pair inconclusive, never introduced', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  const message = 'Text strings must be rendered within a <Text> component.';
  capture(preparation, 'base', baseRun);
  capture(preparation, 'head', headRun, { findings: [logBoxOverlay(message)] });
  const result = await compareProof(
    preparation,
    baseRun,
    headRun,
    path.join(fixture.root, 'comparison')
  );
  // The capture shows the toast, not the screen, so the screens were never
  // compared and the overlay is never head's regression.
  assert.equal(result.status, 'inconclusive');
  assert.deepEqual(result.introduced, []);
  assert.deepEqual(result.reasons, [
    `head: a LogBox error painted over base/${TARGET.id}: ${message}`,
  ]);
});

test('a LogBox error only in the base is a fix, not a blocked pair', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  const message = 'Text strings must be rendered within a <Text> component.';
  // The base run's own report and exit status carry its overlay error; the head
  // is what a critic reads, so a clean head means the screens were compared.
  capture(preparation, 'base', baseRun, { findings: [logBoxOverlay(message)] });
  capture(preparation, 'head', headRun);
  const result = await compareProof(
    preparation,
    baseRun,
    headRun,
    path.join(fixture.root, 'comparison')
  );
  assert.equal(result.status, 'comparable');
  assert.deepEqual(result.introduced, []);
  assert.deepEqual(result.reasons, []);
});

test('a LogBox warning blocks the advisory cell while the head gate stays error-only', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'warn-base');
  const headRun = path.join(fixture.root, 'warn-head');
  // A warning-level toast still paints the screen, so the pixels are not the
  // product's. Both revisions carry it, so neither run is a regression.
  const overlay: Finding = { ...logBoxOverlay('Synthetic LogBox warning'), severity: 'warning' };
  capture(preparation, 'base', baseRun, { extraCell: { id: 'dark' }, findings: [overlay] });
  capture(preparation, 'head', headRun, { extraCell: { id: 'dark' }, findings: [overlay] });
  const out = path.join(fixture.root, 'warn-comparison');
  const result = await compareProof(preparation, baseRun, headRun, out, undefined, {
    explainShift: false,
  });
  // The authoritative head gate stays error-only: a warning toast is not a pair
  // reason and never becomes an introduced finding.
  assert.equal(result.status, 'comparable');
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.introduced, []);
  const written = JSON.parse(fs.readFileSync(path.join(out, 'pixel-diff.json'), 'utf8'));
  const byCell = new Map(
    written.cells.map((cell: { cell: string; status: string; reason?: string }) => [
      cell.cell,
      cell,
    ])
  );
  // Every dev-overlay finding blocks the advisory comparison of its own cell.
  const overlaid = byCell.get('base');
  assert.equal(overlaid.status, 'inconclusive');
  assert.match(overlaid.reason, /a LogBox overlay painted this screen/);
  // The clean sibling keeps its comparison; the warning never became a pair block.
  const sibling = byCell.get('dark');
  assert.equal(sibling.status, 'inconclusive');
  assert.doesNotMatch(sibling.reason, /comparison already called this pair inconclusive/);
  assert.match(sibling.reason, /not a PNG/);
});

test('a landing notice persisted in both findings artifacts still compares', async t => {
  // The shape `warningFinding` in capture.ts writes for a tab route whose link
  // leaves the route unchanged: a ratio warning on the root node.
  const landing: Finding = {
    rule: 'link-unopened',
    severity: 'warning',
    cell: 'base',
    target: UNMARKED.id,
    element: { index: 0, path: 'View', tag: 'View', rect: [0, 0, 400, 800] },
    measured: 1,
    expected: 'the deep link changes the screen',
    unit: 'ratio',
    message: 'deep link did not open',
  };
  const run = {
    target: UNMARKED,
    route: UNMARKED.route,
    screen: UNMARKED.screen,
    findings: [landing],
  };
  const fixture = syntheticRepo(t, unmarkedManifest);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  capture(preparation, 'base', baseRun, run);
  capture(preparation, 'head', headRun, run);
  const result = await compareProof(
    preparation,
    baseRun,
    headRun,
    path.join(fixture.root, 'comparison')
  );
  assert.equal(result.status, 'comparable');
  assert.deepEqual(result.introduced, []);
  assert.deepEqual(result.reasons, []);
});

for (const state of [
  { route: '/login' },
  { route: '/splash' },
  { screen: '/unopened' },
  { ready: false },
  {
    findings: [
      {
        ...error,
        rule: 'env-mismatch' as const,
        severity: 'warning' as const,
        message: 'deep link did not open',
      },
    ],
  },
  { findings: [{ ...error, rule: 'capture-alignment' as const, severity: 'warning' as const }] },
]) {
  test(`unready base ${JSON.stringify(state)} is inconclusive, never introduced`, async t => {
    const fixture = syntheticRepo(t);
    const preparation = await prepareProof(fixture);
    const baseRun = path.join(fixture.root, 'base-run');
    const headRun = path.join(fixture.root, 'head-run');
    capture(preparation, 'base', baseRun, state);
    capture(preparation, 'head', headRun, { findings: [error] });
    const result = await compareProof(
      preparation,
      baseRun,
      headRun,
      path.join(fixture.root, 'comparison')
    );
    assert.equal(result.status, 'inconclusive');
    assert.deepEqual(result.introduced, []);
    assert.match(result.reasons.join(' '), /base:/);
  });
}

test('comparison rejects changed capture bytes and swapped provenance', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  capture(preparation, 'base', baseRun);
  capture(preparation, 'head', headRun);
  await assert.rejects(
    () => compareProof(preparation, headRun, baseRun, path.join(fixture.root, 'comparison')),
    /Unbound base/
  );
  fs.appendFileSync(path.join(baseRun, 'screen.json'), ' ');
  await assert.rejects(
    () => compareProof(preparation, baseRun, headRun, path.join(fixture.root, 'comparison')),
    /Changed base capture artifact/
  );
});

test('matching screen with different device geometry cannot exonerate head', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  capture(preparation, 'base', baseRun);
  capture(preparation, 'head', headRun, { width: 600, findings: [error] });
  const result = await compareProof(
    preparation,
    baseRun,
    headRun,
    path.join(fixture.root, 'comparison')
  );
  assert.equal(result.status, 'inconclusive');
  assert.deepEqual(result.introduced, []);
  assert.match(result.reasons.join(' '), /device environments differ/);
});

test('empty/missing screen coverage and escaped dump paths fail closed', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  assert.deepEqual(targetReadiness({ cells: [], findings: [] }, manifest, fixture.root), [
    'No matrix cells captured',
  ]);
  assert.match(
    targetReadiness(
      { cells: [{ id: 'base', screens: [] }], findings: [] },
      manifest,
      fixture.root
    ).join(' '),
    /missing screen/
  );
  const baseRun = path.join(fixture.root, 'base-run');
  const outcome = capture(preparation, 'base', baseRun);
  outcome.cells[0].screens[0].dump = '../targets.json';
  assert.throws(() => targetReadiness(outcome, manifest, baseRun), /escapes/);
});
test('a target ready by its route keeps the comparison inconclusive when it never reached that screen', async t => {
  const fixture = syntheticRepo(t, unmarkedManifest);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'unmarked-base');
  const headRun = path.join(fixture.root, 'unmarked-head');
  capture(preparation, 'base', baseRun, {
    target: UNMARKED,
    route: UNMARKED.route,
    screen: '(app)/(tabs)/chats',
  });
  capture(preparation, 'head', headRun, {
    target: UNMARKED,
    route: UNMARKED.route,
    screen: UNMARKED.screen,
  });
  const result = await compareProof(
    preparation,
    baseRun,
    headRun,
    path.join(fixture.root, 'unmarked-comparison')
  );
  assert.equal(result.status, 'inconclusive');
  assert.deepEqual(result.introduced, []);
  assert.match(
    result.reasons.join(' '),
    /base: base\/profile: target not ready or screen identity differs/
  );
});

test('readiness rejects markers hidden by ancestors, clipping or an unfocused native screen', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const headRun = path.join(fixture.root, 'visible-head');
  capture(preparation, 'head', headRun, { findings: [error] });
  const variants: { name: string; nodes: ProbeDump['nodes'] }[] = [
    {
      name: 'ancestor-opacity',
      nodes: [
        { parent: -1, tag: 'View', rect: [0, 0, 400, 800], style: { opacity: 0 } },
        { parent: 0, tag: 'View', rect: [10, 10, 50, 50], testID: TARGET.readyTestID },
      ],
    },
    {
      name: 'ancestor-display',
      nodes: [
        { parent: -1, tag: 'View', rect: [0, 0, 400, 800], style: { display: 'none' } },
        { parent: 0, tag: 'View', rect: [10, 10, 50, 50], testID: TARGET.readyTestID },
      ],
    },
    {
      name: 'ancestor-clip',
      nodes: [
        { parent: -1, tag: 'View', rect: [0, 0, 400, 800] },
        { parent: 0, tag: 'View', rect: [0, 0, 20, 20], style: { overflow: 'hidden' } },
        { parent: 1, tag: 'View', rect: [50, 50, 50, 50], testID: TARGET.readyTestID },
      ],
    },
    {
      name: 'inactive-screen',
      nodes: [
        { parent: -1, tag: 'View', rect: [0, 0, 400, 800] },
        { parent: 0, tag: 'RNSScreen', rect: [0, 0, 400, 800], screenState: 0 },
        { parent: 1, tag: 'View', rect: [10, 10, 50, 50], testID: TARGET.readyTestID },
      ],
    },
    {
      name: 'covered-screen',
      nodes: [
        { parent: -1, tag: 'RNSScreenStack', rect: [0, 0, 400, 800] },
        { parent: 0, tag: 'RNSScreen', rect: [0, 0, 400, 800], screenState: 2 },
        { parent: 1, tag: 'View', rect: [10, 10, 50, 50], testID: TARGET.readyTestID },
        { parent: 0, tag: 'RNSScreen', rect: [0, 0, 400, 800], screenState: 2 },
      ],
    },
  ];
  for (const variant of variants) {
    const baseRun = path.join(fixture.root, variant.name);
    const outcome = capture(preparation, 'base', baseRun, { nodes: variant.nodes });
    assert.match(
      targetReadiness(outcome, manifest, baseRun).join(' '),
      /target not ready/,
      variant.name
    );
    const compared = await compareProof(
      preparation,
      baseRun,
      headRun,
      path.join(fixture.root, `${variant.name}-comparison`)
    );
    assert.equal(compared.status, 'inconclusive', variant.name);
    assert.deepEqual(compared.introduced, [], variant.name);
  }
});
for (const failedFile of [
  'base/apps/mobile/src/app/(auth)/design-proof-card.tsx',
  'head/apps/mobile/src/app/(auth)/design-proof-card.tsx',
  'preparation.json',
]) {
  test(`preparation rolls back owned worktrees/output after failed write: ${failedFile}`, async t => {
    const fixture = syntheticRepo(t);
    const registeredBefore = fixture.git('worktree', 'list', '--porcelain');
    const originalWrite = fs.promises.writeFile;
    const failure = t.mock.method(
      fs.promises,
      'writeFile',
      async (...args: Parameters<typeof fs.promises.writeFile>) => {
        if (String(args[0]).endsWith(failedFile))
          throw new Error('Injected preparation write failure');
        return originalWrite(...args);
      }
    );
    await assert.rejects(() => prepareProof(fixture), /Injected preparation write failure/);
    failure.mock.restore();
    assert.equal(fs.existsSync(fixture.out), false);
    assert.equal(fixture.git('worktree', 'list', '--porcelain'), registeredBefore);
    const retried = await prepareProof(fixture);
    validatePreparedSource(retried, 'base', retried.base.directory);
    validatePreparedSource(retried, 'head', retried.head.directory);
    const receipt = fs.readFileSync(path.join(fixture.out, 'preparation.json'), 'utf8');
    await assert.rejects(() => prepareProof(fixture), /EEXIST/);
    assert.equal(
      fs.readFileSync(path.join(fixture.out, 'preparation.json'), 'utf8'),
      receipt,
      'preexisting output is never rolled back'
    );
  });
}
test('second-worktree checkout failure rolls back only newly owned output and supports retry', async t => {
  const fixture = syntheticRepo(t);
  fixture.git('config', 'core.hooksPath', path.join(fixture.repo, '.git/hooks'));
  const registeredBefore = fixture.git('worktree', 'list', '--porcelain');
  const hook = path.join(fixture.repo, '.git/hooks/post-checkout');
  // The first checkout deliberately blocks the next destination with owned diagnostic bytes.
  const headDestination = path.join(fixture.out, 'head');
  fs.writeFileSync(
    hook,
    `#!/bin/sh\nmkdir -p '${headDestination}'\nprintf 'synthetic failure' > '${headDestination}/checkout-blocker'\n`
  );
  fs.chmodSync(hook, 0o755);
  const sentinel = path.join(fixture.repo, '.env.local');
  fs.writeFileSync(sentinel, 'PRESERVE_EXISTING_RUNTIME=1\n');
  await assert.rejects(() => prepareProof(fixture));
  assert.equal(fs.existsSync(fixture.out), false);
  assert.equal(fixture.git('worktree', 'list', '--porcelain'), registeredBefore);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'PRESERVE_EXISTING_RUNTIME=1\n');
  fs.unlinkSync(hook);
  const retried = await prepareProof(fixture);
  validatePreparedSource(retried, 'base', retried.base.directory);
});

test('comparison reuses report sibling normalization and sums raw and collapsed group counts', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const variants: {
    name: string;
    base: (Finding & { count?: number })[];
    head: (Finding & { count?: number })[];
    introducedCount: number;
  }[] = [
    {
      name: 'moved-sibling',
      introducedCount: 0,
      base: [{ ...error, element: { ...error.element, path: 'Card/Text[2]' }, count: 3 }],
      head: [{ ...error, element: { ...error.element, path: 'Card/Text[9]' }, count: 3 }],
    },
    {
      name: 'same-total-mixed-collapsed-and-raw',
      introducedCount: 0,
      base: [{ ...error, element: { ...error.element, path: 'Card/Text[2]' }, count: 3 }],
      head: [
        { ...error, element: { ...error.element, path: 'Card/Text[7]' }, count: 2 },
        { ...error, element: { ...error.element, path: 'Card/Text[8]' } },
      ],
    },
    {
      name: 'increased-total',
      introducedCount: 4,
      base: [{ ...error, element: { ...error.element, path: 'Card/Text[2]' }, count: 2 }],
      head: [
        { ...error, element: { ...error.element, path: 'Card/Text[7]' }, count: 2 },
        { ...error, element: { ...error.element, path: 'Card/Text[8]' }, count: 2 },
      ],
    },
    {
      name: 'warning-to-error',
      introducedCount: 1,
      base: [{ ...error, severity: 'warning', count: 2 }],
      head: [error],
    },
  ];
  for (const variant of variants) {
    const baseRun = path.join(fixture.root, `${variant.name}-base`);
    const headRun = path.join(fixture.root, `${variant.name}-head`);
    capture(preparation, 'base', baseRun, { findings: variant.base });
    capture(preparation, 'head', headRun, { findings: variant.head });
    const result = await compareProof(
      preparation,
      baseRun,
      headRun,
      path.join(fixture.root, `${variant.name}-result`)
    );
    assert.equal(result.status, 'comparable', variant.name);
    assert.equal(
      result.introduced.reduce((sum, finding) => sum + finding.count, 0),
      variant.introducedCount,
      variant.name
    );
    if (variant.name === 'increased-total')
      assert.equal(result.introduced[0].element.path, 'Card/Text[7]');
  }
});

test('comparison rejects invalid collapsed counts at the input boundary', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  capture(preparation, 'base', baseRun);
  for (const [index, count] of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].entries()) {
    const headRun = path.join(fixture.root, `head-run-${index}`);
    capture(preparation, 'head', headRun, { findings: [{ ...error, count }] });
    const out = path.join(fixture.root, `invalid-count-${index}`);
    await assert.rejects(() => compareProof(preparation, baseRun, headRun, out));
    assert.equal(fs.existsSync(out), false, 'failed validation cannot leave a successful result');
  }
});

test('comparison refuses reused output without overwriting or presenting prior evidence as new', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  capture(preparation, 'base', baseRun);
  capture(preparation, 'head', headRun);
  const out = path.join(fixture.root, 'comparison');
  await compareProof(preparation, baseRun, headRun, out);
  const original = fs.readFileSync(path.join(out, 'comparison.json'), 'utf8');
  fs.appendFileSync(path.join(baseRun, 'screen.json'), ' ');
  await assert.rejects(
    () => compareProof(preparation, baseRun, headRun, out),
    /output must be a new directory/
  );
  assert.equal(fs.readFileSync(path.join(out, 'comparison.json'), 'utf8'), original);
  const failedOut = path.join(fixture.root, 'failed-comparison');
  await assert.rejects(
    () => compareProof(preparation, baseRun, headRun, failedOut),
    /Changed base capture artifact/
  );
  assert.equal(fs.existsSync(failedOut), false);
});

test('comparison publishes its result atomically, never a successful-looking partial write', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  capture(preparation, 'base', baseRun);
  capture(preparation, 'head', headRun);
  const originalWrite = fs.promises.writeFile;
  const failure = t.mock.method(
    fs.promises,
    'writeFile',
    async (...args: Parameters<typeof fs.promises.writeFile>) => {
      if (String(args[0]).endsWith('.comparison.json.tmp'))
        throw new Error('Injected comparison write failure');
      return originalWrite(...args);
    }
  );
  const out = path.join(fixture.root, 'comparison');
  await assert.rejects(
    () => compareProof(preparation, baseRun, headRun, out),
    /Injected comparison write failure/
  );
  failure.mock.restore();
  assert.equal(fs.existsSync(path.join(out, 'comparison.json')), false);
  assert.equal(fs.existsSync(out), false);
  await compareProof(preparation, baseRun, headRun, out);
});

test('tracked symlink fixture parents never write outside a real Git worktree', async t => {
  const fixture = syntheticRepo(t);
  const outside = path.join(fixture.root, 'outside-source');
  fs.mkdirSync(outside);
  const sentinel = path.join(outside, 'design-proof-card.tsx');
  fs.writeFileSync(sentinel, 'outside sentinel must not change');
  fs.symlinkSync(outside, path.join(fixture.repo, 'apps/mobile/src/app/(auth)'));
  fixture.git('add', '.');
  fixture.git('commit', '-m', 'synthetic tracked auth directory symlink');
  const registered = fixture.git('worktree', 'list', '--porcelain');
  await assert.rejects(
    () => prepareProof({ ...fixture, head: fixture.git('rev-parse', 'HEAD') }),
    /ancestor is not a contained real directory/
  );
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'outside sentinel must not change');
  assert.equal(fs.existsSync(fixture.out), false);
  assert.equal(fixture.git('worktree', 'list', '--porcelain'), registered);
});

test('prepared source validation rejects symlink ancestors even when the external leaf matches', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const base = preparation.base.directory;
  const generated = path.join(base, 'apps/mobile/src/app/(auth)/design-proof-card.tsx');
  const outside = path.join(fixture.root, 'external-matching-fixture');
  fs.mkdirSync(outside);
  const text = fs.readFileSync(generated, 'utf8');
  fs.writeFileSync(path.join(outside, 'design-proof-card.tsx'), text);
  // A symlinked ancestor hides where the generated leaf really lives; the leaf
  // alone would match, so the ancestor is what the containment check must catch.
  const auth = path.join(base, 'apps/mobile/src/app/(auth)');
  fs.renameSync(auth, `${auth}-original`);
  fs.symlinkSync(outside, auth);
  assert.throws(
    () => validatePreparedSource(preparation, 'base', base),
    /ancestor is not a contained real directory/
  );
  assert.equal(fs.readFileSync(path.join(outside, 'design-proof-card.tsx'), 'utf8'), text);
});

test('runtime verification accepts one usable debugger plus an empty debugger URL', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  let opened = '';
  let closed = false;
  await verifyRuntimeSource(preparation, 'base', 'http://127.0.0.1:8081', ['synthetic'], {
    listPages: async () => [
      { id: 'empty', deviceName: 'synthetic', webSocketDebuggerUrl: '' },
      {
        id: 'usable',
        deviceName: 'Synthetic Phone',
        webSocketDebuggerUrl: 'ws://synthetic.invalid/debugger',
      },
    ],
    openSession: async url => {
      opened = url;
      return {
        request: async () => ({}),
        isOpen: () => true,
        close: () => {
          closed = true;
        },
      };
    },
    evaluate: async () => sourceMarker(preparation, 'base'),
  });
  assert.equal(opened, 'ws://synthetic.invalid/debugger');
  assert.equal(closed, true);
});

test('runtime proof refuses unrelated, unbound and multiply matching debugger targets', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const cases = [
    [
      {
        id: 'other',
        deviceName: 'unrelated phone',
        webSocketDebuggerUrl: 'ws://synthetic.invalid/other',
      },
    ],
    [{ id: 'unknown', webSocketDebuggerUrl: 'ws://synthetic.invalid/unknown' }],
    [
      {
        id: 'owned-1',
        deviceName: 'synthetic phone one',
        webSocketDebuggerUrl: 'ws://synthetic.invalid/one',
      },
      {
        id: 'owned-999',
        deviceName: 'synthetic phone two',
        webSocketDebuggerUrl: 'ws://synthetic.invalid/two',
      },
    ],
    [
      {
        id: 'menu-1',
        title: 'ExpoDevMenu',
        deviceName: 'synthetic',
        webSocketDebuggerUrl: 'ws://synthetic.invalid/menu',
      },
      {
        id: 'app-999',
        title: 'Kilo',
        deviceName: 'synthetic',
        webSocketDebuggerUrl: 'ws://synthetic.invalid/app',
      },
    ],
  ];
  for (const pages of cases) {
    let opened = false;
    await assert.rejects(
      () =>
        verifyRuntimeSource(preparation, 'base', 'http://127.0.0.1:8081', ['synthetic'], {
          listPages: async () => pages,
          openSession: async () => {
            opened = true;
            throw new Error('Ambiguous runtime must not be connected');
          },
          evaluate: async () => sourceMarker(preparation, 'base'),
        }),
      /positively device-matched/
    );
    assert.equal(opened, false);
  }
  let closed = false;
  await assert.rejects(
    () =>
      verifyRuntimeSource(preparation, 'base', 'http://127.0.0.1:8081', ['synthetic'], {
        listPages: async () => [
          {
            id: 'owned',
            deviceName: 'synthetic',
            webSocketDebuggerUrl: 'ws://synthetic.invalid/owned',
          },
        ],
        openSession: async () => ({
          request: async () => ({}),
          isOpen: () => true,
          close: () => {
            closed = true;
          },
        }),
        evaluate: async () => 'stale-preparation-marker',
      }),
    /Runtime is stale/
  );
  assert.equal(closed, true);
});
test('comparison accepts an expensive capture dump instead of aborting on the document bound', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'big-base');
  const headRun = path.join(fixture.root, 'big-head');
  const nodes = bigDump().nodes;
  capture(preparation, 'base', baseRun, { nodes });
  capture(preparation, 'head', headRun, { nodes });
  const size = fs.statSync(path.join(baseRun, 'screen.json')).size;
  assert.ok(size > 1024 * 1024, `capture dump is ${size} bytes`);
  const result = await compareProof(
    preparation,
    baseRun,
    headRun,
    path.join(fixture.root, 'big-comparison')
  );
  assert.equal(result.status, 'comparable');
  assert.deepEqual(result.reasons, []);
});
test('an opted-in pixel diff leaves the comparison status, findings and exit semantics', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  capture(preparation, 'base', baseRun);
  capture(preparation, 'head', headRun, { findings: [error] });
  const plain = await compareProof(preparation, baseRun, headRun, path.join(fixture.root, 'plain'));
  const withPixelDiff = await compareProof(
    preparation,
    baseRun,
    headRun,
    path.join(fixture.root, 'pixel'),
    undefined,
    { explainShift: false }
  );
  // The verdict the gate publishes is identical either way.
  assert.equal(withPixelDiff.status, plain.status);
  assert.deepEqual(withPixelDiff.introduced, plain.introduced);
  assert.deepEqual(withPixelDiff.reasons, plain.reasons);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(fixture.root, 'plain', 'comparison.json'), 'utf8')),
    JSON.parse(fs.readFileSync(path.join(fixture.root, 'pixel', 'comparison.json'), 'utf8'))
  );
  // The advisory report is a sibling artifact; the comparison itself carries none.
  const written = JSON.parse(
    fs.readFileSync(path.join(fixture.root, 'pixel', 'pixel-diff.json'), 'utf8')
  );
  assert.equal(written.advisory, true);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(fixture.root, 'plain', 'comparison.json'), 'utf8'))
      .pixelDiff,
    undefined
  );
  // These fixtures write synthetic non-PNG screenshot bytes, so the advisory pass
  // must say so explicitly instead of reporting a clean zero.
  assert.equal(written.status, 'inconclusive');
  assert.equal(written.cells[0].status, 'inconclusive');
  assert.match(written.cells[0].reason, /not a PNG/);
  assert.equal(withPixelDiff.pixelDiff?.status, 'inconclusive');
  assert.equal(withPixelDiff.pixelDiff?.report, 'pixel-diff.json');
});

test('a comparison without the flag writes no pixel-diff evidence at all', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'base-run');
  const headRun = path.join(fixture.root, 'head-run');
  capture(preparation, 'base', baseRun);
  capture(preparation, 'head', headRun);
  const out = path.join(fixture.root, 'plain');
  const result = await compareProof(preparation, baseRun, headRun, out);
  assert.equal(result.pixelDiff, undefined);
  assert.equal(fs.existsSync(path.join(out, 'pixel-diff.json')), false);
  assert.equal(fs.existsSync(path.join(out, 'pixel-diff')), false);
});

test('a head LogBox overlay reaches the advisory pass as a per-cell block, not a pair block', async t => {
  const fixture = syntheticRepo(t);
  const preparation = await prepareProof(fixture);
  const baseRun = path.join(fixture.root, 'overlay-base');
  const headRun = path.join(fixture.root, 'overlay-head');
  capture(preparation, 'base', baseRun, { extraCell: { id: 'dark' } });
  capture(preparation, 'head', headRun, {
    extraCell: { id: 'dark' },
    // The head captured the `dark` cell with a LogBox toast painted over it.
    findings: [
      {
        ...error,
        cell: 'dark',
        rule: 'dev-overlay',
        message: 'Synthetic LogBox toast',
        element: { ...error.element, text: 'Invariant Violation: synthetic' },
      },
    ],
  });
  const out = path.join(fixture.root, 'overlay-comparison');
  const result = await compareProof(preparation, baseRun, headRun, out, undefined, {
    explainShift: false,
  });
  // The shared gate result keeps its existing shape: the head overlay still
  // makes the pair inconclusive, and that did not change.
  assert.equal(result.status, 'inconclusive');
  assert.ok(
    result.reasons.some(reason => /LogBox error painted over dark\/card/.test(reason)),
    JSON.stringify(result.reasons)
  );
  const written = JSON.parse(fs.readFileSync(path.join(out, 'pixel-diff.json'), 'utf8'));
  const byCell = new Map(
    written.cells.map((cell: { cell: string; target: string; status: string; reason?: string }) => [
      cell.cell,
      cell,
    ])
  );
  // The overlaid cell is named for the overlay itself.
  const overlayCell = byCell.get('dark');
  assert.equal(overlayCell.status, 'inconclusive');
  assert.match(overlayCell.reason, /a LogBox overlay painted this screen/);
  // The clean sibling is NOT blocked by the pair: had the overlay travelled as a
  // pair-wide reason, this cell would carry "the comparison already called this
  // pair inconclusive". It gets its own per-cell reason instead.
  const sibling = byCell.get('base');
  assert.equal(sibling.status, 'inconclusive');
  assert.doesNotMatch(sibling.reason, /comparison already called this pair inconclusive/);
  assert.match(sibling.reason, /not a PNG/);
});
