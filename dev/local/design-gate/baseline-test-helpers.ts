import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';

import {
  ProofManifestSchema,
  writeCaptureReceipt,
  type Preparation,
  type Revision,
} from './baseline';
import type { RunOutcome, SkippedTarget } from './capture';
import type { Finding } from './findings';
import type { ProbeDump } from './tree';

export const PRODUCT = 'apps/mobile/src/components/card.tsx';
export const INTENT = 'apps/mobile/src/app/+native-intent.tsx';
export const TARGET = {
  id: 'card',
  link: 'kiloapp:///design-proof-card',
  route: '/design-proof-card',
  screen: '(auth)/design-proof-card',
  readyTestID: 'card-ready',
  diagnostic: { component: PRODUCT, exportName: 'default', props: { title: 'Diagnostic data' } },
};
export const manifest = ProofManifestSchema.parse({ version: 1, targets: [TARGET] });

export const INLINE_INTENT =
  'export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }) {\n  return initial ? path : null;\n}\n';
export const FORMATTED_INTENT =
  'export function redirectSystemPath({\n  path,\n  initial,\n}: {\n  path: string;\n  initial: boolean;\n}): string | null {\n  return initial ? path : null;\n}\n';

export function syntheticRepo(t: TestContext, proofManifest = manifest, intent = INLINE_INTENT) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'design-proof-git-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  git('init');
  git('config', 'user.email', 'synthetic@example.invalid');
  git('config', 'user.name', 'Synthetic design proof');
  for (const [file, content] of [
    [INTENT, intent],
    [PRODUCT, 'export default function Card() { return "base product"; }\n'],
  ]) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    fs.writeFileSync(path.join(repo, file), content);
  }
  git('add', '.');
  git('commit', '-m', 'base product');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(
    path.join(repo, PRODUCT),
    'export default function Card() { return "head product"; }\n'
  );
  git('add', '.');
  git('commit', '-m', 'head product');
  const head = git('rev-parse', 'HEAD');
  const targets = path.join(root, 'targets.json');
  fs.writeFileSync(targets, JSON.stringify(proofManifest));
  const out = path.join(root, 'prepared');
  return { root, repo, git, base, head, targets, out };
}

export function probeDump(
  options: {
    route?: string;
    screen?: string;
    ready?: boolean;
    width?: number;
    nodes?: ProbeDump['nodes'];
  } = {}
): ProbeDump {
  return {
    version: 1,
    env: {
      platform: 'android',
      osVersion: '36',
      route: options.route ?? TARGET.route,
      screen: options.screen ?? TARGET.screen,
      window: { width: options.width ?? 400, height: 800 },
      pixelRatio: 1,
      fontScale: 1,
      colorScheme: 'light',
      isRTL: false,
      language: 'en',
      languagePreference: 'en',
      safeArea: { top: 0, left: 0, right: 0, bottom: 0 },
      tapTarget: { min: 48, touch: 48 },
    },
    nodes: options.nodes ?? [
      {
        parent: -1,
        tag: 'View',
        rect: [0, 0, 400, 800],
        testID: options.ready === false ? undefined : TARGET.readyTestID,
      },
    ],
  };
}

export function capture(
  preparation: Preparation,
  revision: Revision,
  dir: string,
  options: {
    target?: { id: string; link: string };
    route?: string;
    screen?: string;
    ready?: boolean;
    findings?: (Finding & { count?: number })[];
    width?: number;
    nodes?: ProbeDump['nodes'];
    skipped?: SkippedTarget[];
    /** Model a cell the runner applied but never started: no CellRun at all. */
    omitCell?: boolean;
    /**
     * A second matrix cell: its own dump bytes, so a per-cell block (a head
     * overlay) can be proven to leave this one comparable.
     */
    extraCell?: { id: string };
  } = {}
) {
  fs.mkdirSync(dir);
  const dump = probeDump(options);
  fs.writeFileSync(path.join(dir, 'screen.json'), JSON.stringify(dump));
  // Deliberately synthetic bytes: these tests exercise receipt binding, not visual claims.
  fs.writeFileSync(path.join(dir, 'screen.png'), 'synthetic-image');
  const extra = options.extraCell;
  if (extra !== undefined) {
    fs.mkdirSync(path.join(dir, extra.id), { recursive: true });
    fs.writeFileSync(path.join(dir, extra.id, 'screen.json'), JSON.stringify(probeDump(options)));
    fs.writeFileSync(path.join(dir, extra.id, 'screen.png'), 'synthetic-image-extra');
  }
  const screens = (prefix: string) => [
    {
      target: (options.target ?? TARGET).id,
      link: (options.target ?? TARGET).link,
      dump: `${prefix}screen.json`,
      screenshot: `${prefix}screen.png`,
      annotated: `${prefix}annotated.png`,
      env: dump.env,
    },
  ];
  const outcome: RunOutcome = {
    cells:
      options.omitCell === true
        ? []
        : [
            {
              id: 'base',
              config: {
                id: 'base',
                dark: false,
                rtl: false,
                compact: false,
                landscape: false,
                fontMax: false,
              },
              screens: screens(''),
            },
            ...(extra === undefined
              ? []
              : [
                  {
                    id: extra.id,
                    config: {
                      id: 'base',
                      dark: true,
                      rtl: false,
                      compact: false,
                      landscape: false,
                      fontMax: false,
                    },
                    screens: screens(`${extra.id}/`),
                  },
                ]),
          ],
    findings: options.findings ?? [],
    skipped: options.skipped ?? [],
  };
  // The artifact shape `writeArtifacts` writes: skips under `run`, and the same
  // omission of per-screen env.
  fs.writeFileSync(
    path.join(dir, 'findings.json'),
    JSON.stringify({
      version: 1,
      run: { skipped: outcome.skipped },
      cells: outcome.cells.map(cell => ({
        ...cell,
        screens: cell.screens.map(({ env: _env, ...screen }) => screen),
      })),
      findings: outcome.findings,
    })
  );
  writeCaptureReceipt(preparation, revision, outcome, dir);
  return outcome;
}

export const error: Finding = {
  rule: 'clipped',
  severity: 'error',
  cell: 'base',
  target: TARGET.id,
  element: { index: 0, path: 'Card/Text', tag: 'Text', rect: [0, 0, 10, 10] },
  measured: 10,
  expected: '0',
  unit: 'dp',
  message: 'Synthetic clipped text',
};

/** The finding the dev-overlay rule writes for a LogBox error over a screen. */
export function logBoxOverlay(text: string): Finding {
  return {
    rule: 'dev-overlay',
    severity: 'error',
    cell: 'base',
    target: TARGET.id,
    element: {
      index: 0,
      path: 'testID:logbox_notification_message_text',
      tag: 'Paragraph',
      testID: 'logbox_notification_message_text',
      text,
      rect: [60.95, 830.48, 303.62, 22.86],
    },
    measured: 22.86,
    expected: 'no LogBox toast painted over the screen',
    unit: 'dp',
    message: `LogBox painted "${text}" over this screen`,
  };
}

/** A readiness run for one captured dump, without a full preparation. */
export function readinessRun(
  t: TestContext,
  target: { id: string; link: string },
  dump: ProbeDump
) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'design-gate-ready-'));
  t.after(() => fs.rmSync(out, { recursive: true, force: true }));
  fs.writeFileSync(path.join(out, 'screen.json'), JSON.stringify(dump));
  return {
    out,
    outcome: {
      cells: [
        {
          id: 'base',
          screens: [{ target: target.id, link: target.link, dump: 'screen.json' }],
        },
      ],
      findings: [],
    },
  };
}

export const UNMARKED = {
  id: 'profile',
  link: 'kiloapp:///profile',
  route: '/profile',
  screen: '(app)/(tabs)/profile',
};
export const unmarkedManifest = ProofManifestSchema.parse({ version: 1, targets: [UNMARKED] });

// Two thousand nodes of real text are what a busy screen serializes to; the
// document bound exists for the manifest and the receipt, not for a measurement.
export const BIG_TEXT = 'x'.repeat(1_200_000);

export function bigDump(): ProbeDump {
  return probeDump({
    nodes: [
      { parent: -1, tag: 'View', rect: [0, 0, 400, 800], testID: TARGET.readyTestID },
      { parent: 0, tag: 'Text', rect: [0, 0, 400, 20], text: BIG_TEXT },
    ],
  });
}
