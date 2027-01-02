import {
  collect,
  element,
  mockComponent,
  mockModifier,
  type Rendered,
  texts,
} from './swift-ui-test-utils';

import { buildGlanceableSnapshot } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { describe, expect, it, vi } from 'vitest';

import { type LiveActivityEnvironment } from 'expo-widgets';

import { activeAgentsLiveActivityLayout, LIVE_ACTIVITY_NAME } from './active-agents-live-activity';
import { buildGlanceableLiveActivityContentState } from './view-props';

describe('Live Activity registration', () => {
  it('uses the shared Active Agents Live Activity name', () => {
    expect(LIVE_ACTIVITY_NAME).toBe('ActiveAgentsLiveActivity');
  });
});

vi.mock('expo-widgets', () => ({ createLiveActivity: () => ({}), widgetsDirectory: '' }));
vi.mock('@expo/ui/swift-ui', () => ({
  Button: mockComponent('Button'),
  Circle: mockComponent('Circle'),
  HStack: mockComponent('HStack'),
  Image: mockComponent('Image'),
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
  padding: mockModifier('padding'),
  resizable: mockModifier('resizable'),
  shapes: { capsule: () => ({}) },
}));
vi.mock('@/i18n', () => ({ i18n: { on: vi.fn(), t: (key: string) => key } }));

type State = Parameters<typeof activeAgentsLiveActivityLayout>[0];

const buttons = (node: unknown) => collect(node).filter(item => item.kind === 'Button');

const UPDATED_AT = new Date().toISOString();
const ENVIRONMENT: LiveActivityEnvironment = { colorScheme: 'light' };

function render(state: State, environment: LiveActivityEnvironment = ENVIRONMENT) {
  return activeAgentsLiveActivityLayout(state, environment);
}

/**
 * Render with baked copy. No widget transform runs under vitest, so the copy
 * placeholder stays a literal and the layout parses the empty fallback; this
 * hands the layout `copy` for that one parse instead.
 */
function renderWithCopy(copy: Record<string, string>) {
  return (state: State) => {
    const parse = JSON.parse.bind(JSON);
    const spy = vi
      .spyOn(JSON, 'parse')
      .mockImplementation((text: string, reviver?: Parameters<typeof JSON.parse>[1]) =>
        text === '{}' ? { ...copy } : parse(text, reviver)
      );
    try {
      return activeAgentsLiveActivityLayout(state, ENVIRONMENT);
    } finally {
      spy.mockRestore();
    }
  };
}

const PERMISSION: State = {
  status: 'happy',
  needsInput: 2,
  needsApproval: 1,
  running: 3,
  scheduled: 1,
  idle: 0,
  updatedAt: UPDATED_AT,
  canApprove: true,
  approveSessionId: 'ses_1',
  approvePermissionId: 'perm_1',
};

describe('Live Activity Lock Screen card (round 7)', () => {
  it('draws the header, the status row, no Approve, and the other counts', () => {
    const { banner } = render(PERMISSION);
    expect(texts(banner)).toEqual(['Checked', '2', 'Needs input', '3 Working · 1 Scheduled']);
    expect(buttons(banner)).toEqual([]);
    expect(collect(banner).some(item => item.props.dateStyle === 'time')).toBe(true);
  });

  it('never renders an Approve control while a permission waits or is in flight', () => {
    for (const state of [PERMISSION, { ...PERMISSION, approving: true }]) {
      const { banner, bannerSmall, expandedBottom } = render(state);
      for (const surface of [banner, bannerSmall, expandedBottom]) {
        expect(buttons(surface)).toEqual([]);
        expect(texts(surface)).not.toContain('Approve');
      }
    }
  });

  it('prints the failure line instead of the other counts without an Approve control', () => {
    const notice = "Couldn't approve. Tap Approve to try again.";
    const { banner } = render({ ...PERMISSION, notice });
    expect(texts(banner)).toContain(notice);
    expect(texts(banner)).not.toContain('3 Working · 1 Scheduled');
    expect(buttons(banner)).toEqual([]);
  });

  it('offers no Approve in any aggregate state', () => {
    const offered = (state: State) => buttons(render(state).banner).length > 0;
    expect(offered(PERMISSION)).toBe(false);
    expect(offered({ ...PERMISSION, canApprove: false })).toBe(false);
    expect(offered({ ...PERMISSION, needsApproval: 0, canApprove: undefined })).toBe(false);
    expect(
      offered({
        ...PERMISSION,
        approveSessionId: '' as unknown as string,
        approvePermissionId: null as unknown as string,
      })
    ).toBe(false);
    expect(offered({ ...PERMISSION, needsInput: 0, needsApproval: 0 })).toBe(false);
  });

  it('drops the bottom line for a lone question and prints Next run for scheduled only', () => {
    const question = render({ status: 'happy', needsInput: 1, updatedAt: UPDATED_AT }).banner;
    expect(texts(question)).toEqual(['Checked', '1', 'Needs input']);
    const scheduled = render({
      status: 'happy',
      scheduled: 2,
      scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
      updatedAt: UPDATED_AT,
    }).banner;
    expect(texts(scheduled)).toContain('Next run');
  });

  it('says Last known on a stale card and prints no time without updatedAt', () => {
    expect(texts(render({ ...PERMISSION, status: 'stale' }).banner)).toContain('Last known ·');
    expect(texts(render(PERMISSION, { colorScheme: 'dark', isStale: true }).banner)).toContain(
      'Last known ·'
    );
    const legacy = render({ ...PERMISSION, updatedAt: undefined }).banner;
    expect(texts(legacy)).not.toContain('Checked');
  });

  it('parses PostgreSQL and date-only timestamps and omits invalid date-only values', () => {
    const postgres = render({
      status: 'happy',
      scheduled: 1,
      updatedAt: '2026-10-12 10:00:00.000+00',
      scheduledAt: '2026-10-12 11:00:00.000+00',
    }).banner;
    expect(texts(postgres)).toContain('Checked');
    expect(texts(postgres)).toContain('Next run');
    const dateOnly = render({
      status: 'happy',
      scheduled: 1,
      updatedAt: '2026-10-12',
      scheduledAt: '2026-10-13',
    }).banner;
    expect(texts(dateOnly)).toContain('Checked');
    expect(texts(dateOnly)).toContain('Next run');
    const invalid = render({
      status: 'happy',
      scheduled: 1,
      updatedAt: '2026-02-30',
      scheduledAt: '2026-02-30',
    }).banner;
    expect(texts(invalid)).not.toContain('Checked');
    expect(texts(invalid)).not.toContain('Next run');
  });

  it('omits malformed non-string timestamps instead of throwing', () => {
    const malformed = render({
      status: 'happy',
      scheduled: 1,
      updatedAt: 1_750_000_000_000 as unknown as string,
      scheduledAt: { bad: true } as unknown as string,
    }).banner;
    expect(texts(malformed)).not.toContain('Checked');
    expect(texts(malformed)).not.toContain('Next run');
  });

  it('follows baked statusRank for rows, primary, other counts, and speech', () => {
    const layout = renderWithCopy({ statusRank: 'idle,scheduled,running,needsInput' })(PERMISSION);
    expect(texts(layout.banner)).toEqual([
      'Checked',
      '1',
      'Scheduled',
      '3 Working · 2 Needs input',
    ]);
    expect(texts(layout.expandedBottom)).toContain('3 Working · 2 Needs input');
    const spokenLabels = collect(layout.banner)
      .flatMap(item => (Array.isArray(item.props.modifiers) ? item.props.modifiers : []))
      .filter((modifier: { $type?: string }) => modifier.$type === 'accessibilityLabel')
      .map((modifier: { args?: unknown }) => modifier.args);
    expect(spokenLabels).toContain('0 Idle, 1 Scheduled, 3 Working, 2 Needs input, Open agents');
  });

  it('keeps the spoken count block free of buttons', () => {
    const combined = collect(render(PERMISSION).banner).filter(item =>
      (Array.isArray(item.props.modifiers) ? item.props.modifiers : []).some(
        (modifier: { $type?: string; args?: unknown }) =>
          modifier.$type === 'accessibilityElement' && modifier.args === 'combine'
      )
    );
    expect(combined).toHaveLength(1);
    expect(buttons(combined[0])).toEqual([]);
  });

  it('paints the card background from the colour scheme', () => {
    const tint = (scheme: 'light' | 'dark') =>
      collect(render(PERMISSION, { colorScheme: scheme }).banner)
        .flatMap(item => (Array.isArray(item.props.modifiers) ? item.props.modifiers : []))
        .find((modifier: { $type?: string }) => modifier.$type === 'activityBackgroundTint');
    expect(tint('light')).toEqual({ $type: 'activityBackgroundTint', args: '#FBFAF5' });
    expect(tint('dark')).toEqual({ $type: 'activityBackgroundTint', args: '#17171A' });
  });

  it('paints the idle dot with the muted ink in both schemes', () => {
    const idle: State = {
      ...PERMISSION,
      needsInput: 0,
      needsApproval: 0,
      running: 0,
      scheduled: 0,
      idle: 1,
    };
    const firstDot = (node: unknown) => collect(node).find(item => item.kind === 'Circle') ?? null;
    expect(modifierArgs(firstDot(render(idle).banner), 'foregroundStyle')).toBe('#6F6A61');
    expect(
      modifierArgs(firstDot(render(idle, { colorScheme: 'dark' }).banner), 'foregroundStyle')
    ).toBe('#8A8680');
    // The Dynamic Island is always black, so it takes the dark muted ink too.
    expect(modifierArgs(firstDot(render(idle).minimal), 'foregroundStyle')).toBe('#8A8680');
  });
});

type Modifier = { $type: string; args?: unknown };
const modifierArgs = (item: Rendered | null, type: string) =>
  ((item?.props.modifiers ?? []) as Modifier[]).find(modifier => modifier.$type === type)?.args;

describe('Live Activity Dynamic Type', () => {
  it('grows the Lock Screen card up to xLarge and keeps the island at the default size', () => {
    const layout = render(PERMISSION);
    expect(modifierArgs(element(layout.banner), 'dynamicTypeSize')).toEqual({ max: 'xLarge' });
    expect(modifierArgs(element(layout.bannerSmall), 'dynamicTypeSize')).toBe('large');
    expect(modifierArgs(element(layout.expandedBottom), 'dynamicTypeSize')).toBe('large');
    // Every text run on the card follows a text style; only the count keeps a fixed size.
    for (const item of collect(layout.banner).filter(entry => entry.kind === 'Text')) {
      const font = modifierArgs(item, 'font');
      if (item.props.children === '2') {
        expect(font).toEqual({ size: 36, weight: 'bold' });
      } else {
        expect(font, String(item.props.children)).toHaveProperty('textStyle');
      }
    }
  });
});

describe('Live Activity Dynamic Island (round 7)', () => {
  it('draws the dot and count in compact and minimal, capping minimal at 99+', () => {
    const layout = render({ ...PERMISSION, needsInput: 120 });
    expect(texts(layout.compactTrailing)).toEqual(['120']);
    expect(texts(layout.minimal)).toEqual(['99+']);
    for (const surface of [layout.compactLeading, layout.compactTrailing, layout.minimal]) {
      expect(buttons(surface)).toEqual([]);
    }
  });

  it('repeats the card without Approve in the expanded island', () => {
    const { expandedBottom } = render(PERMISSION);
    expect(texts(expandedBottom)).toContain('3 Working · 1 Scheduled');
    expect(buttons(expandedBottom)).toEqual([]);
  });

  it('draws the real Kilo mark on the card, compact, and expanded presentations', () => {
    const layout = render(PERMISSION);
    for (const surface of [layout.banner, layout.compactLeading, layout.expandedBottom]) {
      const marks = collect(surface).filter(item => item.kind === 'Image');
      expect(marks.map(item => item.props.uiImage)).toEqual(['__KILO_WIDGET_LOGO_URI__']);
    }
  });
});

describe('Live Activity aggregate controls', () => {
  it('renders no Approve button even with a baked target and bound ids', () => {
    const layout = renderWithCopy({ approveTarget: 'approve-from-copy' })(PERMISSION);
    for (const surface of [layout.banner, layout.bannerSmall, layout.expandedBottom]) {
      expect(buttons(surface)).toEqual([]);
      expect(texts(surface)).not.toContain('Approve');
    }
  });

  it('renders no Approve button for special characters in the bound ids', () => {
    const layout = render({
      ...PERMISSION,
      approveSessionId: 'ses:1 /?&',
      approvePermissionId: 'perm:%1+&',
    });
    for (const surface of [layout.banner, layout.bannerSmall, layout.expandedBottom]) {
      expect(buttons(surface)).toEqual([]);
    }
  });
});

describe('Live Activity content state', () => {
  it('carries the counts, the checked time, and the ISO wake', () => {
    const snapshot = buildGlanceableSnapshot({
      sessions: [{ status: 'scheduled', scheduledAt: '2026-09-24T09:00:00.000Z' }],
      userId: 'u1',
      organizationId: null,
      now: Date.parse('2026-01-02T00:00:00.000Z'),
    });
    const contentState = buildGlanceableLiveActivityContentState(snapshot);
    expect(contentState.scheduled).toBe(1);
    expect(contentState.scheduledAt).toBe('2026-09-24T09:00:00.000Z');
    expect(contentState.updatedAt).toBe('2026-01-02T00:00:00.000Z');
  });
});
