import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type BackgroundActivityInventory,
  type BackgroundJob,
} from '@kilocode/session-ingest-contracts';
import {
  type BackgroundActivityState,
  selectBackgroundActivity,
} from '@kilocode/cloud-agent-sdk/background-activity';

import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';

import {
  BackgroundActivityIndicator,
  formatBackgroundElapsed,
  isBackgroundActivityVisible,
  summarizeBackgroundActivity,
} from './background-activity-indicator';

vi.mock('react-native', () => ({
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  View: 'View',
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) => {
      if (key === 'common.listJoiner') {
        return ', ';
      }
      if (key === 'common.running') {
        return 'Running';
      }
      if (key === 'glanceable.needsInput') {
        return 'Needs input';
      }
      if (options?.count !== undefined) {
        return `${key}:${options.count}`;
      }
      return key;
    },
  }),
}));
vi.mock('@/lib/a11y/motion', () => ({
  useMotionPolicy: () => ({ reducedMotion: false, scrollAnimated: true }),
  selectReducedMotionEntrance: <T>(_reducedMotion: boolean, entrance: T) => entrance,
}));
vi.mock('@/lib/a11y/tap-target', () => ({ TOUCH_TARGET_CLASS: 'min-h-[44px]' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ warn: '#956011', mutedForeground: '#6f6a61', foreground: '#14130f' }),
}));
vi.mock('@/lib/screen-insets', () => ({
  useDetailScreenBottomPadding: () => 32,
  useSideInsetStyle: () => undefined,
}));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | false | null | undefined)[]) => classes.filter(Boolean).join(' '),
}));
vi.mock('@/components/ui/sheet', () => ({ Sheet: 'Sheet' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/empty-state', async () => {
  const { createElement: createNode } = await import('react');
  return {
    EmptyState: (props: { action?: unknown }) =>
      createNode('EmptyState', props as Record<string, unknown>, props.action as never),
    StateAction: 'StateAction',
  };
});
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Bot: 'Bot',
  ChevronDown: 'ChevronDown',
  RefreshCw: 'RefreshCw',
  Terminal: 'Terminal',
  Workflow: 'Workflow',
}));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/agents/session-provider', () => ({
  useSessionManager: () => {
    throw new Error('Session manager is not used directly in these tests');
  },
}));
vi.mock('jotai', () => ({
  useAtomValue: (atom: { value: unknown }) => atom.value,
}));

const ROOT_SESSION_ID = 'ses_root';
const CHILD_SESSION_ID = 'ses_child';
const GRANDCHILD_SESSION_ID = 'ses_grandchild';

const AGENT_JOB: BackgroundJob = {
  id: 'job_agent',
  kind: 'subagent',
  sessionID: ROOT_SESSION_ID,
  childSessionID: CHILD_SESSION_ID,
  agent: 'explore',
  description: 'Inspect commands',
  status: 'running',
  time: { started: 1000 },
};

const SHELL_JOB: BackgroundJob = {
  id: 'job_shell',
  kind: 'shell',
  sessionID: CHILD_SESSION_ID,
  shellID: 'shell_1',
  command: 'pnpm test',
  title: 'Run tests',
  status: 'running',
  time: { started: 1000 },
};

const WAITING_JOB: BackgroundJob = {
  id: 'job_waiting',
  kind: 'subagent',
  sessionID: CHILD_SESSION_ID,
  childSessionID: GRANDCHILD_SESSION_ID,
  agent: 'code',
  description: '',
  status: 'running',
  time: { started: 1000 },
};

function inventory(): BackgroundActivityInventory {
  return {
    sessionID: ROOT_SESSION_ID,
    sessions: [
      { id: ROOT_SESSION_ID },
      { id: CHILD_SESSION_ID, parentID: ROOT_SESSION_ID, title: 'Explore' },
      { id: GRANDCHILD_SESSION_ID, parentID: ROOT_SESSION_ID },
    ],
    jobs: [AGENT_JOB, SHELL_JOB, WAITING_JOB],
    waits: [{ sessionID: GRANDCHILD_SESSION_ID, kind: 'question' }],
  };
}

function rowWithLabel(renderer: TestRenderer.ReactTestRenderer, label: string) {
  return renderer.root
    .findAllByType('RowFrame' as never)
    .find(row => row.findAllByType('Text' as never).some(text => text.props.children === label));
}

function mount(state: BackgroundActivityState, options: { defaultOpen?: boolean } = {}) {
  const onRetry = vi.fn();
  const onOpenChildSession = vi.fn();
  const handleRetry = () => {
    onRetry();
  };
  const handleOpenChildSession = (childSessionId: string, childTitle: string) => {
    onOpenChildSession(childSessionId, childTitle);
  };
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      createElement(BackgroundActivityIndicator, {
        state,
        onRetry: handleRetry,
        onOpenChildSession: handleOpenChildSession,
        ...(options.defaultOpen === undefined ? {} : { defaultOpen: options.defaultOpen }),
      })
    );
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('the indicator did not render');
  }
  return { renderer, onRetry, onOpenChildSession };
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('background activity helpers', () => {
  it('counts running agents, shells, and waiting work separately', () => {
    const items = selectBackgroundActivity(inventory());
    expect(summarizeBackgroundActivity(items)).toEqual({ agents: 1, shells: 1, waiting: 1 });
  });

  it('hides inactive states and current inventories with no running work', () => {
    const items = selectBackgroundActivity(inventory());
    expect(isBackgroundActivityVisible({ status: 'inactive' }, [])).toBe(false);
    expect(
      isBackgroundActivityVisible(
        { status: 'current', inventory: { ...inventory(), jobs: [], waits: [] } },
        []
      )
    ).toBe(false);
    expect(isBackgroundActivityVisible({ status: 'current', inventory: inventory() }, items)).toBe(
      true
    );
    expect(isBackgroundActivityVisible({ status: 'loading' }, [])).toBe(true);
    expect(isBackgroundActivityVisible({ status: 'unavailable' }, [])).toBe(true);
  });

  it('formats elapsed time in seconds and minutes', () => {
    expect(formatBackgroundElapsed(1000, 1000 + 59_000)).toBe('59s');
    expect(formatBackgroundElapsed(1000, 1000 + 60_000)).toBe('1m');
    expect(formatBackgroundElapsed(5000, 1000)).toBe('0s');
  });
});

describe('BackgroundActivityIndicator', () => {
  it('renders nothing when inactive or when a current inventory has no running work', () => {
    const inactive = mount({ status: 'inactive' });
    expect(inactive.renderer.toJSON()).toBeNull();

    const emptyInventory: BackgroundActivityInventory = {
      sessionID: ROOT_SESSION_ID,
      sessions: [{ id: ROOT_SESSION_ID }],
      jobs: [],
      waits: [],
    };
    const empty = mount({ status: 'current', inventory: emptyInventory });
    expect(empty.renderer.toJSON()).toBeNull();
  });

  it('shows the activity pill and opens the sheet with unified elements', () => {
    const { renderer } = mount({ status: 'current', inventory: inventory() });
    const pill = renderer.root.findByProps({ testID: 'background-activity-pill' });
    expect(pill.props.accessibilityRole).toBe('button');
    expect(String(pill.props.className)).toContain(TOUCH_TARGET_CLASS);

    const sheet = renderer.root.findByType('Sheet' as never);
    expect(sheet.props.visible).toBe(false);
    expect(sheet.props.dismissGestures).toBe(false);
    expect(sheet.props.snapPoints).toBeUndefined();

    act(() => {
      (pill.props.onPress as () => void)();
    });
    const opened = renderer.root.findByType('Sheet' as never);
    expect(opened.props.visible).toBe(true);
    const header = renderer.root.findByType('SheetHeader' as never);
    expect(header.props.variant).toBe('close');
    expect(header.props.underHandle).toBe(true);
    expect(header.props.topInset).toBe('never');
    const scroll = renderer.root.findByType('ScrollView' as never);
    expect(String(scroll.props.className)).toContain('max-h-96');
    expect(String(scroll.props.className)).toContain('shrink');
  });

  it('closes the sheet and opens the child transcript from a subagent row', () => {
    const { renderer, onOpenChildSession } = mount(
      { status: 'current', inventory: inventory() },
      { defaultOpen: true }
    );
    expect(renderer.root.findByType('Sheet' as never).props.visible).toBe(true);
    const subagent = rowWithLabel(renderer, 'Inspect commands');
    if (!subagent) {
      throw new Error('missing subagent row');
    }
    expect(subagent.props.trailing).toEqual({ kind: 'chevron' });
    expect(subagent.props.accessibilityRole).toBe('button');
    act(() => {
      (subagent.props.onPress as () => void)();
    });
    expect(onOpenChildSession).toHaveBeenCalledWith(CHILD_SESSION_ID, 'Inspect commands');
    expect(renderer.root.findByType('Sheet' as never).props.visible).toBe(false);
  });

  it('renders shell rows as static rows with the command in a mono second subtitle', () => {
    const { renderer } = mount(
      { status: 'current', inventory: inventory() },
      { defaultOpen: true }
    );
    const shell = rowWithLabel(renderer, 'Run tests');
    if (!shell) {
      throw new Error('missing shell row');
    }
    expect(shell.props.onPress).toBeUndefined();
    expect(shell.props.trailing).toBeUndefined();
    const command = shell
      .findAllByType('Text' as never)
      .find(text => text.props.children === 'pnpm test');
    expect(command?.props.variant).toBe('mono');
  });

  it('shows skeleton rows while loading', () => {
    const { renderer } = mount({ status: 'loading' }, { defaultOpen: true });
    expect(renderer.root.findAllByType('RowSkeleton' as never)).toHaveLength(3);
    expect(renderer.root.findAllByType('EmptyState' as never)).toHaveLength(0);
  });

  it('offers retry while unavailable and keeps the sheet open', () => {
    const { renderer, onRetry } = mount({ status: 'unavailable' }, { defaultOpen: true });
    expect(renderer.root.findAllByType('EmptyState' as never)).toHaveLength(1);
    const action = renderer.root.findByType('StateAction' as never);
    expect(action.props.label).toBe('common.retry');
    act(() => {
      (action.props.onPress as () => void)();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(renderer.root.findByType('Sheet' as never).props.visible).toBe(true);
  });

  it('ticks elapsed time only while the sheet is open and clears on unmount', () => {
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const { renderer } = mount({ status: 'current', inventory: inventory() });
    expect(setIntervalSpy).not.toHaveBeenCalled();

    const pill = renderer.root.findByProps({ testID: 'background-activity-pill' });
    act(() => {
      (pill.props.onPress as () => void)();
    });
    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy.mock.calls[0]?.[1]).toBe(10_000);

    act(() => {
      renderer.unmount();
    });
    expect(clearIntervalSpy).toHaveBeenCalled();
  });
});
