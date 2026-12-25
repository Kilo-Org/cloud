import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  hasSectionHeading,
  insertSection,
  isVersionBumpCommit,
  notesRetryBaseMs,
  notesRetryDelayMs,
  parseConfigVersion,
  sectionHeading,
  versionPauseMs,
} from './kilo-app-release-notes.mjs';

import {
  DETERMINISTIC_BODY,
  NOTES,
  REWRITE_HISTORY,
  cleanup,
  commit,
  completion,
  fakeGateway,
  git,
  initRepo,
  ipaFixture,
  plistWith,
  pushBumpBranch,
  reply,
  replyStatus,
  rewriteRepo,
  runScript,
  runScriptAsync,
  tempDir,
  writeFixture,
} from './kilo-app-release.test-helpers.mjs';
test('body retries while the gateway sheds load and then writes the curated answer', async () => {
  const dir = rewriteRepo('kilo-notes-503-');
  let calls = 0;
  const gateway = await fakeGateway(response => {
    calls += 1;
    if (calls === 1) {
      replyStatus(response, 503);
      return;
    }
    reply(
      response,
      completion({
        new: ['Keep the composer visible while you read older messages'],
        changes: [],
        areas: ['chat'],
      })
    );
  });
  try {
    const result = await runScriptAsync(NOTES, ['body', '--from', 'base'], {
      cwd: dir,
      env: {
        KILO_CHANGELOG_API_KEY: 'test-key',
        KILO_CHANGELOG_BASE_URL: gateway.baseUrl,
        KILO_CHANGELOG_RETRY_BASE_MS: '1',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(gateway.requests.length, 2, 'one retry after the 503');
    assert.match(result.stderr, /answered HTTP 503; retrying in \d+ms \(retry 1 of 3\)/);
    assert.match(result.stdout, /^- Keep the composer visible while you read older messages$/m);
  } finally {
    await gateway.close();
    cleanup(dir);
  }
});

test('the retry base defaults to 5 s unless it is a number', () => {
  assert.equal(notesRetryBaseMs(''), 5000, 'a blank override is unset');
  assert.equal(notesRetryBaseMs('   '), 5000);
  assert.equal(notesRetryBaseMs('not-a-number'), 5000);
  assert.equal(notesRetryBaseMs('-1'), 5000);
  assert.equal(notesRetryBaseMs('1'), 1);
  assert.equal(notesRetryBaseMs('0'), 0);
});

test('body honors a short Retry-After before retrying', async () => {
  const dir = rewriteRepo('kilo-notes-429-after-');
  let calls = 0;
  const gateway = await fakeGateway(response => {
    calls += 1;
    if (calls === 1) {
      replyStatus(response, 429, { 'retry-after': '0.2' });
      return;
    }
    reply(
      response,
      completion({ new: ['Keep the composer visible while you read older messages'], changes: [] })
    );
  });
  try {
    const started = Date.now();
    const result = await runScriptAsync(NOTES, ['body', '--from', 'base'], {
      cwd: dir,
      env: {
        KILO_CHANGELOG_API_KEY: 'test-key',
        KILO_CHANGELOG_BASE_URL: gateway.baseUrl,
        KILO_CHANGELOG_RETRY_BASE_MS: '1',
      },
    });
    const elapsed = Date.now() - started;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(gateway.requests.length, 2);
    assert.match(result.stderr, /retrying in 200ms/);
    assert.ok(elapsed >= 190, `the header's wait must be observed, took ${elapsed}ms`);
  } finally {
    await gateway.close();
    cleanup(dir);
  }
});

test('a retry wait takes Retry-After but never more than 30 s', () => {
  assert.equal(notesRetryDelayMs(1, '2'), 2000);
  assert.equal(notesRetryDelayMs(1, '3600'), 30_000, 'a header over the cap is clamped');
  const inFive = new Date(Date.now() + 5000).toUTCString();
  const dated = notesRetryDelayMs(1, inFive);
  assert.ok(dated > 3000 && dated <= 5000, `an HTTP date is honored, got ${dated}`);
  // Without the header the wait doubles from the injected base, with jitter.
  assert.ok(notesRetryDelayMs(1, null, 1) >= 1 && notesRetryDelayMs(1, null, 1) <= 2);
  assert.ok(notesRetryDelayMs(3, null, 1) >= 4 && notesRetryDelayMs(3, null, 1) <= 5);
  const unreadable = notesRetryDelayMs(1, 'not-a-date', 100);
  assert.ok(
    unreadable >= 100 && unreadable <= 125,
    `an unreadable header backs off, got ${unreadable}`
  );
});

test('body does not retry a gateway error that is not rate limiting', async () => {
  const dir = rewriteRepo('kilo-notes-500-');
  const gateway = await fakeGateway(response => replyStatus(response, 500));
  try {
    const result = await runScriptAsync(NOTES, ['body', '--from', 'base'], {
      cwd: dir,
      env: {
        KILO_CHANGELOG_API_KEY: 'test-key',
        KILO_CHANGELOG_BASE_URL: gateway.baseUrl,
        KILO_CHANGELOG_RETRY_BASE_MS: '1',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, DETERMINISTIC_BODY);
    assert.equal(gateway.requests.length, 1, 'a 500 is not retried');
    assert.match(result.stderr, /answered HTTP 500/);
    assert.doesNotMatch(result.stderr, /retrying in/);
  } finally {
    await gateway.close();
    cleanup(dir);
  }
});

test('the version pause defaults to 3 s and reads its override', () => {
  assert.equal(versionPauseMs(''), 3000);
  assert.equal(versionPauseMs('not-a-number'), 3000);
  assert.equal(versionPauseMs('0'), 0);
  assert.equal(versionPauseMs('750'), 750);
});

test('body writes the deterministic block without calling the gateway when the key is unset', async () => {
  const dir = rewriteRepo('kilo-notes-nokey-');
  const gateway = await fakeGateway(response => reply(response, completion({ new: [] })));
  try {
    const result = runScript(NOTES, ['body', '--from', 'base'], {
      cwd: dir,
      env: { KILO_CHANGELOG_BASE_URL: gateway.baseUrl },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, DETERMINISTIC_BODY);
    assert.match(result.stderr, /KILO_CHANGELOG_API_KEY is not set/);
    assert.equal(gateway.requests.length, 0, 'no key means no call');
  } finally {
    await gateway.close();
    cleanup(dir);
  }
});

const HISTORY_CHANGELOG = `# Kilo App Changelog

Newest first: one section per store build.

## 1.0.15 (build 710 iOS, 711 Android)

- feat(auth): link same-email sign-ins ([#10334](https://github.com/Kilo-Org/cloud/pull/10334))

## 1.0.15 (build 703 iOS, 704 Android)

- fix(chat): steady the toolbar ([#101](https://github.com/Kilo-Org/cloud/pull/101))

## 1.0.14 (build 700 iOS, 701 Android)

- feat(chat): keep the composer visible ([#99](https://github.com/Kilo-Org/cloud/pull/99))
`;

/** The history rewrite's canned answers, chosen by the subject in the prompt. */
function historyAnswer(request) {
  const prompt = request.body.messages[request.body.messages.length - 1].content;
  if (prompt.includes('link same-email sign-ins')) {
    return {
      new: ['Sign in once and stay signed in'],
      changes: [],
      areas: ['chat'],
    };
  }
  return {
    new: ['Keep the composer visible while you read older messages'],
    changes: [],
    areas: [],
  };
}

test('the history rewrite curates every shipped version and is idempotent', async () => {
  const dir = initRepo('kilo-notes-history-');
  const changelog = writeFixture(dir, 'apps/mobile/CHANGELOG.md', HISTORY_CHANGELOG);
  const gateway = await fakeGateway((response, request) =>
    reply(response, completion(historyAnswer(request)))
  );
  try {
    const env = {
      KILO_CHANGELOG_API_KEY: 'test-key',
      KILO_CHANGELOG_BASE_URL: gateway.baseUrl,
    };
    const result = await runScriptAsync(REWRITE_HISTORY, [], { cwd: dir, env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /curated 2 version\(s\)/);
    const written = readFileSync(changelog, 'utf8');
    assert.equal(
      written,
      `# Kilo App Changelog

Newest first: one section per store build.

## 1.0.15 (build 710 iOS, 711 Android)

### New

- Sign in once and stay signed in

### Fixes

- areas: chat

## 1.0.15 (build 703 iOS, 704 Android)

_Its notes are on the newest 1.0.15 section above._

## 1.0.14 (build 700 iOS, 701 Android)

### New

- Keep the composer visible while you read older messages
`
    );
    const second = await runScriptAsync(REWRITE_HISTORY, [], { cwd: dir, env });
    assert.equal(second.status, 0, second.stderr);
    assert.equal(gateway.requests.length, 2, 'a curated file is not sent again');
    assert.equal(readFileSync(changelog, 'utf8'), written, 'a second run changes nothing');
  } finally {
    await gateway.close();
    cleanup(dir);
  }
});

test('the history rewrite pauses between versions', async () => {
  const dir = initRepo('kilo-notes-history-pause-');
  writeFixture(dir, 'apps/mobile/CHANGELOG.md', HISTORY_CHANGELOG);
  const gateway = await fakeGateway((response, request) =>
    reply(response, completion(historyAnswer(request)))
  );
  try {
    const result = await runScriptAsync(REWRITE_HISTORY, [], {
      cwd: dir,
      env: {
        KILO_CHANGELOG_API_KEY: 'test-key',
        KILO_CHANGELOG_BASE_URL: gateway.baseUrl,
        KILO_CHANGELOG_VERSION_PAUSE_MS: '300',
      },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(gateway.requests.length, 2);
    const gap = gateway.requests[1].at - gateway.requests[0].at;
    assert.ok(gap >= 250, `the second version waits for the pause, got ${gap}ms`);
  } finally {
    await gateway.close();
    cleanup(dir);
  }
});

test('the history rewrite lands a partial success and names the versions it left', async () => {
  const dir = initRepo('kilo-notes-history-partial-');
  const changelog = writeFixture(dir, 'apps/mobile/CHANGELOG.md', HISTORY_CHANGELOG);
  const gateway = await fakeGateway((response, request) => {
    const prompt = request.body.messages[request.body.messages.length - 1].content;
    if (prompt.includes('link same-email sign-ins')) {
      reply(response, completion(historyAnswer(request)));
      return;
    }
    reply(response, { choices: [{ message: { content: 'not json' } }] });
  });
  try {
    const result = await runScriptAsync(REWRITE_HISTORY, [], {
      cwd: dir,
      env: { KILO_CHANGELOG_API_KEY: 'test-key', KILO_CHANGELOG_BASE_URL: gateway.baseUrl },
    });
    assert.equal(result.status, 3, 'a partial rewrite is not a failed run');
    assert.match(result.stdout, /curated 1 version\(s\)/);
    assert.match(result.stderr, /1\.0\.14: .*invalid JSON/);
    assert.match(result.stderr, /still need the rewrite: 1\.0\.14$/m);
    assert.equal(
      readFileSync(changelog, 'utf8'),
      `# Kilo App Changelog

Newest first: one section per store build.

## 1.0.15 (build 710 iOS, 711 Android)

### New

- Sign in once and stay signed in

### Fixes

- areas: chat

## 1.0.15 (build 703 iOS, 704 Android)

_Its notes are on the newest 1.0.15 section above._

## 1.0.14 (build 700 iOS, 701 Android)

- feat(chat): keep the composer visible ([#99](https://github.com/Kilo-Org/cloud/pull/99))
`
    );
  } finally {
    await gateway.close();
    cleanup(dir);
  }
});

test('the history rewrite leaves a version it could not curate and exits 1', async () => {
  const dir = initRepo('kilo-notes-history-fail-');
  const changelog = writeFixture(dir, 'apps/mobile/CHANGELOG.md', HISTORY_CHANGELOG);
  const gateway = await fakeGateway(response =>
    reply(response, { choices: [{ message: { content: 'not json' } }] })
  );
  try {
    const result = await runScriptAsync(REWRITE_HISTORY, [], {
      cwd: dir,
      env: { KILO_CHANGELOG_API_KEY: 'test-key', KILO_CHANGELOG_BASE_URL: gateway.baseUrl },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /1\.0\.15: .*invalid JSON/);
    assert.match(result.stderr, /still need the rewrite: 1\.0\.15, 1\.0\.14/);
    assert.equal(
      readFileSync(changelog, 'utf8'),
      HISTORY_CHANGELOG,
      'a failed version is untouched'
    );
  } finally {
    await gateway.close();
    cleanup(dir);
  }
});

test('the history rewrite requires the gateway key', () => {
  const dir = initRepo('kilo-notes-history-nokey-');
  try {
    const result = runScript(REWRITE_HISTORY, [], { cwd: dir });
    assert.equal(result.status, 2);
    assert.match(result.stderr, /KILO_CHANGELOG_API_KEY is required/);
  } finally {
    cleanup(dir);
  }
});

test('sectionHeading names one build or two', () => {
  assert.equal(sectionHeading('1.0.12', '42', '42'), '## 1.0.12 (build 42)');
  assert.equal(sectionHeading('1.0.12', '42', ''), '## 1.0.12 (build 42)');
  assert.equal(sectionHeading('1.0.12', '42', undefined), '## 1.0.12 (build 42)');
  assert.equal(sectionHeading('1.0.12', '42', '43'), '## 1.0.12 (build 42 iOS, 43 Android)');
});

test('parseConfigVersion and isVersionBumpCommit follow the workflow contracts', () => {
  assert.equal(parseConfigVersion("const c = {\n  version: '1.0.12',\n};\n"), '1.0.12');
  assert.equal(parseConfigVersion('no version here'), null);
  assert.equal(
    isVersionBumpCommit(
      ['apps/mobile/app.config.ts'],
      "-  version: '1.0.11',\n+  version: '1.0.12',\n"
    ),
    true
  );
  assert.equal(
    isVersionBumpCommit(['apps/mobile/app.config.ts'], "+  version: '1.0.12',\n+  extra: true,\n"),
    false
  );
  assert.equal(isVersionBumpCommit(['apps/mobile/src/a.ts'], "+  version: '1.0.12',\n"), false);
  assert.equal(
    isVersionBumpCommit(
      ['apps/mobile/app.config.ts', 'apps/mobile/CHANGELOG.md'],
      "-  version: '1.0.11',\n+  version: '1.0.12',\n"
    ),
    true
  );
  assert.equal(
    isVersionBumpCommit(
      ['apps/mobile/app.config.ts', 'apps/mobile/CHANGELOG.md', 'apps/mobile/src/a.ts'],
      "-  version: '1.0.11',\n+  version: '1.0.12',\n"
    ),
    false
  );
  // Reject extra properties, expressions, comments, or non-version lines riding on the version line.
  for (const badDiff of [
    "-  version: '1.0.11',\n+  version: '1.0.12', extra: true,\n",
    "-  version: '1.0.11',\n+  version: '1.0.12', // injected\n",
    "-  version: '1.0.11',\n+  version: '1.0.12' + evil(),\n",
    "-  version: '1.0.11',\n+  version: 'not-a-semver',\n",
    "-  version: '1.0.11',\n+  version: '1.0.12',\n++evil()\n",
    "@@ -1 +1,2 @@\n-  version: '1.0.11',\n+  version: '1.0.12',\n+++ evil()\n",
    '',
    "+  version: '1.0.12',\n",
    "-  version: '1.0.11',\n",
  ]) {
    assert.equal(
      isVersionBumpCommit(['apps/mobile/app.config.ts'], badDiff),
      false,
      `must reject tampered app.config.ts diff: ${JSON.stringify(badDiff)}`
    );
  }
});

test('body drops the squashed version-bump merge that carries the changelog', () => {
  const dir = initRepo('kilo-notes-bump-merge-');
  try {
    commit(
      dir,
      {
        'apps/mobile/app.config.ts': "  version: '1.0.12',\n",
        'apps/mobile/CHANGELOG.md':
          '# Kilo App Changelog\n\n## 1.0.11 (build 56)\n\n- old (#90)\n\n',
      },
      'chore(kilo-app): bump version to 1.0.12 (#6999)'
    );
    git(dir, ['tag', 'base']);
    commit(
      dir,
      {
        'apps/mobile/app.config.ts': "  version: '1.0.13',\n",
        'apps/mobile/CHANGELOG.md':
          '# Kilo App Changelog\n\n## 1.0.12 (build 57)\n\n- old (#90)\n\n## 1.0.11 (build 56)\n\n- old (#90)\n\n',
      },
      'chore(kilo-app): bump version to 1.0.13 (#7000)'
    );
    const bumpMerge = git(dir, ['rev-parse', 'HEAD']).trim();
    commit(dir, { 'apps/mobile/src/next.ts': 'next\n' }, 'fix(mobile): a real fix (#7002)');

    const result = runScript(NOTES, ['body', '--from', 'base'], { cwd: dir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, ['### Fixes', '', '- areas: app', ''].join('\n'));

    const onlyBump = runScript(NOTES, ['body', '--from', 'base', '--to', bumpMerge], { cwd: dir });
    assert.equal(onlyBump.status, 0, onlyBump.stderr);
    assert.equal(onlyBump.stdout, '- No user-visible changes since the previous build.\n');
  } finally {
    cleanup(dir);
  }
});

test('insertSection keeps every older line and hasSectionHeading detects a duplicate', () => {
  const older = '# Kilo App Changelog\n\nprose\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n';
  const section = '## 1.0.12 (build 42)\n\n- new (#91)\n\n';
  const inserted = insertSection(older, section);
  assert.equal(
    inserted,
    '# Kilo App Changelog\n\nprose\n\n## 1.0.12 (build 42)\n\n- new (#91)\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n'
  );
  for (const line of older.split('\n')) {
    assert.ok(inserted.split('\n').includes(line), `lost older line: ${line}`);
  }
  assert.equal(hasSectionHeading(inserted, '## 1.0.12 (build 42)'), true);
  assert.equal(hasSectionHeading(inserted, '## 1.0.13 (build 43)'), false);
});

test('write inserts above the newest section and is a no-op on a duplicate heading', () => {
  const dir = initRepo('kilo-notes-write-');
  try {
    const changelog = writeFixture(
      dir,
      'apps/mobile/CHANGELOG.md',
      '# Kilo App Changelog\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n'
    );
    writeFixture(dir, 'notes.md', '- new (#91)\n- another (#92)\n');
    const first = runScript(
      NOTES,
      ['write', '--version', '1.0.12', '--ios-build', '42', '--body-file', 'notes.md'],
      { cwd: dir }
    );
    assert.equal(first.status, 0, first.stderr);
    const content = readFileSync(changelog, 'utf8');
    assert.equal(
      content,
      '# Kilo App Changelog\n\n## 1.0.12 (build 42)\n\n- new (#91)\n- another (#92)\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n'
    );

    const second = runScript(
      NOTES,
      ['write', '--version', '1.0.12', '--ios-build', '42', '--body-file', 'notes.md'],
      { cwd: dir }
    );
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /changelog: ## 1\.0\.12 \(build 42\) already present/);
    assert.equal(readFileSync(changelog, 'utf8'), content);
  } finally {
    cleanup(dir);
  }
});

test('write --print-only prints the section and touches no file', () => {
  const dir = initRepo('kilo-notes-print-');
  try {
    writeFixture(dir, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.12',
        '--ios-build',
        '42',
        '--android-build',
        '43',
        '--body-file',
        'notes.md',
        '--print-only',
      ],
      { cwd: dir }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, '## 1.0.12 (build 42 iOS, 43 Android)\n\n- new (#91)\n\n');
    assert.equal(existsSync(join(dir, 'apps/mobile/CHANGELOG.md')), false);
  } finally {
    cleanup(dir);
  }
});

test('identity reads the IPA Info.plist and the Android build number', () => {
  const dir = initRepo('kilo-notes-identity-');
  try {
    writeFixture(dir, 'app.config.ts', "const config = {\n  version: '1.0.12',\n};\n");
    ipaFixture(dir, plistWith({ bundleVersion: '42', shortVersion: '1.0.12' }));
    writeFixture(
      dir,
      'build.json',
      JSON.stringify([{ platform: 'ANDROID', metadata: { appBuildVersion: '43' } }])
    );
    const result = runScript(
      NOTES,
      ['identity', '--config', 'app.config.ts', '--ipa', 'app.ipa', '--build-json', 'build.json'],
      { cwd: dir }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^version=1\.0\.12$/m);
    assert.match(result.stdout, /^ios_build=42$/m);
    assert.match(result.stdout, /^android_build=43$/m);
  } finally {
    cleanup(dir);
  }
});

test('identity exits 1 when the IPA version disagrees with the config', () => {
  const dir = initRepo('kilo-notes-mismatch-');
  try {
    writeFixture(dir, 'app.config.ts', "const config = {\n  version: '1.0.12',\n};\n");
    ipaFixture(dir, plistWith({ bundleVersion: '42', shortVersion: '1.0.99' }));
    const result = runScript(NOTES, ['identity', '--config', 'app.config.ts', '--ipa', 'app.ipa'], {
      cwd: dir,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /1\.0\.99/);
  } finally {
    cleanup(dir);
  }
});

test('identity exits 1 when the IPA has no CFBundleVersion', () => {
  const dir = initRepo('kilo-notes-nobuild-');
  try {
    writeFixture(dir, 'app.config.ts', "const config = {\n  version: '1.0.12',\n};\n");
    ipaFixture(dir, plistWith({ shortVersion: '1.0.12' }));
    const result = runScript(NOTES, ['identity', '--config', 'app.config.ts', '--ipa', 'app.ipa'], {
      cwd: dir,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /CFBundleVersion/);
  } finally {
    cleanup(dir);
  }
});

test('identity exits 1 when the IPA cannot be read', () => {
  const dir = initRepo('kilo-notes-noipa-');
  try {
    writeFixture(dir, 'app.config.ts', "const config = {\n  version: '1.0.12',\n};\n");
    const result = runScript(
      NOTES,
      ['identity', '--config', 'app.config.ts', '--ipa', 'missing.ipa'],
      { cwd: dir }
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /cannot read --ipa/);
  } finally {
    cleanup(dir);
  }
});

// build.json is the only source of the Android build number, so an unreadable,
// partial or versionless one is an identity error: the run must fail before the
// submission instead of labelling the Android store build `unknown`.
test('identity exits 1 when build.json cannot name the Android build', () => {
  const cases = [
    ['unparseable JSON', '{ not json', /cannot read build\.json/],
    ['not a JSON array', JSON.stringify({ platform: 'ANDROID' }), /not a JSON array/],
    ['no ANDROID build', JSON.stringify([{ platform: 'IOS' }]), /has no ANDROID build/],
    [
      'no appBuildVersion',
      JSON.stringify([{ platform: 'ANDROID', metadata: {} }]),
      /has no appBuildVersion/,
    ],
    [
      'empty appBuildVersion',
      JSON.stringify([{ platform: 'ANDROID', metadata: { appBuildVersion: '' } }]),
      /has no appBuildVersion/,
    ],
  ];
  for (const [label, contents, expected] of cases) {
    const dir = initRepo('kilo-notes-android-');
    try {
      writeFixture(dir, 'app.config.ts', "const config = {\n  version: '1.0.12',\n};\n");
      ipaFixture(dir, plistWith({ bundleVersion: '42', shortVersion: '1.0.12' }));
      writeFixture(dir, 'build.json', contents);
      const result = runScript(
        NOTES,
        ['identity', '--config', 'app.config.ts', '--ipa', 'app.ipa', '--build-json', 'build.json'],
        { cwd: dir }
      );
      assert.equal(result.status, 1, `${label}: ${result.stdout}${result.stderr}`);
      assert.match(result.stderr, expected, label);
      assert.equal(
        result.stdout.includes('android_build='),
        false,
        `${label} must print no store identity for the submission to read`
      );
    } finally {
      cleanup(dir);
    }
  }
});

test('write --land retries a rejected push once and lands one section', () => {
  const root = tempDir('kilo-notes-land-');
  try {
    const remote = join(root, 'remote.git');
    git(root, ['init', '-q', '--bare', remote]);
    const seed = join(root, 'seed');
    git(root, ['clone', '-q', remote, seed]);
    git(seed, ['config', 'user.name', 'Kilo Test']);
    git(seed, ['config', 'user.email', 'test@kilo.ai']);
    git(seed, ['config', 'commit.gpgsign', 'false']);

    writeFixture(seed, 'apps/mobile/CHANGELOG.md', '# Kilo App Changelog\n\nprose\n');
    writeFixture(seed, 'apps/mobile/app.config.ts', "  version: '1.0.12',\n");
    git(seed, ['add', '-A']);
    git(seed, ['commit', '-q', '-m', 'chore: seed']);
    git(seed, ['branch', '-M', 'main']);
    git(seed, ['push', '-q', 'origin', 'main']);
    pushBumpBranch(seed, 'bump', '1.0.12', '1.0.13');

    // A second writer that advances the branch between the script's attempts.
    const other = join(root, 'other');
    git(root, ['clone', '-q', remote, other]);
    git(other, ['config', 'user.name', 'Kilo Other']);
    git(other, ['config', 'user.email', 'other@kilo.ai']);
    git(other, ['config', 'commit.gpgsign', 'false']);
    git(other, ['checkout', '-q', 'bump']);
    writeFixture(
      other,
      'apps/mobile/CHANGELOG.md',
      '# Kilo App Changelog\n\nprose\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n'
    );
    git(other, ['add', '-A']);
    git(other, ['commit', '-q', '-m', 'docs(kilo-app): older section (#105)']);

    // The first push is rejected after the branch has moved; the retry wins.
    const flag = join(seed, '.git', 'kilo-first-push');
    const hook = join(seed, '.git', 'hooks', 'pre-push');
    writeFileSync(
      hook,
      `#!/bin/sh\nif [ ! -f "${flag}" ]; then\n  : > "${flag}"\n  git -C "${other}" push -q origin bump:bump || true\n  echo "kilo-test: the branch advanced; rejecting this push" >&2\n  exit 1\nfi\nexit 0\n`
    );
    chmodSync(hook, 0o755);

    writeFixture(seed, 'notes.md', '- new (#91)\n');
    const result = runScript(
      NOTES,
      [
        'write',
        '--version',
        '1.0.12',
        '--ios-build',
        '42',
        '--body-file',
        'notes.md',
        '--land',
        'origin:bump',
      ],
      { cwd: seed }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /changelog: attempt 1 rejected/);
    assert.match(result.stdout, /changelog: landed ## 1\.0\.12 \(build 42\) on bump as [0-9a-f]+/);

    git(other, ['fetch', '-q', 'origin', 'bump']);
    const landed = git(other, ['show', 'origin/bump:apps/mobile/CHANGELOG.md']);
    assert.equal(
      landed,
      '# Kilo App Changelog\n\nprose\n\n## 1.0.12 (build 42)\n\n- new (#91)\n\n## 1.0.11 (build 41)\n\n- old (#90)\n\n'
    );
    assert.equal(landed.match(/^## /gm).length, 2);
  } finally {
    cleanup(root);
  }
});
