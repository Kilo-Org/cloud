// Cross-platform parity: the four app actions behave the same on iOS and on
// Android, and the capability each platform actually has.
//
// The two platform suites (`ios-app-intents.test.ts`,
// `android-app-actions.test.ts`) each hold their own tree against the JS
// contract (`src/lib/app-actions/app-action-contract.ts`); neither compares
// the two platforms, and the owner's amendment makes the parity itself the
// requirement — the behaviour the user sees must match. This suite reads both
// native trees in one place and compares them, so the pull request can cite
// it for what each platform actually built.
//
// Like the other native-module suites, this one runs in node and reads the
// sources the app ships; nothing here proves a device.

import { describe, expect, it } from 'vitest';

import {
  APP_ACTION_CANCELLED_CODE,
  APP_ACTION_IDS,
  APP_ACTION_RESULT_FIELDS,
  APP_ACTION_SLUGS,
  type AppActionId,
} from '../../src/lib/app-actions/app-action-contract';
import { readSource, sorted, swiftBlock } from './action-contract.test-helpers';

const IOS_DIRECTORY = './ios/';
const APP_INTENTS_DIRECTORY = './ios/AppIntents/';
const ANDROID_MAIN = './android/src/main/';
const ANDROID_KOTLIN = `${ANDROID_MAIN}java/expo/modules/kiloappactions/`;

const intentsSource = readSource(`${APP_INTENTS_DIRECTORY}KiloAppIntents.swift`);
const bridgeSource = readSource(`${IOS_DIRECTORY}KiloAppActionBridge.swift`);
const iosModuleSource = readSource(`${IOS_DIRECTORY}KiloAppActionsModule.swift`);
const manifestSource = readSource(`${ANDROID_MAIN}AndroidManifest.xml`);
const androidModuleSource = readSource(`${ANDROID_KOTLIN}KiloAppActionsModule.kt`);
const activitySource = readSource(`${ANDROID_KOTLIN}KiloActionActivity.kt`);
const shortcutsXml = readSource(`${ANDROID_MAIN}res/xml/shortcuts.xml`);

/** One native source file, with the name failure messages cite. */
type NamedSource = readonly [file: string, source: string];

const IOS_SOURCES: readonly NamedSource[] = [
  ['KiloAppIntents.swift', intentsSource],
  ['KiloAppActionBridge.swift', bridgeSource],
  ['KiloAppActionsModule.swift', iosModuleSource],
  ['KiloSessionEntity.swift', readSource(`${APP_INTENTS_DIRECTORY}KiloSessionEntity.swift`)],
  ['KiloSessionCatalog.swift', readSource(`${IOS_DIRECTORY}KiloSessionCatalog.swift`)],
  ['KiloVisibleSession.swift', readSource(`${APP_INTENTS_DIRECTORY}KiloVisibleSession.swift`)],
];

const ANDROID_SOURCES: readonly NamedSource[] = [
  ['AndroidManifest.xml', manifestSource],
  ['KiloAppActionsModule.kt', androidModuleSource],
  ['KiloActionActivity.kt', activitySource],
  ['shortcuts.xml', shortcutsXml],
];

const BOTH_TREES: readonly NamedSource[] = [...IOS_SOURCES, ...ANDROID_SOURCES];

const CONTRACT_SLUGS: string[] = APP_ACTION_IDS.map(id => APP_ACTION_SLUGS[id]);

/** A `kiloapp:///actions/<slug>…` literal, with the slug it names. */
const ACTION_URL = /kiloapp:\/\/\/actions\/([a-z][a-z-]*)[^\s"'<>`)\]]*/g;

/** Every action URL literal a platform's sources carry, named by file. */
function actionLiterals(sources: readonly NamedSource[]): {
  file: string;
  literal: string;
  slug: string;
}[] {
  return sources.flatMap(([file, source]) =>
    [...source.matchAll(ACTION_URL)].map(match => ({
      file,
      literal: match[0],
      slug: match[1] ?? '',
    }))
  );
}

/** The contract slug of a payload `action` spelling — an id or a slug. */
function slugOfSpelling(value: string): string | null {
  for (const id of APP_ACTION_IDS) {
    if (id === value) {
      return APP_ACTION_SLUGS[id];
    }
  }
  return CONTRACT_SLUGS.includes(value) ? value : null;
}

/**
 * The action slugs one tree declares, in whatever spelling the platform uses:
 * the `kiloapp:///actions/<slug>` targets, the payload `action` values the
 * entry points send (iOS names the id `StartAgent` for the bridge, Android
 * names the slug in its `SLUG_BY_ACTION` table), and Android's slug table
 * itself.
 */
function declaredSlugs(sources: readonly NamedSource[]): string[] {
  const slugs = new Set<string>();
  for (const { slug } of actionLiterals(sources)) {
    slugs.add(slug);
  }
  for (const [, source] of sources) {
    for (const [, value] of source.matchAll(/"action"\s*:\s*"([A-Za-z-]+)"/g)) {
      const slug = slugOfSpelling(value ?? '');
      if (slug !== null) {
        slugs.add(slug);
      }
    }
    for (const pair of source.matchAll(/(ACTION_[A-Z_]+) to "([a-z][a-z-]*)"/g)) {
      slugs.add(pair[2] ?? '');
    }
  }
  return [...slugs];
}

/** The body of `struct <name>: … { … }`, braces balanced. */
function swiftStruct(name: string): string {
  return swiftBlock(intentsSource, `struct ${name}:`);
}

const iosLiterals = actionLiterals(IOS_SOURCES);
const androidLiterals = actionLiterals(ANDROID_SOURCES);

describe('the same four actions on both platforms', () => {
  it('carries, taken together, exactly the contract slugs', () => {
    // Neither platform may add a fifth: the slugs of every
    // `kiloapp:///actions/…` literal in the two trees, taken together, are
    // exactly `APP_ACTION_SLUGS`.
    const union = new Set([...iosLiterals, ...androidLiterals].map(({ slug }) => slug));
    expect(sorted([...union])).toEqual(sorted(CONTRACT_SLUGS));
  });

  it('contributes all four actions from each tree, in its own spelling', () => {
    // Neither platform may ship a subset. iOS runs `StartAgent` through the
    // bridge payload (`"action": "StartAgent"` — the id form the contract
    // parses) and the open actions through their URL targets; Android
    // declares the slug of every entry point in its `SLUG_BY_ACTION` table
    // and its URL dialect.
    expect(sorted(declaredSlugs(IOS_SOURCES)), 'the iOS tree').toEqual(sorted(CONTRACT_SLUGS));
    expect(sorted(declaredSlugs(ANDROID_SOURCES)), 'the Android tree').toEqual(
      sorted(CONTRACT_SLUGS)
    );
  });
});

describe('one code path on both platforms', () => {
  it('reimplements no action in either native source', () => {
    // No tRPC procedure, no session-create call, no route resolver: the
    // native side only translates its entry point into the contract payload
    // the shared dispatcher runs.
    for (const [file, source] of BOTH_TREES) {
      expect(source, `${file} must not call tRPC`).not.toMatch(/\btrpc\b/i);
      expect(source, `${file} must not create a session itself`).not.toContain(
        'prepareAgentSession'
      );
      expect(source, `${file} must not resolve a session route itself`).not.toContain(
        'getAgentSessionPath'
      );
      expect(source, `${file} must not resolve a review route itself`).not.toContain(
        'providerPrRoutePath'
      );
    }
  });
});

describe('the same payload and result surface', () => {
  /** The contract's request fields per action (`AppActionRequest`, s1). */
  const REQUEST_FIELDS: Record<AppActionId, readonly string[]> = {
    StartAgent: ['action', 'prompt', 'repository', 'sessionId'],
    OpenNeedsInput: ['action'],
    OpenSession: ['action', 'sessionId'],
    OpenPullRequest: ['action', 'pullRequest'],
  };
  const ALL_FIELDS = sorted([...new Set(Object.values(REQUEST_FIELDS).flat())]);

  it('builds the JSON keys of the action it handles on iOS', () => {
    // The one native payload iOS builds is `StartAgent`'s, through the bridge.
    const body = swiftStruct('StartAgentIntent');
    const keys = new Set<string>();
    for (const [, key] of body.matchAll(/"(\w+)":/g)) {
      keys.add(key ?? '');
    }
    for (const [, key] of body.matchAll(/payload\["(\w+)"\]/g)) {
      keys.add(key ?? '');
    }
    expect(sorted([...keys])).toEqual(sorted(REQUEST_FIELDS.StartAgent));
  });

  it('builds the JSON keys of the contract fields on Android', () => {
    // One payload builder serves all four entry points: `action`, plus every
    // contract field the intent carries.
    const keys = new Set<string>();
    for (const [, key] of activitySource.matchAll(/\.put\("(\w+)"/g)) {
      keys.add(key ?? '');
    }
    for (const [, key] of activitySource.matchAll(/"(\w+)" to EXTRA_[A-Z_]+/g)) {
      keys.add(key ?? '');
    }
    expect(sorted([...keys])).toEqual(ALL_FIELDS);
  });

  it('carries the awaited result back to the caller on the intent surface', () => {
    // iOS: the App Intent's perform returns the bridge's answer — the session
    // id a StartAgent run created on success — and a refusal throws with the
    // pipeline's message for Shortcuts to show.
    expect(bridgeSource).toContain(
      'func perform(payload: [String: String]) async throws -> String'
    );
    expect(bridgeSource, 'the session id on success').toContain('return sessionId');
    expect(bridgeSource, 'the JS message on failure').toContain('nonBlank(decoded.message)');
    expect(swiftStruct('StartAgentIntent')).toContain(
      '.result(value: try await KiloAppActionBridge.shared.perform(payload: payload))'
    );
    // Android: the exported entry point hands the request to the dispatcher
    // and keeps no result channel at all. The app is the surface that shows
    // what the action produced.
    expect(activitySource).not.toContain('setResult(');
    expect(activitySource).not.toContain('EXTRA_RESULT');
    expect(androidModuleSource).not.toContain('completeAppAction');
  });
});

describe('the iOS result contract', () => {
  const contractBlock = swiftBlock(bridgeSource, 'enum Contract {');

  it('reads exactly the JS result fields and cancellation code', () => {
    const fieldsMatch = /static let resultFields = \[([^\]]*)\]/.exec(contractBlock);
    expect(fieldsMatch, 'the Contract table lists the result fields').not.toBeNull();
    const fieldNames = (fieldsMatch?.[1] ?? '').split(',').map(name => name.trim());
    expect(fieldNames).toEqual([...APP_ACTION_RESULT_FIELDS]);
    const swiftFields = APP_ACTION_RESULT_FIELDS.map(field => {
      const match = new RegExp(`static let ${field} = "([^"]+)"`).exec(contractBlock);
      expect(match, `the Contract table defines ${field}`).not.toBeNull();
      return match?.[1] ?? '';
    });
    expect(swiftFields).toEqual(APP_ACTION_RESULT_FIELDS);
    expect(contractBlock).toContain(`static let cancelledCode = "${APP_ACTION_CANCELLED_CODE}"`);
  });

  it('keeps raw field names and the cancellation code out of the rest of the bridge', () => {
    const withoutContract = bridgeSource.replace(contractBlock, '');
    for (const field of APP_ACTION_RESULT_FIELDS) {
      expect(withoutContract, `${field} must be read through Contract, not hardcoded`).not.toMatch(
        new RegExp(`"${field}"`)
      );
    }
    expect(
      withoutContract,
      'the cancellation code must be read through Contract, not hardcoded'
    ).not.toContain(`"${APP_ACTION_CANCELLED_CODE}"`);
  });

  it('classifies the answer into an explicit Outcome enum', () => {
    const outcomeBlock = swiftBlock(bridgeSource, 'enum Outcome {');
    for (const outcomeCase of ['session(', 'message(', 'cancelled(', 'refused(']) {
      expect(outcomeBlock).toContain(`case ${outcomeCase}`);
    }
    expect(bridgeSource).toContain('switch resolvedOutcome {');
  });
});

describe('the mechanism each platform has', () => {
  it('declares the Shortcuts-app gallery exactly once and only on iOS', () => {
    // The statement the pull request must carry, as an assertion: the
    // AppShortcutsProvider — the Shortcuts-app gallery — is iOS's mechanism
    // and exists exactly once; Android has none, because Android has no
    // Shortcuts-app gallery. Android's surface is the exported entry points
    // plus the App Actions declarations, which surface through the Assistant
    // and the launcher and additionally need the Play Console capability
    // configuration.
    const declared = BOTH_TREES.flatMap(([file, source]) =>
      [...source.matchAll(/AppShortcutsProvider/g)].map(() => file)
    );
    expect(
      declared,
      'Android has no Shortcuts-app gallery: its surface is the exported entry points plus the App Actions declarations, which surface through the Assistant and the launcher and additionally need the Play Console capability configuration — so the AppShortcutsProvider exists exactly once, in the iOS tree'
    ).toEqual(['KiloAppIntents.swift']);
  });
});
