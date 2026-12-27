import { describe, expect, it, vi } from 'vitest';

import { GLANCEABLE_TITLE_LIMIT } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { buildHomeWidgetDetails } from '@kilocode/app-shared/home-widget';

import { LIVE_ACTIVITY_RELEVANCE } from './push-presentation';
import {
  aggregateLiveActivityRelevance,
  buildSessionLiveActivityContentState,
  sessionCardStaleAtMs,
  sessionCardStaleAtSeconds,
  sessionLiveActivityRelevance,
  sessionLiveActivityTitle,
} from './session-live-activity';
import {
  SESSION_CARD_QUIET_AFTER_MS,
  sessionLiveActivityContentStateSchema,
} from './session-live-content';

const options = {
  approvalKey: 'a'.repeat(64),
  updatedAt: '2026-10-12T10:00:00.000Z',
  statusSinceFallback: '2026-10-12T09:00:00.000Z',
};

describe('sessionLiveActivityTitle', () => {
  it('treats an untitled session and the placeholder as no title', () => {
    expect(sessionLiveActivityTitle(null)).toBeNull();
    expect(sessionLiveActivityTitle('   ')).toBeNull();
    expect(sessionLiveActivityTitle('  New session - 2026-09-22T01:09:45.623Z ')).toBeNull();
  });

  it('trims and caps the title without splitting a surrogate pair', () => {
    expect(sessionLiveActivityTitle('  Fix the login bug\n')).toBe('Fix the login bug');
    const capped = sessionLiveActivityTitle(`${'x'.repeat(119)}😀`);
    expect(capped).toBe('x'.repeat(119));
  });

  it('caps the title on a character boundary', () => {
    const family = '👨‍👩‍👧';
    expect(sessionLiveActivityTitle(`${'x'.repeat(GLANCEABLE_TITLE_LIMIT - 8)}${family}`)).toBe(
      `${'x'.repeat(GLANCEABLE_TITLE_LIMIT - 8)}${family}`
    );
    expect(sessionLiveActivityTitle(`${'x'.repeat(GLANCEABLE_TITLE_LIMIT - 7)}${family}`)).toBe(
      'x'.repeat(GLANCEABLE_TITLE_LIMIT - 7)
    );
    expect(sessionLiveActivityTitle(`${'x'.repeat(GLANCEABLE_TITLE_LIMIT - 2)}🇷🇸`)).toBe(
      'x'.repeat(GLANCEABLE_TITLE_LIMIT - 2)
    );
  });

  it('keeps the title to the characters it draws', () => {
    expect(sessionLiveActivityTitle('report\u202Efdp.exe')).toBe('reportfdp.exe');
    expect(sessionLiveActivityTitle('\u2066Deploy\u2069\u200B fix')).toBe('Deploy fix');
    expect(sessionLiveActivityTitle('Fix\u2028the login bug')).toBe('Fix the login bug');
  });

  it('cleans a stored title the same way the Home widget does', () => {
    // The invisible operators draw nothing, so neither surface shows them.
    const stored = 'Deploy\u2061\u2062\u2063\u2064 the fix';
    expect(sessionLiveActivityTitle(stored)).toBe('Deploy the fix');
    expect(
      buildHomeWidgetDetails([{ status: 'permission', title: stored }]).waitingAgents[0]?.title
    ).toBe('Deploy the fix');
    // They also must not charge the title cap, or the cut hides text that draws.
    const capped = `${'a'.repeat(GLANCEABLE_TITLE_LIMIT - 6)}\u2061\u2062\u2063\u2064bcdef`;
    const visible = `${'a'.repeat(GLANCEABLE_TITLE_LIMIT - 6)}bcdef`;
    expect(sessionLiveActivityTitle(capped)).toBe(visible);
    expect(
      buildHomeWidgetDetails([{ status: 'permission', title: capped }]).waitingAgents[0]?.title
    ).toBe(visible);
  });

  it('keeps a long title that starts with the backend placeholder', () => {
    // The placeholder rule matches the whole stored title, so a user title that
    // merely begins with the same words stays a title after the shared cut.
    const placeholder = 'New session - 2026-09-22T01:09:45.623Z';
    expect(sessionLiveActivityTitle(placeholder)).toBeNull();
    expect(sessionLiveActivityTitle(`${placeholder} about the deploy`)).toBe(
      `${placeholder} about the deploy`
    );
    const long = `${placeholder} ${'x'.repeat(GLANCEABLE_TITLE_LIMIT)}`;
    expect(sessionLiveActivityTitle(long)).toBe(long.slice(0, GLANCEABLE_TITLE_LIMIT));
  });
});

describe('buildSessionLiveActivityContentState', () => {
  it('keeps the approval key only for a permission wait', () => {
    const permission = buildSessionLiveActivityContentState(
      {
        id: 'ses_1',
        title: 'Deploy',
        status: 'permission',
        statusUpdatedAt: '2026-10-12 09:30:00+00',
        permissionCommand: 'pnpm drizzle migrate',
      },
      options
    );
    expect(permission).toMatchObject({
      sessionId: 'ses_1',
      title: 'Deploy',
      statusKind: 'needsInput',
      statusSince: '2026-10-12T09:30:00.000Z',
      scheduledAt: null,
      awaitingPermission: true,
      approvalKey: options.approvalKey,
      permissionCommand: 'pnpm drizzle migrate',
      updatedAt: options.updatedAt,
    });
    expect(sessionLiveActivityContentStateSchema.parse(permission)).toEqual(permission);

    const question = buildSessionLiveActivityContentState(
      { id: 'ses_1', status: 'question' },
      options
    );
    expect(question).toMatchObject({
      statusKind: 'needsInput',
      awaitingPermission: false,
      approvalKey: null,
      statusSince: options.statusSinceFallback,
    });
  });

  it('keeps the card text to the characters it draws', () => {
    const content = buildSessionLiveActivityContentState(
      {
        id: 'ses_text',
        title: '\u202EFix the \u2066login bug',
        status: 'permission',
        permissionCommand: 'pnpm\u200B install \u202E--frozen-lockfile',
        currentStep: { verb: 'editing', target: 'src/report\u202Efdp.exe' },
        plan: { done: 1, total: 3, current: '\u2066review\u2069 tests' },
      },
      options
    );
    expect(content).toMatchObject({
      title: 'Fix the login bug',
      permissionCommand: 'pnpm install --frozen-lockfile',
      currentStep: { verb: 'editing', target: 'src/reportfdp.exe' },
      plan: { done: 1, total: 3, current: 'review tests' },
    });
    expect(sessionLiveActivityContentStateSchema.parse(content)).toEqual(content);
  });

  it('keeps the permission wait when the request text draws nothing', () => {
    const content = buildSessionLiveActivityContentState(
      {
        id: 'ses_blank_text',
        title: '\u200B\u2066',
        status: 'permission',
        permissionCommand: '\u2066\u200B\u2069',
        currentStep: { verb: 'running', target: '\u200B' },
        plan: { done: 1, total: 3, current: '\u2066\u2069' },
      },
      options
    );
    // Approve answers the key, not the command, so the wait survives text that
    // draws nothing; the card shows its local "answer needed" text instead.
    expect(content).toMatchObject({
      title: null,
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: options.approvalKey,
      permissionCommand: null,
      currentStep: { verb: 'running', target: null },
      plan: { done: 1, total: 3, current: null },
    });
    expect(sessionLiveActivityContentStateSchema.parse(content)).toEqual(content);
  });

  it('carries the derived facts and keeps the server-only ones on a local update', () => {
    const step = { verb: 'editing' as const, target: 'auth.ts' };
    const plan = { done: 3, total: 7, current: 'Write tests' };
    const pushed = buildSessionLiveActivityContentState(
      {
        id: 'ses_2',
        title: 'Ship it',
        status: 'busy',
        statusUpdatedAt: '2026-10-12T09:50:00.000Z',
        currentStep: step,
        plan,
        changes: { files: 4, added: 120, removed: 30 },
        lastActivityAt: '2026-10-12T09:59:00.000Z',
        costMicrodollars: 24_000,
        startedAt: '2026-10-12T09:00:00.000Z',
      },
      options
    );
    expect(pushed).toMatchObject({
      currentStep: step,
      plan,
      changes: { files: 4, added: 120, removed: 30 },
      costMicrodollars: 24_000,
      outcome: null,
      failure: null,
    });

    // A foreground tray row carries none of the server-only facts. The local
    // build must keep every one of them, and never lower the cost.
    const local = buildSessionLiveActivityContentState(
      { id: 'ses_2', title: 'Ship it', status: 'busy', costMicrodollars: 20_000 },
      { ...options, previous: pushed }
    );
    expect(local).toMatchObject({
      currentStep: step,
      plan,
      changes: { files: 4, added: 120, removed: 30 },
      lastActivityAt: '2026-10-12T09:59:00.000Z',
      costMicrodollars: 24_000,
      startedAt: '2026-10-12T09:00:00.000Z',
    });
    expect(local.permissionCommand).toBeNull();
  });

  it('replaces the remembered facts a row carries and keeps the ones it omits', () => {
    const pushed = buildSessionLiveActivityContentState(
      {
        id: 'ses_11',
        status: 'busy',
        currentStep: { verb: 'editing', target: 'auth.ts' },
        plan: { done: 1, total: 4, current: 'Read the tests' },
        changes: { files: 2, added: 10, removed: 1 },
      },
      options
    );

    // A carried fact replaces the remembered one outright; the two never merge.
    const replaced = buildSessionLiveActivityContentState(
      {
        id: 'ses_11',
        status: 'permission',
        currentStep: { verb: 'running', target: 'schema.ts' },
        plan: { done: 2, total: 4, current: 'Write the migration' },
        changes: { files: 3, added: 40, removed: 4 },
        permissionCommand: 'pnpm test',
      },
      { ...options, previous: pushed }
    );
    expect(replaced.currentStep).toEqual({
      verb: 'running',
      target: 'schema.ts',
    });
    expect(replaced.plan).toEqual({ done: 2, total: 4, current: 'Write the migration' });
    expect(replaced.changes).toEqual({ files: 3, added: 40, removed: 4 });
    expect(replaced.permissionCommand).toBe('pnpm test');

    // A row that carries none of them keeps every fact the card already shows.
    const kept = buildSessionLiveActivityContentState(
      { id: 'ses_11', status: 'permission' },
      { ...options, previous: replaced }
    );
    expect(kept.currentStep).toEqual(replaced.currentStep);
    expect(kept.plan).toEqual(replaced.plan);
    expect(kept.changes).toEqual(replaced.changes);
    expect(kept.permissionCommand).toBe('pnpm test');
  });

  it('drops the remembered command when the approval key changes', () => {
    const waiting = buildSessionLiveActivityContentState(
      {
        id: 'ses_12',
        status: 'permission',
        currentStep: { verb: 'running', target: 'schema.ts' },
        plan: { done: 2, total: 4, current: 'Write the migration' },
        permissionCommand: 'pnpm test',
      },
      options
    );
    expect(waiting.permissionCommand).toBe('pnpm test');

    // A new request arrives with no command the row can state: the key advances
    // and the command the old request ran does not follow it.
    const next = buildSessionLiveActivityContentState(
      { id: 'ses_12', status: 'permission' },
      { ...options, approvalKey: 'b'.repeat(64), previous: waiting }
    );
    expect(next).toMatchObject({ awaitingPermission: true, approvalKey: 'b'.repeat(64) });
    expect(next.permissionCommand).toBeNull();
    // The facts that answer no single request still carry.
    expect(next.currentStep).toEqual(waiting.currentStep);
    expect(next.plan).toEqual(waiting.plan);
  });

  it('drops the permission command with the key it belongs to', () => {
    const question = buildSessionLiveActivityContentState(
      { id: 'ses_3', status: 'question', permissionCommand: 'rm -rf build' },
      options
    );
    expect(question.permissionCommand).toBeNull();
    const answered = buildSessionLiveActivityContentState(
      { id: 'ses_3', status: 'busy' },
      {
        ...options,
        previous: buildSessionLiveActivityContentState(
          { id: 'ses_3', status: 'permission', permissionCommand: 'rm -rf build' },
          options
        ),
      }
    );
    expect(answered.permissionCommand).toBeNull();
  });

  it('reads a finished row as failed with its reason, and as outcome otherwise', () => {
    const failed = buildSessionLiveActivityContentState(
      {
        id: 'ses_4',
        status: 'idle',
        failure: 'provider',
        changes: { files: 2, added: 5, removed: 1 },
      },
      options
    );
    expect(failed).toMatchObject({
      statusKind: 'failed',
      failure: { kind: 'provider' },
      outcome: { kind: 'changes' },
    });
    expect(sessionLiveActivityRelevance(failed.statusKind, failed.statusSince)).toBeLessThan(
      LIVE_ACTIVITY_RELEVANCE.sessionActive
    );

    const pr = buildSessionLiveActivityContentState(
      { id: 'ses_5', status: 'idle', prOpened: true },
      options
    );
    expect(pr).toMatchObject({ statusKind: 'idle', failure: null, outcome: { kind: 'pr_opened' } });

    const nothing = buildSessionLiveActivityContentState({ id: 'ses_6', status: 'idle' }, options);
    expect(nothing).toMatchObject({ outcome: { kind: 'none' } });

    // A running row never carries an outcome.
    expect(
      buildSessionLiveActivityContentState({ id: 'ses_7', status: 'busy' }, options).outcome
    ).toBeNull();
  });

  it('carries the remembered outcome into a finished row that states none', () => {
    const pushed = buildSessionLiveActivityContentState(
      { id: 'ses_f3', status: 'idle', outcome: 'pr_opened' },
      options
    );
    expect(pushed).toMatchObject({ outcome: { kind: 'pr_opened' } });
    const carriedOutcome = buildSessionLiveActivityContentState(
      { id: 'ses_f3', status: 'idle' },
      { ...options, previous: pushed }
    );
    expect(carriedOutcome.outcome).toEqual({ kind: 'pr_opened' });

    // A row that omits the diff keeps the one the push delivered.
    const diff = { files: 2, added: 5, removed: 1 };
    const pushedChanges = buildSessionLiveActivityContentState(
      { id: 'ses_f4', status: 'idle', changes: diff },
      options
    );
    expect(pushedChanges).toMatchObject({ outcome: { kind: 'changes' } });
    const rebuilt = buildSessionLiveActivityContentState(
      { id: 'ses_f4', status: 'idle' },
      { ...options, previous: pushedChanges }
    );
    expect(rebuilt.outcome).toEqual({ kind: 'changes' });
    expect(rebuilt.changes).toEqual(diff);
  });

  it('re-derives the outcome when the row states that no pull request is open', () => {
    const pushed = buildSessionLiveActivityContentState(
      { id: 'ses_f5', status: 'idle', outcome: 'pr_opened' },
      options
    );
    const rebuilt = buildSessionLiveActivityContentState(
      { id: 'ses_f5', status: 'idle', prOpened: false },
      { ...options, previous: pushed }
    );
    expect(rebuilt.outcome).toEqual({ kind: 'none' });
  });

  it('never carries a remembered outcome into a working row', () => {
    const pushed = buildSessionLiveActivityContentState(
      { id: 'ses_f3', status: 'idle', outcome: 'pr_opened' },
      options
    );
    expect(
      buildSessionLiveActivityContentState(
        { id: 'ses_f6', status: 'busy' },
        { ...options, previous: pushed }
      ).outcome
    ).toBeNull();
  });

  it('keeps the failure only while the finished row shows it', () => {
    const reasoning = { id: 'ses_8', status: 'busy' };
    const failed = buildSessionLiveActivityContentState(
      { id: 'ses_8', status: 'idle', failure: 'cancelled' },
      options
    );
    expect(failed.failure).toEqual({ kind: 'cancelled' });
    expect(buildSessionLiveActivityContentState(reasoning, options).failure).toBeNull();
    // A new turn clears the failure the previous turn left behind.
    expect(
      buildSessionLiveActivityContentState(reasoning, { ...options, previous: failed }).failure
    ).toBeNull();
  });

  it('clears a remembered failure when the row reports none of its own', () => {
    const previous = buildSessionLiveActivityContentState(
      { id: 'ses_9', status: 'idle', failure: 'provider' },
      options
    );
    const idle = buildSessionLiveActivityContentState(
      { id: 'ses_9', status: 'idle', failure: null },
      { ...options, previous }
    );
    expect(idle.statusKind).toBe('idle');
    expect(idle.failure).toBeNull();
    expect(idle.outcome).toEqual({ kind: 'none' });
  });

  it('keeps a remembered failure for a row that cannot report one', () => {
    // A tray row carries no failure fact at all, so a foreground rebuild must
    // not wipe the failed card a push delivered.
    const previous = buildSessionLiveActivityContentState(
      { id: 'ses_10', status: 'idle', failure: 'tool' },
      options
    );
    const idle = buildSessionLiveActivityContentState(
      { id: 'ses_10', status: 'idle' },
      { ...options, previous }
    );
    expect(idle.statusKind).toBe('failed');
    expect(idle.failure).toEqual({ kind: 'tool' });
  });

  it('sets the wake time only for a scheduled session', () => {
    expect(
      buildSessionLiveActivityContentState(
        { id: 's', status: 'scheduled', scheduledAt: '2026-10-12T12:00:00Z' },
        options
      ).scheduledAt
    ).toBe('2026-10-12T12:00:00.000Z');
    expect(
      buildSessionLiveActivityContentState(
        { id: 's', status: 'busy', scheduledAt: '2026-10-12T12:00:00Z' },
        options
      )
    ).toMatchObject({ statusKind: 'running', scheduledAt: null });
  });

  it('reads a serialized absent fact like an omitted one', () => {
    // The shared row type accepts an explicit null where a producer
    // serializes an absent value; the shared reader treats null, absent and
    // unparseable as one outcome, so both shapes build the same card state.
    const omitted = buildSessionLiveActivityContentState({ id: 's', status: 'scheduled' }, options);
    const serialized = buildSessionLiveActivityContentState(
      { id: 's', status: 'scheduled', statusUpdatedAt: null, scheduledAt: null, title: null },
      options
    );
    expect(serialized).toEqual(omitted);
  });

  it('reads a stored time like the Home widget, even where Date.parse cannot', () => {
    const stored = '2026-03-16 15:21:40.957+00';
    const buildCard = () =>
      buildSessionLiveActivityContentState(
        { id: 'ses_time', status: 'running', statusUpdatedAt: stored },
        options
      );
    expect(
      buildHomeWidgetDetails([{ status: 'scheduled', title: 'Wake', scheduledAt: stored }])
        .scheduledAgents[0]?.scheduledAt
    ).toBe('2026-03-16T15:21:40.957Z');
    expect(buildCard().statusSince).toBe('2026-03-16T15:21:40.957Z');
    // A device runtime that cannot read the space-separated form still shows the
    // stored time, because the shared reader rebuilds it before parsing.
    const nativeParse = Date.parse;
    const parse = vi
      .spyOn(Date, 'parse')
      .mockImplementation(value =>
        /^\d{4}-\d{2}-\d{2} /.test(String(value)) ? Number.NaN : nativeParse(value)
      );
    try {
      expect(buildCard().statusSince).toBe('2026-03-16T15:21:40.957Z');
      expect(buildCard().statusSince).not.toBe(options.statusSinceFallback);
    } finally {
      parse.mockRestore();
    }
  });
});

describe('sessionCardStaleAtMs', () => {
  const defaultStaleAtMs = Date.parse('2026-10-12T10:30:00.000Z');

  it('keeps the default window for non-running cards', () => {
    expect(
      sessionCardStaleAtMs(
        { statusKind: 'idle', lastActivityAt: '2026-10-12T09:59:00.000Z' },
        defaultStaleAtMs
      )
    ).toBe(defaultStaleAtMs);
  });

  it('keeps the default window when last activity is missing or invalid', () => {
    expect(sessionCardStaleAtMs({ statusKind: 'running' }, defaultStaleAtMs)).toBe(
      defaultStaleAtMs
    );
    expect(
      sessionCardStaleAtMs(
        { statusKind: 'running', lastActivityAt: 'not a date' },
        defaultStaleAtMs
      )
    ).toBe(defaultStaleAtMs);
  });

  it('ends a running card at the quiet deadline after its last activity', () => {
    const lastActivityAt = '2026-10-12T09:59:00.000Z';
    expect(sessionCardStaleAtMs({ statusKind: 'running', lastActivityAt }, defaultStaleAtMs)).toBe(
      Date.parse(lastActivityAt) + SESSION_CARD_QUIET_AFTER_MS
    );
  });

  it('caps a running card at the default stale window', () => {
    const lastActivityAt = '2026-10-12T10:28:00.000Z';
    expect(sessionCardStaleAtMs({ statusKind: 'running', lastActivityAt }, defaultStaleAtMs)).toBe(
      defaultStaleAtMs
    );
  });

  it('converts the shared deadline to Unix seconds for server pushes', () => {
    const lastActivityAt = '2026-10-12T09:59:00.000Z';
    expect(
      sessionCardStaleAtSeconds({ statusKind: 'running', lastActivityAt }, defaultStaleAtMs / 1000)
    ).toBe(Math.floor((Date.parse(lastActivityAt) + SESSION_CARD_QUIET_AFTER_MS) / 1000));
    expect(sessionCardStaleAtSeconds({ statusKind: 'idle' }, defaultStaleAtMs / 1000)).toBe(
      defaultStaleAtMs / 1000
    );
  });
});

describe('sessionLiveActivityRelevance', () => {
  const at = '2026-10-12T10:00:00.000Z';

  it('keeps each status kind in its band', () => {
    const inBand = (score: number, band: number) => {
      expect(score).toBeGreaterThanOrEqual(band);
      expect(score).toBeLessThan(band + 20);
    };
    inBand(
      sessionLiveActivityRelevance('needsInput', at),
      LIVE_ACTIVITY_RELEVANCE.sessionNeedsInput
    );
    inBand(sessionLiveActivityRelevance('running', at), LIVE_ACTIVITY_RELEVANCE.sessionActive);
    inBand(sessionLiveActivityRelevance('scheduled', at), LIVE_ACTIVITY_RELEVANCE.sessionActive);
    inBand(sessionLiveActivityRelevance('idle', at), LIVE_ACTIVITY_RELEVANCE.sessionIdle);
    // Even a change far in the future stays below the next band.
    expect(sessionLiveActivityRelevance('idle', '2200-01-01T00:00:00.000Z')).toBeLessThan(
      LIVE_ACTIVITY_RELEVANCE.aggregate
    );
  });

  it('ranks a newer change first inside one band', () => {
    const older = sessionLiveActivityRelevance('running', '2026-10-12T09:59:59.000Z');
    const newer = sessionLiveActivityRelevance('running', at);
    expect(newer).toBeGreaterThan(older);
    expect(sessionLiveActivityRelevance('running', null)).toBe(
      LIVE_ACTIVITY_RELEVANCE.sessionActive
    );
    expect(sessionLiveActivityRelevance('running', 'not a date')).toBe(
      LIVE_ACTIVITY_RELEVANCE.sessionActive
    );
  });
});

describe('aggregateLiveActivityRelevance', () => {
  it('uses the needs-input band only while work waits, with the same tie-break', () => {
    const at = '2026-10-12T10:00:00.000Z';
    expect(aggregateLiveActivityRelevance(1, at)).toBeGreaterThan(
      LIVE_ACTIVITY_RELEVANCE.aggregateNeedsInput
    );
    expect(aggregateLiveActivityRelevance(1, at)).toBeLessThan(
      LIVE_ACTIVITY_RELEVANCE.sessionNeedsInput
    );
    expect(aggregateLiveActivityRelevance(0, null)).toBe(LIVE_ACTIVITY_RELEVANCE.aggregate);
    expect(aggregateLiveActivityRelevance(0, at)).toBeGreaterThan(
      aggregateLiveActivityRelevance(0, '2026-10-12T09:00:00.000Z')
    );
  });
});
