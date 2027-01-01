/* eslint-disable max-lines -- one cohesive layout suite for one stringified widget function */
import {
  collect,
  element,
  mockComponent,
  mockModifier,
  type Rendered,
  texts,
} from './swift-ui-test-utils';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type LiveActivityEnvironment } from 'expo-widgets';

import {
  SESSION_CARD_QUIET_AFTER_MS,
  SESSION_LIVE_ACTIVITY_NAME,
} from '@kilocode/notifications/schemas';

import { glanceableLayoutCopy } from './layout-copy';
import { refreshSessionLiveActivityCopy, sessionLiveActivityLayout } from './session-live-activity';

const createLiveActivityMock = vi.hoisted(() => vi.fn(() => ({})));
vi.mock('expo-widgets', () => ({
  createLiveActivity: createLiveActivityMock,
  widgetsDirectory: '',
}));
vi.mock('@expo/ui/swift-ui', () => ({
  Button: mockComponent('Button'),
  Circle: mockComponent('Circle'),
  HStack: mockComponent('HStack'),
  Image: mockComponent('Image'),
  Link: mockComponent('Link'),
  RoundedRectangle: mockComponent('RoundedRectangle'),
  Spacer: mockComponent('Spacer'),
  Text: mockComponent('Text'),
  VStack: mockComponent('VStack'),
  ZStack: mockComponent('ZStack'),
}));
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  accessibilityElement: mockModifier('accessibilityElement'),
  accessibilityLabel: mockModifier('accessibilityLabel'),
  activityBackgroundTint: mockModifier('activityBackgroundTint'),
  background: (style: unknown) => ({ $type: 'background', args: style }),
  buttonStyle: mockModifier('buttonStyle'),
  cornerRadius: mockModifier('cornerRadius'),
  dynamicTypeSize: mockModifier('dynamicTypeSize'),
  environment: mockModifier('environment'),
  fixedSize: mockModifier('fixedSize'),
  font: mockModifier('font'),
  foregroundStyle: mockModifier('foregroundStyle'),
  frame: mockModifier('frame'),
  layoutPriority: mockModifier('layoutPriority'),
  lineLimit: mockModifier('lineLimit'),
  monospacedDigit: mockModifier('monospacedDigit'),
  opacity: mockModifier('opacity'),
  padding: mockModifier('padding'),
  resizable: mockModifier('resizable'),
  shapes: { capsule: () => ({}) },
}));
vi.mock('@/i18n', () => ({ i18n: { language: 'en', on: vi.fn(), t: (key: string) => key } }));

type State = Parameters<typeof sessionLiveActivityLayout>[0];

/** Every element under a collected element. */
const descendants = (item: Rendered | undefined) =>
  item === undefined ? [] : collect(item.props.children);

const ENVIRONMENT: LiveActivityEnvironment = { colorScheme: 'light' };
const NOW = Date.parse('2026-10-12T10:00:00.000Z');

function render(state: State, environment: LiveActivityEnvironment = ENVIRONMENT) {
  return sessionLiveActivityLayout(state, environment);
}

/**
 * Render with baked copy. No widget transform runs under vitest, so the copy
 * placeholder stays a literal and the layout parses the empty fallback; this
 * hands the layout `copy` for that one parse instead.
 */
function renderWithCopy(copy: Record<string, string | number>) {
  return (state: State) => {
    const parse = JSON.parse.bind(JSON);
    const spy = vi
      .spyOn(JSON, 'parse')
      .mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) =>
        text === '{}' ? { ...copy } : parse(text, reviver)
      );
    try {
      return sessionLiveActivityLayout(state, ENVIRONMENT);
    } finally {
      spy.mockRestore();
    }
  };
}

const BASE: State = {
  sessionId: 'ses_1',
  title: 'Migrate the billing webhooks',
  statusKind: 'running',
  statusSince: new Date(NOW - 12 * 60_000).toISOString(),
  updatedAt: new Date(NOW).toISOString(),
  lastActivityAt: new Date(NOW - 20_000).toISOString(),
  startedAt: new Date(NOW - 38 * 60_000).toISOString(),
};

// Every state reads the clock (the quiet window, the wake time, today's
// date), so each test renders at the fixed moment the fixtures name.
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('session card layout: registration', () => {
  it('registers the widget factory under the shared activity name', () => {
    expect(SESSION_LIVE_ACTIVITY_NAME).toBe('SessionLiveActivity');
    createLiveActivityMock.mockClear();
    refreshSessionLiveActivityCopy();
    expect(createLiveActivityMock).toHaveBeenCalledWith('SessionLiveActivity', expect.anything());
  });
});

describe('session card layout: states', () => {
  it('shows the step, the plan progress, and the file changes while working', () => {
    const { banner } = render({
      ...BASE,
      currentStep: { verb: 'editing', target: 'auth.ts' },
      plan: { done: 3, total: 7, current: 'Write tests' },
      changes: { files: 4, added: 120, removed: 30 },
    });
    const shown = texts(banner);
    expect(shown).toContain('Editing auth.ts');
    // The plan count keeps the catalog's own spacing between its runs.
    expect(shown.join('')).toContain('3 of 7');
    // The diff size is on the Lock Screen card too (spec "Content" rule 8).
    expect(shown).toContain('+120');
    expect(shown).toContain('−30');
    // The plan step name and the bar live in the expanded island; the Lock
    // Screen card has no room for a fourth line.
    expect(shown).not.toContain('Write tests');
    expect(
      texts(render({ ...BASE, plan: { done: 3, total: 7, current: 'Write tests' } }).expandedBottom)
    ).toContain('Write tests');
  });

  it('says no activity once the quiet window has passed', () => {
    const { banner } = render({
      ...BASE,
      statusSince: new Date(NOW - 20 * 60_000).toISOString(),
      lastActivityAt: new Date(NOW - SESSION_CARD_QUIET_AFTER_MS - 60_000).toISOString(),
      currentStep: { verb: 'reading', target: 'auth.ts' },
    });
    const shown = texts(banner);
    // One line: the quiet warning, once, and no step beside or under it.
    expect(shown.filter(value => value === 'No activity for')).toHaveLength(1);
    expect(shown.some(value => value.includes('auth.ts'))).toBe(false);
    expect(shown).not.toContain('Reading auth.ts');
    // The quiet line replaces the last-known header instead of repeating it.
    expect(shown).not.toContain('Last known ·');
  });

  it('shows the step with its verb while the session works', () => {
    const shown = texts(
      render({ ...BASE, currentStep: { verb: 'reading', target: 'auth.ts' } }).banner
    );
    expect(shown).toContain('Reading auth.ts');
  });

  it('uses the baked quiet window instead of a local copy', () => {
    const state: State = {
      ...BASE,
      lastActivityAt: new Date(NOW - 2 * 60_000).toISOString(),
      currentStep: { verb: 'reading', target: 'auth.ts' },
    };
    // Within the default window, the working card still shows its step.
    expect(texts(render(state).banner)).toContain('Reading auth.ts');
    // A shorter baked window makes the same activity quiet.
    const shown = texts(renderWithCopy({ quietAfterMs: 60_000 })(state).banner);
    expect(shown.filter(value => value === 'No activity for')).toHaveLength(1);
    expect(shown).not.toContain('Reading auth.ts');
  });

  it('parses PostgreSQL and date-only timestamps and omits invalid date-only values', () => {
    const today = new Date(NOW);
    const month = String(today.getMonth() + 1).padStart(2, '0');
    const day = String(today.getDate()).padStart(2, '0');
    const localDateOnly = `${today.getFullYear()}-${month}-${day}`;
    const hasTimeText = (state: State, environment = ENVIRONMENT) =>
      collect(render(state, environment).banner).some(
        item => item.kind === 'Text' && item.props.dateStyle === 'time'
      );
    const postgres = render(
      {
        ...BASE,
        statusKind: 'idle',
        statusSince: '2026-10-12 10:00:00.000+00',
        updatedAt: '2026-10-12 10:00:00.000+00',
      },
      { colorScheme: 'light', isStale: true }
    ).banner;
    expect(texts(postgres)).toContain('Last known ·');
    expect(
      collect(postgres).some(item => item.kind === 'Text' && item.props.dateStyle === 'time')
    ).toBe(true);
    expect(
      hasTimeText({
        ...BASE,
        statusKind: 'scheduled',
        scheduledAt: '2026-10-12 11:00:00.000+00',
      })
    ).toBe(true);
    expect(hasTimeText({ ...BASE, statusKind: 'idle', statusSince: localDateOnly })).toBe(true);
    const invalid = texts(
      render({ ...BASE, statusKind: 'scheduled', scheduledAt: '2026-02-30' }).banner
    );
    const missing = texts(
      render({ ...BASE, statusKind: 'scheduled', scheduledAt: undefined }).banner
    );
    expect(invalid).toEqual(missing);
  });

  it('treats malformed non-string timestamps as unusable instead of throwing', () => {
    const malformed = texts(
      render({
        ...BASE,
        statusKind: 'scheduled',
        statusSince: 1_750_000_000_000 as unknown as string,
        updatedAt: 1_750_000_000_000 as unknown as string,
        lastActivityAt: 1_750_000_000_000 as unknown as string,
        startedAt: 1_750_000_000_000 as unknown as string,
        scheduledAt: { bad: true } as unknown as string,
      }).banner
    );
    const missing = texts(
      render({
        ...BASE,
        statusKind: 'scheduled',
        statusSince: undefined,
        updatedAt: undefined,
        lastActivityAt: undefined,
        startedAt: undefined,
        scheduledAt: undefined,
      }).banner
    );
    expect(malformed).toEqual(missing);
  });

  it('names the state time of a scheduled and a finished card once', () => {
    const times = (state: State) =>
      collect(render(state).banner).filter(item => item.props.dateStyle === 'time');
    expect(
      times({
        ...BASE,
        statusKind: 'scheduled',
        scheduledAt: new Date(Date.now() + 90 * 60_000).toISOString(),
      })
    ).toHaveLength(1);
    expect(
      times({
        ...BASE,
        statusKind: 'idle',
        statusSince: new Date().toISOString(),
        outcome: { kind: 'none' },
      })
    ).toHaveLength(1);
  });

  it('draws one plan line per card', () => {
    const plan = { done: 3, total: 7, current: 'Write tests' };
    const isBar = (item: Rendered) =>
      item.kind === 'ZStack' && descendants(item).some(child => child.kind === 'RoundedRectangle');
    const counts = (node: unknown) => {
      const shown = texts(node);
      return {
        totals: shown.filter(value => value === '7').length,
        bars: collect(node).filter(item => isBar(item)).length,
      };
    };
    const states: State[] = [
      { ...BASE, plan },
      {
        ...BASE,
        statusKind: 'scheduled',
        plan,
        scheduledAt: new Date(Date.now() + 90 * 60_000).toISOString(),
      },
      // A finished card keeps its plan progress (spec "Content" rule 6).
      {
        ...BASE,
        statusKind: 'idle',
        statusSince: new Date(NOW).toISOString(),
        outcome: { kind: 'none' },
        plan,
      },
      { ...BASE, statusKind: 'needsInput', plan },
    ];
    for (const state of states) {
      // The Lock Screen card: the compact "3 of 7" once, and no bar.
      expect(counts(render(state).banner)).toEqual({ totals: 1, bars: 0 });
    }
    // The expanded island: the bar and its count once, for a working card.
    expect(counts(render({ ...BASE, plan }).expandedBottom)).toEqual({ totals: 1, bars: 1 });
    // A failed card keeps its Lock Screen row for the stop reason; its plan
    // count is in the expanded island, once.
    const failed: State = { ...BASE, statusKind: 'failed', plan, failure: { kind: 'other' } };
    expect(counts(render(failed).banner)).toEqual({ totals: 0, bars: 0 });
    expect(texts(render(failed).expandedBottom).filter(value => value === '3/7')).toHaveLength(1);
  });

  it('shows the last-known time when a card in another state is out of date', () => {
    const { banner } = render(
      { ...BASE, statusKind: 'scheduled', scheduledAt: new Date(NOW + 3_600_000).toISOString() },
      { colorScheme: 'light', isStale: true }
    );
    expect(texts(banner)).toContain('Last known ·');
  });

  it('shows the command with Open on the Lock Screen card and Approve on the expanded card', () => {
    const { banner, expandedBottom } = render({
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a'.repeat(64),
      permissionCommand: 'pnpm drizzle migrate',
      plan: { done: 3, total: 7, current: null },
    });
    const shown = texts(banner);
    expect(shown).toContain('Needs input');
    expect(shown).toContain('Wants to run');
    expect(shown).toContain('pnpm drizzle migrate');
    expect(shown).not.toContain('Approve');
    // Open is a round icon with a spoken label, so the card fits the controls.
    const open = collect(banner).find(item => item.kind === 'Link');
    expect(
      descendants(open).some(item => item.kind === 'Image' && item.props.systemName !== undefined)
    ).toBe(true);
    expect(shown).not.toContain('Open');
    // The plan bar stays off this state: the command owns the room.
    expect(shown).not.toContain('7');
    expect(collect(banner).some(item => item.kind === 'Button')).toBe(false);

    expect(texts(expandedBottom)).toContain('Approve');
    expect(texts(expandedBottom)).toContain('pnpm drizzle migrate');
    expect(collect(expandedBottom).some(item => item.kind === 'Link')).toBe(true);
    expect(collect(expandedBottom).some(item => item.kind === 'Button')).toBe(true);
  });

  it('offers Open without Approve on the Watch and CarPlay card', () => {
    const { bannerSmall } = renderWithCopy({
      sessionUrlPrefix: 'kiloapp:///test-prefix',
      open: 'Open',
    })({
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a'.repeat(64),
      permissionCommand: 'pnpm test',
    });
    const shown = texts(bannerSmall);
    expect(shown).toContain('Open');
    expect(shown).not.toContain('Approve');
    expect(collect(bannerSmall).some(item => item.kind === 'Button')).toBe(false);
    const open = collect(bannerSmall).find(item => item.kind === 'Link');
    expect(open?.props.destination).toBe('kiloapp:///test-prefix/ses_1');
  });

  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['over the display limit', 'x'.repeat(61)],
    ['truncated upstream', `${'x'.repeat(59)}…`],
  ])(
    'offers Open without Approve on the expanded card when the command is %s',
    (_label, permissionCommand) => {
      const { expandedBottom } = render({
        ...BASE,
        statusKind: 'needsInput',
        awaitingPermission: true,
        approvalKey: 'a'.repeat(64),
        permissionCommand,
      });
      const shown = texts(expandedBottom);
      expect(shown).not.toContain('Approve');
      expect(collect(expandedBottom).some(item => item.kind === 'Button')).toBe(false);
      expect(collect(expandedBottom).some(item => item.kind === 'Link')).toBe(true);
      const command = (permissionCommand ?? '').trim();
      if (command.length > 0) {
        const preview = collect(expandedBottom).find(
          item => item.kind === 'Text' && item.props.children === command
        );
        const modifiers = (preview?.props.modifiers ?? []) as { $type: string; args?: unknown }[];
        expect(modifiers.find(modifier => modifier.$type === 'lineLimit')?.args).toBe(2);
      }
    }
  );

  it('shows the complete expanded command unwrapped across its own row', () => {
    const command = 'pnpm --filter web exec next build --no-lint';
    const { expandedBottom } = render({
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a'.repeat(64),
      permissionCommand: command,
    });
    const commandText = collect(expandedBottom).find(
      item => item.kind === 'Text' && item.props.children === command
    );
    const modifiers = (commandText?.props.modifiers ?? []) as { $type: string; args?: unknown }[];
    expect(modifiers.find(modifier => modifier.$type === 'lineLimit')).toBeUndefined();
    expect(modifiers.find(modifier => modifier.$type === 'fixedSize')?.args).toEqual({
      horizontal: false,
      vertical: true,
    });
  });

  it('builds the Open link from the baked session prefix', () => {
    const { banner } = renderWithCopy({
      ...glanceableLayoutCopy(),
      sessionUrlPrefix: 'kiloapp:///test-prefix',
    })({
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: false,
    });
    const open = collect(banner).find(item => item.kind === 'Link');
    expect(open?.props.destination).toBe('kiloapp:///test-prefix/ses_1');
  });

  it('answers a question with the step count and Open', () => {
    const { banner } = render({
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: false,
      plan: { done: 2, total: 5, current: null },
    });
    const shown = texts(banner);
    expect(shown).toContain('Answer needed');
    // A question has nothing to approve: Open alone is the way to answer it.
    expect(shown).not.toContain('Approve');
    expect(collect(banner).some(item => item.kind === 'Link')).toBe(true);
  });

  it('shows the wake time and the steps done while scheduled', () => {
    const { banner } = render({
      ...BASE,
      statusKind: 'scheduled',
      scheduledAt: new Date(NOW + 90 * 60_000).toISOString(),
      plan: { done: 4, total: 9, current: null },
    });
    const shown = texts(banner);
    expect(shown).toContain('Scheduled');
    expect(shown).toContain('4');
    expect(shown).toContain('9');
    expect(shown).not.toContain('Awaiting update');
  });

  it('shows the duration and the outcome when finished', () => {
    const { banner, expandedBottom } = render({
      ...BASE,
      statusKind: 'idle',
      statusSince: new Date(NOW).toISOString(),
      outcome: { kind: 'pr_opened' },
      changes: { files: 6, added: 220, removed: 40 },
      costMicrodollars: 123_000,
    });
    const shown = texts(banner);
    expect(shown).toContain('Finished');
    expect(shown).toContain('Finished in 38 min');
    expect(shown).toContain('Pull request opened');
    // The cost belongs to the expanded view and to a finished card.
    expect(shown).toContain('$0.12');
    expect(texts(expandedBottom)).toContain('$0.12');
  });

  it('writes the cost with the app language digits, decimal separator and currency template', () => {
    const finished = (costMicrodollars: number, copy?: Record<string, string>) =>
      texts(
        (copy === undefined ? render : renderWithCopy(copy))({
          ...BASE,
          statusKind: 'idle',
          statusSince: new Date(NOW).toISOString(),
          outcome: { kind: 'none' },
          costMicrodollars,
        }).banner
      );
    // The app's own cost rules: two decimals from half a cent, four below it,
    // and nothing below the four-decimal zero.
    expect(finished(1_234_500)).toContain('$1.23');
    // A four-figure amount is grouped in threes, as the app's formatter does.
    expect(finished(1_234_500_000, { group: ',' })).toContain('$1,234.50');
    expect(
      finished(1_234_500_000, { costTemplate: '# $', costDecimal: ',', group: '.' })
    ).toContain('1.234,50 $');
    // A language without a separator leaves the amount whole.
    expect(finished(1_234_500_000, { group: '' })).toContain('$1234.50');
    expect(finished(3100)).toContain('$0.0031');
    expect(finished(40).some(value => value.startsWith('$'))).toBe(false);
    // A German template and an Arabic digit table, as the copy bakes them.
    expect(finished(1_250_000, { costTemplate: '# $', costDecimal: ',' })).toContain('1,25 $');
    expect(
      finished(1_250_000, { costTemplate: '# US$', costDecimal: '٫', digits: '٠١٢٣٤٥٦٧٨٩' })
    ).toContain('١٫٢٥ US$');
  });

  it('keeps the cost off a working Lock Screen card and shows it when finished', () => {
    const working = texts(
      render({
        ...BASE,
        costMicrodollars: 120_000,
        changes: { files: 4, added: 120, removed: 30 },
      }).banner
    );
    expect(working).not.toContain('$0.12');
    const done = texts(
      render({
        ...BASE,
        statusKind: 'idle',
        statusSince: new Date(NOW).toISOString(),
        costMicrodollars: 120_000,
        outcome: { kind: 'none' },
      }).banner
    );
    expect(done).toContain('$0.12');
    const stopped = texts(
      render({
        ...BASE,
        statusKind: 'failed',
        failure: { kind: 'tool' },
        costMicrodollars: 120_000,
      }).banner
    );
    // A failed card keeps its cost in the expanded island: its Lock Screen
    // detail row is the stop reason alone.
    expect(stopped).not.toContain('$0.12');
  });

  it('shows the stop reason and the files changed when the turn failed', () => {
    const { banner } = render({
      ...BASE,
      statusKind: 'failed',
      statusSince: new Date().toISOString(),
      failure: { kind: 'provider' },
      changes: { files: 3, added: 12, removed: 4 },
      plan: { done: 2, total: 5, current: null },
    });
    const shown = texts(banner);
    // The stop reason has the detail row alone, so it reads in full; the
    // counts and the diff move to the expanded island for this state.
    expect(shown).toContain('Stopped: provider error');
    expect(shown).not.toContain('of');
    expect(shown).not.toContain('+12');
    expect(shown).not.toContain('−4');
    expect(shown.some(value => value.startsWith('$'))).toBe(false);
    const reason = collect(banner).find(item => item.props.children === 'Stopped: provider error');
    expect(
      ((reason?.props.modifiers ?? []) as { $type: string }[]).map(modifier => modifier.$type)
    ).toContain('layoutPriority');
    const island = texts(
      render({
        ...BASE,
        statusKind: 'failed',
        statusSince: new Date().toISOString(),
        failure: { kind: 'provider' },
        changes: { files: 3, added: 12, removed: 4 },
        plan: { done: 2, total: 5, current: null },
      }).expandedBottom
    );
    expect(island).toContain('+12');
    expect(island).toContain('2/5');
    // The card names when it stopped, like every other state (spec "Content" rule 3).
    expect(collect(banner).some(item => item.props.dateStyle === 'time')).toBe(true);
  });

  it('never prints the step target twice, and keeps a target-only step readable', () => {
    const both = texts(
      render({
        ...BASE,
        currentStep: { verb: 'running', target: 'pnpm test' },
      }).banner
    );
    expect(both.filter(value => value.includes('pnpm'))).toHaveLength(1);
    const other = texts(render({ ...BASE, currentStep: { verb: 'other', target: 'task' } }).banner);
    expect(other).toContain('task');
  });
});

describe('session card layout: locale word order', () => {
  // The two templates decide where their values sit, so a language that writes
  // the total first, or the duration inside a circumposition, reads correctly.
  // Pashto writes "3 of 7" with a circumposition around the total, and names
  // the run time inside another.
  const PASHTU = {
    planProgress: 'له {{total}} څخه {{done}}',
    finishedIn: 'په {{duration}} کې بشپړ شو',
  };

  it('places the plan counts in the order the language wrote them', () => {
    const shown = texts(
      renderWithCopy(PASHTU)({ ...BASE, plan: { done: 3, total: 7, current: null } }).banner
    );
    // The runs are drawn in the template's order, and the template's own
    // spacing survives, so the line reads as one phrase.
    expect(shown.join('')).toContain('له 7 څخه 3');
    expect(shown.join('')).not.toContain('{{');
  });

  it('keeps an affix the catalog attaches to a count attached to it', () => {
    // Azerbaijani writes the pair as "7-dən 3": the case ending belongs to the
    // total, so nothing may sit between the count and its suffix. The text
    // runs keep the catalog's own spacing, and the stack that draws them
    // insets nothing of its own; either regression pulls the affix away.
    const banner = renderWithCopy({ planProgress: '{{total}}-dən {{done}}' })({
      ...BASE,
      plan: { done: 3, total: 7, current: null },
    }).banner;
    const runs = texts(banner).filter(value => ['7', '-dən ', '3'].includes(value));
    expect(runs).toEqual(['7', '-dən ', '3']);
    const owner = collect(banner).find(item => {
      if (item.kind !== 'HStack') {
        return false;
      }
      const children = item.props.children;
      const kids = Array.isArray(children) ? (children as unknown[]).flat(Infinity) : [children];
      return kids.some(child => element(child)?.props.children === '-dən ');
    });
    expect(owner?.props.spacing).toBe(0);
  });

  it('keeps the English fallback readable when the plan slot is missing', () => {
    // No baked copy: the layout falls back to the English order. The runs must
    // carry their own spaces, because the line insets nothing between them.
    const shown = texts(render({ ...BASE, plan: { done: 3, total: 7, current: null } }).banner);
    expect(shown.filter(value => ['3', ' of ', '7'].includes(value))).toEqual(['3', ' of ', '7']);
  });

  it('fills the finished-in template instead of prefixing the duration', () => {
    const shown = texts(
      renderWithCopy(PASHTU)({
        ...BASE,
        statusKind: 'idle',
        statusSince: new Date(NOW).toISOString(),
        outcome: { kind: 'none' },
      }).banner
    );
    expect(shown).toContain('په 38 min کې بشپړ شو');
    // No unresolved placeholder reaches the screen in any locale.
    expect(shown.every(value => !value.includes('{{'))).toBe(true);
  });
});

// The Lock Screen card is at most 160 pt tall, and ActivityKit draws nothing
// at all when its banner fails to lay out. The banner therefore keeps a hard
// budget: three single-line rows (the header with the title, the status line
// with the controls, one merged detail line), at most about 114 pt with the
// 16 pt padding. The expanded island keeps the full card.
const LOCK_SCREEN_ROWS = 3;
const LOCK_SCREEN_ELEMENTS = 48;

const QUIET_AT = new Date(NOW - SESSION_CARD_QUIET_AFTER_MS - 60_000).toISOString();

const BUDGET_CASES: [string, State][] = [
  [
    'working',
    {
      ...BASE,
      currentStep: { verb: 'editing', target: 'auth.ts' },
      plan: { done: 3, total: 7, current: 'Write tests' },
      changes: { files: 4, added: 120, removed: 30 },
      costMicrodollars: 120_000,
    },
  ],
  [
    'quiet',
    {
      ...BASE,
      lastActivityAt: QUIET_AT,
      currentStep: { verb: 'reading', target: 'auth.ts' },
      plan: { done: 3, total: 7, current: 'Write tests' },
      changes: { files: 4, added: 120, removed: 30 },
    },
  ],
  [
    'permission',
    {
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a'.repeat(64),
      permissionCommand: 'pnpm --filter web exec next build --no-lint',
      plan: { done: 3, total: 7, current: null },
      notice: undefined,
    },
  ],
  [
    'finished',
    {
      ...BASE,
      statusKind: 'idle',
      statusSince: new Date(NOW).toISOString(),
      outcome: { kind: 'pr_opened' },
      plan: { done: 7, total: 7, current: null },
      changes: { files: 6, added: 220, removed: 40 },
      costMicrodollars: 123_000,
    },
  ],
];

describe('session card layout: Lock Screen budget', () => {
  for (const [name, state] of BUDGET_CASES) {
    it(`keeps a ${name} card inside the Lock Screen row and element budget`, () => {
      const { banner } = render(state);
      const outer = element(banner);
      const card = element(outer?.props.children);
      expect(card?.kind).toBe('VStack');
      const raw = card?.props.children;
      const rows = (Array.isArray(raw) ? raw.flat(Infinity) : [raw]).filter(
        child => element(child) !== null
      );
      expect(rows.length).toBeLessThanOrEqual(LOCK_SCREEN_ROWS);
      // Every row is one horizontal line, and no text in it wraps.
      for (const row of rows) {
        expect(element(row)?.kind).toBe('HStack');
        const stacks = collect(row).filter(item => item.kind === 'VStack');
        expect(stacks).toEqual([]);
      }
      for (const textItem of collect(banner).filter(item => item.kind === 'Text')) {
        const modifiers = (textItem.props.modifiers ?? []) as { $type: string; args?: unknown }[];
        expect(modifiers.find(modifier => modifier.$type === 'lineLimit')?.args).toBe(1);
      }
      expect(collect(banner).length).toBeLessThanOrEqual(LOCK_SCREEN_ELEMENTS);
    });
  }
});

describe('session card layout: Dynamic Type', () => {
  const textSize = (node: unknown) =>
    ((element(node)?.props.modifiers ?? []) as { $type: string; args?: unknown }[]).find(
      modifier => modifier.$type === 'dynamicTypeSize'
    )?.args;

  for (const [name, state] of BUDGET_CASES) {
    it(`grows a ${name} Lock Screen card up to xLarge and keeps the island at the default size`, () => {
      const layout = render(state);
      expect(textSize(layout.banner)).toEqual({ max: 'xLarge' });
      expect(textSize(layout.bannerSmall)).toBe('large');
      expect(textSize(layout.compactTrailing)).toBe('large');
      expect(textSize(layout.expandedBottom)).toBe('large');
      for (const textItem of collect(layout.banner).filter(item => item.kind === 'Text')) {
        const modifiers = (textItem.props.modifiers ?? []) as { $type: string; args?: unknown }[];
        expect(modifiers.find(modifier => modifier.$type === 'font')?.args).toHaveProperty(
          'textStyle'
        );
      }
    });
  }
});

describe('session card layout: self-updating time', () => {
  const SELF_UPDATING = new Set(['elapsed', 'ago', 'relative', 'offset', 'timer']);

  it('never gives a self-updating date text a horizontal fixedSize', () => {
    // A horizontal fixedSize asks a self-updating date text for its ideal
    // width, which it reports as infinite: the whole Lock Screen card then
    // lays out at an infinite frame and draws nothing.
    let seen = 0;
    for (const [, state] of BUDGET_CASES) {
      const surfaces = render(state);
      for (const surface of Object.values(surfaces)) {
        const live = collect(surface).filter(
          item =>
            item.kind === 'Text' &&
            (SELF_UPDATING.has(String(item.props.dateStyle)) ||
              item.props.timerInterval !== undefined)
        );
        for (const item of live) {
          seen += 1;
          const modifiers = (item.props.modifiers ?? []) as {
            $type: string;
            args?: { horizontal?: boolean };
          }[];
          expect(
            modifiers.some(
              modifier => modifier.$type === 'fixedSize' && modifier.args?.horizontal !== false
            )
          ).toBe(false);
        }
      }
    }
    // The working timer and the quiet line are both on the cards above.
    expect(seen).toBeGreaterThan(0);
  });
});

describe('session card layout: surfaces', () => {
  it('keeps the compact island on the state and its time, and the minimal one on the dot', () => {
    const { compactTrailing, minimal } = render(BASE);
    expect(collect(compactTrailing).map(item => item.kind)).toContain('Circle');
    expect(collect(minimal).map(item => item.kind)).toEqual(['HStack', 'Circle']);
  });

  it('paints the idle dot with the muted ink in both schemes', () => {
    const idle: State = { ...BASE, statusKind: 'idle' };
    const dotInk = (node: unknown) =>
      (
        (collect(node).find(item => item.kind === 'Circle')?.props.modifiers ?? []) as {
          $type: string;
          args?: unknown;
        }[]
      ).find(modifier => modifier.$type === 'foregroundStyle')?.args;
    expect(dotInk(render(idle).banner)).toBe('#6F6A61');
    expect(dotInk(render(idle, { colorScheme: 'dark' }).banner)).toBe('#8A8680');
    // The Dynamic Island is always black, so it takes the dark muted ink too.
    expect(dotInk(render(idle).minimal)).toBe('#8A8680');
  });

  it('carries the same status label spoken on every surface', () => {
    const label = (node: unknown) =>
      collect(node)
        .flatMap(item => {
          const raw = item.props.modifiers;
          return Array.isArray(raw) ? raw : [];
        })
        .map(modifier => modifier as { $type?: string; args?: unknown })
        .find(modifier => modifier.$type === 'accessibilityLabel')?.args;
    const state = render({
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a'.repeat(64),
      permissionCommand: 'pnpm test',
    });
    expect(String(label(state.banner))).toContain('Needs input');
    expect(String(label(state.banner))).toContain('Wants to run pnpm test');
  });

  it('renders the whole card in the expanded island with the diff and the cost', () => {
    const { expandedBottom } = render({
      ...BASE,
      changes: { files: 4, added: 120, removed: 30 },
      costMicrodollars: 120_000,
    });
    const shown = texts(expandedBottom);
    expect(shown).toContain('+120');
    expect(shown).toContain('−30');
    expect(shown).toContain('$0.12');
    // The diff line prints its own label; the outcome line owns none on a
    // working card, so the number of files prints once.
    expect(shown).toContain('4');
  });

  it('draws the plan bar in the expanded island from plain shapes', () => {
    const banner = render({ ...BASE, plan: { done: 3, total: 4, current: null } }).expandedBottom;
    const kinds = collect(banner).map(item => item.kind);
    expect(kinds).not.toContain('ProgressView');
    const segments = collect(banner).filter(item => item.kind === 'RoundedRectangle');
    const widths = segments.map(segment => {
      const modifiers = segment.props.modifiers as { $type: string; args?: { width?: number } }[];
      return modifiers.find(modifier => modifier.$type === 'frame')?.args?.width;
    });
    // The track and the filled three quarters of it.
    expect(widths).toEqual([64, 48]);
    // An empty plan draws the track alone.
    const empty = render({ ...BASE, plan: { done: 0, total: 4, current: null } }).expandedBottom;
    expect(collect(empty).filter(item => item.kind === 'RoundedRectangle')).toHaveLength(1);
  });

  it('fits the permission controls inside the card at the four-side padding', () => {
    const { banner } = render({
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a'.repeat(64),
      permissionCommand: 'pnpm --filter web exec next build --no-lint',
    });
    // The card keeps its equal 16 pt inset.
    const root = element(banner);
    expect(root).not.toBeNull();
    const padding = (
      root?.props.modifiers as { $type: string; args?: unknown }[] | undefined
    )?.find(modifier => modifier.$type === 'padding');
    expect(padding?.args).toEqual({ all: 16 });
    // No control reserves a minimum width: each pill takes its label's width.
    const frames = collect(banner).flatMap(item =>
      ((item.props.modifiers ?? []) as { $type: string; args?: { minWidth?: number } }[]).filter(
        modifier => modifier.$type === 'frame' && modifier.args?.minWidth !== undefined
      )
    );
    expect(frames).toEqual([]);
    // The command truncates at the end instead of holding its full width.
    const command = collect(banner).find(
      item =>
        item.kind === 'Text' &&
        item.props.children === 'pnpm --filter web exec next build --no-lint'
    );
    const commandModifiers = (command?.props.modifiers ?? []) as { $type: string }[];
    expect(commandModifiers.map(modifier => modifier.$type)).not.toContain('fixedSize');
    // The status label still never truncates.
    const label = collect(banner).find(item => item.props.children === 'Needs input');
    expect(((label?.props.modifiers ?? []) as { $type: string }[]).map(m => m.$type)).toContain(
      'fixedSize'
    );
  });

  it('keeps the approve and open targets for a press on the expanded card', () => {
    const state: State = {
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a'.repeat(64),
      permissionCommand: 'pnpm test',
    };
    const { banner, expandedBottom } = render(state);
    const buttons = collect(expandedBottom).filter(item => item.kind === 'Button');
    expect(buttons.map(button => button.props.target)).toEqual(['approve']);
    expect(collect(expandedBottom).some(item => item.kind === 'Link')).toBe(true);
    expect(collect(banner).some(item => item.kind === 'Button')).toBe(false);
    expect(collect(banner).some(item => item.kind === 'Link')).toBe(true);
  });

  it('routes every Approve button through the baked approve target', () => {
    const approveTarget = 'approve-from-copy';
    const layout = renderWithCopy({ approveTarget })({
      ...BASE,
      statusKind: 'needsInput',
      awaitingPermission: true,
      approvalKey: 'a'.repeat(64),
      permissionCommand: 'pnpm test',
    });
    for (const surface of [layout.banner, layout.bannerSmall]) {
      expect(collect(surface).filter(item => item.kind === 'Button')).toEqual([]);
      expect(collect(surface).some(item => item.kind === 'Link')).toBe(true);
    }
    const buttons = collect(layout.expandedBottom).filter(item => item.kind === 'Button');
    expect(buttons.map(button => button.props)).toMatchObject([
      { target: approveTarget, openAppWhenRun: true },
    ]);
  });
});
