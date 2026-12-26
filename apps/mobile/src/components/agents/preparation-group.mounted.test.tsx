/* eslint-disable max-lines -- the group's disclosure, step and error states each carry their own mounted assertions. */
import '@/i18n';
import { createElement } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { type PreparationAttempt, type PreparationStepSnapshot } from '@kilocode/cloud-agent-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { PreparationGroup } from './preparation-group';

const accessibilityMock = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
}));

const platformMock = vi.hoisted(() => ({
  OS: 'ios' as 'ios' | 'android',
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: accessibilityMock,
  Platform: platformMock,
  Pressable: 'Pressable',
  View: 'View',
}));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Check: 'Check',
  ChevronDown: 'ChevronDown',
  ChevronUp: 'ChevronUp',
  Square: 'Square',
  Terminal: 'Terminal',
}));
vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalChevronRight: 'DirectionalChevronRight',
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({
    mutedForeground: '#999999',
    good: '#3FA34D',
    destructive: '#BE4E3F',
  }),
}));
// The real block pulls in react-native-gesture-handler's Flow source, which the
// node project cannot parse; the phase rows under test carry no output tail.
vi.mock('./mono-scroll-block', () => ({ MonoScrollBlock: 'MonoScrollBlock' }));

function phaseStep(overrides: Partial<PreparationStepSnapshot> = {}): PreparationStepSnapshot {
  return {
    id: 'step-1',
    key: 'workspace_setup',
    kind: 'phase',
    label: 'workspace setup',
    status: 'running',
    startedAt: 1,
    revision: 1,
    ...overrides,
  };
}

function attemptWithStep(step: PreparationStepSnapshot): PreparationAttempt {
  return {
    id: 'attempt-1',
    triggerMessageId: 'msg-1',
    status: 'running',
    startedAt: 1,
    revision: 1,
    steps: [step],
  };
}

async function mountGroup(attempt: PreparationAttempt): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    await Promise.resolve();
    ref.current = TestRenderer.create(createElement(PreparationGroup, { attempt }));
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

function textValues(root: TestRenderer.ReactTestInstance): unknown[] {
  return root
    .findAll(node => typeof node.type === 'string' && (node.type as string) === 'Text')
    .map(node => node.props.children);
}

describe('PreparationGroup command failures', () => {
  it('names a start command by its command text, not the setup-command wording', async () => {
    const phase = phaseStep({
      id: 'start',
      key: 'start_commands',
      label: 'start commands',
      status: 'completed',
    });
    const command = phaseStep({
      id: 'start-command',
      key: 'start_commands',
      kind: 'setup_command',
      label: 'Start command 1',
      command: 'pnpm dev:start',
      commandIndex: 0,
      parentStepId: 'start',
      status: 'failed',
      exitCode: 1,
      safeError: 'Start command 1 failed',
    });
    const renderer = await mountGroup({
      ...attemptWithStep(phase),
      status: 'completed',
      completedAt: 13_400,
      steps: [phase, command],
    });

    const texts = textValues(renderer.root);
    expect(texts).toContain('pnpm dev:start');
    expect(texts).not.toContain('Setup command 1');
    expect(texts).toContain('Exit code: 1');

    act(() => {
      renderer.unmount();
    });
  });
});

describe('PreparationGroup phase label', () => {
  it('renders the catalog name for the phase key, not the server label', async () => {
    const renderer = await mountGroup(attemptWithStep(phaseStep()));

    const texts = textValues(renderer.root);
    expect(texts).toContain('Workspace setup');
    expect(texts).not.toContain('workspace setup');

    act(() => {
      renderer.unmount();
    });
  });

  it('renders a generic name for a phase key the app does not know', async () => {
    const renderer = await mountGroup(
      attemptWithStep(phaseStep({ key: 'a_new_phase', label: 'a new phase' }))
    );

    const texts = textValues(renderer.root);
    expect(texts).toContain('Environment setup');
    expect(texts).not.toContain('a new phase');

    act(() => {
      renderer.unmount();
    });
  });

  it('starts a step detail under the step title, past its caret and status columns', async () => {
    const renderer = await mountGroup(
      attemptWithStep(phaseStep({ latestDetail: 'Checking out branch' }))
    );

    const detail = renderer.root.find(
      node =>
        typeof node.type === 'string' &&
        (node.type as string) === 'Text' &&
        node.props.children === 'Checking out branch'
    );
    // The details column sits after two leading slots, the caret's 14 and the
    // status mark's 16, in the same `gap-2` row the step's title starts in.
    const column = renderer.root.find(
      node =>
        node.props.className === 'flex-row gap-2' &&
        node.findAll(child => child === detail).length > 0
    );
    const slots = column.children
      .filter((child): child is TestRenderer.ReactTestInstance => typeof child !== 'string')
      .slice(0, 2)
      .map(slot => (slot.props.style as { width?: number } | undefined)?.width);
    expect(slots).toEqual([14, 16]);

    act(() => {
      renderer.unmount();
    });
  });
});

const INCOMPLETE_TEXT =
  'Session restore incomplete: 2 of 5 files were not restored (the patch did not apply). Missing: a.ts, b.ts';

function incompleteStep(overrides: Partial<PreparationStepSnapshot>): PreparationStepSnapshot {
  return {
    id: 'step-1',
    key: 'workspace_setup',
    kind: 'phase',
    label: 'workspace setup',
    status: 'completed',
    startedAt: 1000,
    revision: 1,
    ...overrides,
  };
}

function restoreAttempt(overrides: Partial<PreparationAttempt>): PreparationAttempt {
  return {
    id: 'attempt-1',
    triggerMessageId: 'message-1',
    status: 'completed',
    startedAt: 1000,
    revision: 1,
    steps: [],
    ...overrides,
  };
}

const INCOMPLETE_ATTEMPT = restoreAttempt({
  status: 'completed',
  completedAt: 13_400,
  steps: [
    incompleteStep({ id: 'restore', key: 'workspace_restore', status: 'completed' }),
    incompleteStep({
      id: 'incomplete',
      key: 'restore_incomplete',
      label: 'Session restore incomplete',
      status: 'failed',
      safeError: INCOMPLETE_TEXT,
    }),
  ],
});

function politeStatusNodes(renderer: TestRenderer.ReactTestRenderer) {
  return renderer.root.findAll(node => node.props.accessibilityLiveRegion === 'polite');
}

function announcements(): string[] {
  return accessibilityMock.announceForAccessibility.mock.calls.map(call => call[0] as string);
}

beforeEach(() => {
  platformMock.OS = 'ios';
  accessibilityMock.announceForAccessibility.mockClear();
});

type Mount = Awaited<ReturnType<typeof renderWithProviders>>;

async function mount(candidate: PreparationAttempt) {
  const mounted: Mount = await renderWithProviders(
    createElement(PreparationGroup, { attempt: candidate })
  );
  const group = () => {
    const node = mounted.renderer.root.findAllByType('Pressable')[0];
    if (!node) {
      throw new Error('PreparationGroup pressable not found');
    }
    return node;
  };
  const renderedTextValues = () =>
    mounted.renderer.root
      .findAllByType('Text')
      .flatMap(node => node.children)
      .filter((child): child is string => typeof child === 'string');
  const updateGroup = (next: PreparationAttempt) => {
    act(() => {
      mounted.renderer.update(
        createElement(
          QueryClientProvider,
          { client: mounted.queryClient },
          createElement(PreparationGroup, { attempt: next })
        )
      );
    });
  };
  return { ...mounted, group, renderedTextValues, update: updateGroup };
}

const WORKSPACE_RESET_TEXT =
  'Your workspace files were reset because the workspace was not used for 14 days. This session started on a fresh VM.';

const WORKSPACE_RESET_ATTEMPT = restoreAttempt({
  status: 'completed',
  completedAt: 13_400,
  steps: [
    incompleteStep({
      id: 'reset',
      key: 'workspace_reset',
      label: 'workspace reset',
      status: 'completed',
      latestDetail: WORKSPACE_RESET_TEXT,
    }),
  ],
});

describe('PreparationGroup workspace reset notice', () => {
  it('shows the reset notice instead of the generic completion title', async () => {
    const mounted = await mount(WORKSPACE_RESET_ATTEMPT);
    expect(mounted.group().props.accessibilityLabel).toBe(WORKSPACE_RESET_TEXT);
    expect(mounted.renderedTextValues()).toContain(WORKSPACE_RESET_TEXT);
    expect(mounted.renderedTextValues()).not.toContain('Preparation complete');
    expect(mounted.renderer.root.findAllByType('Check')).toHaveLength(1);
    mounted.unmount();
  });

  it('lets a terminal failure outrank the reset notice', async () => {
    const mounted = await mount(
      restoreAttempt({
        status: 'failed',
        safeError: 'Setup command failed',
        steps: WORKSPACE_RESET_ATTEMPT.steps,
      })
    );
    expect(mounted.group().props.accessibilityLabel).toBe('Preparation failed');
    expect(mounted.renderedTextValues()).not.toContain(WORKSPACE_RESET_TEXT);
    mounted.unmount();
  });
});

describe('PreparationGroup incomplete restore', () => {
  it('shows the restore status and warning icon instead of the green completion', async () => {
    const mounted = await mount(INCOMPLETE_ATTEMPT);
    expect(mounted.group().props.accessibilityLabel).toBe('Session restore incomplete');
    expect(mounted.group().findAllByType('Check')).toHaveLength(0);
    expect(mounted.group().findAllByType('AlertCircle')).toHaveLength(1);
    mounted.unmount();
  });

  it('keeps the report out of the one-line header and in the expanded body', async () => {
    const mounted = await mount(INCOMPLETE_ATTEMPT);
    expect(mounted.group().props.accessibilityState).toEqual({ expanded: true });
    expect(mounted.renderedTextValues()).toContain(
      '2 of 5 files were not restored (the patch did not apply). Missing: a.ts, b.ts'
    );
    expect(mounted.renderedTextValues()).not.toContain(INCOMPLETE_TEXT);
    expect(mounted.renderedTextValues()).not.toContain('Preparation complete');
    mounted.unmount();
  });

  it('keeps a completed attempt without the step collapsed under the green completion', async () => {
    const mounted = await mount(
      restoreAttempt({ status: 'completed', completedAt: 13_400, steps: [incompleteStep({})] })
    );
    expect(mounted.group().props.accessibilityLabel).toBe('Preparation complete');
    expect(mounted.group().props.accessibilityState).toEqual({ expanded: false });
    expect(mounted.renderer.root.findAllByType('Check')).toHaveLength(1);
    mounted.unmount();
  });

  it('reads a preparation cancellation as a stopped session at every level', async () => {
    const mounted = await mount(
      restoreAttempt({
        status: 'failed',
        safeError: 'preparation_cancelled',
        steps: [incompleteStep({ status: 'failed', safeError: 'preparation_cancelled' })],
      })
    );
    expect(mounted.group().props.accessibilityLabel).toBe('Session stopped');
    expect(mounted.renderedTextValues()).toContain('Session stopped');
    expect(mounted.renderedTextValues()).not.toContain('preparation_cancelled');
    expect(mounted.renderer.root.findAllByType('AlertCircle')).toHaveLength(0);
    expect(mounted.renderer.root.findAllByType('Square')).toHaveLength(2);
    mounted.unmount();
  });

  it('keeps the running title while the attempt prepares', async () => {
    const running = await mount(restoreAttempt({ status: 'running' }));
    expect(running.group().props.accessibilityLabel).toBe('Preparing environment');
    expect(running.renderer.root.findAllByType('ActivityIndicator')).toHaveLength(1);
    running.unmount();
  });

  it('gives a step that carries an error the warning icon rather than a status check', async () => {
    const mounted = await mount(
      restoreAttempt({
        status: 'failed',
        steps: [
          incompleteStep({ id: 'done', key: 'workspace_setup', status: 'completed' }),
          incompleteStep({
            id: 'lost',
            key: 'sandbox_boot',
            status: 'completed',
            safeError: 'sandbox_lost',
          }),
        ],
      })
    );
    const row = (label: string) =>
      mounted.renderer.root.findAll(
        node => (node.type as string) === 'Pressable' && node.props.accessibilityLabel === label
      )[0];
    expect(row('Workspace setup')?.findAllByType('Check')).toHaveLength(1);
    expect(row('Workspace setup')?.findAllByType('AlertCircle')).toHaveLength(0);
    expect(row('Sandbox start')?.findAllByType('AlertCircle')).toHaveLength(1);
    expect(row('Sandbox start')?.findAllByType('Check')).toHaveLength(0);
    mounted.unmount();
  });

  it('lets a terminal failure outrank the incomplete step', async () => {
    const mounted = await mount(
      restoreAttempt({
        status: 'failed',
        safeError: 'Setup command failed',
        steps: [
          incompleteStep({
            id: 'incomplete',
            key: 'restore_incomplete',
            label: 'Session restore incomplete',
            status: 'failed',
            safeError: INCOMPLETE_TEXT,
          }),
        ],
      })
    );
    expect(mounted.group().props.accessibilityLabel).toBe('Preparation failed');
    mounted.unmount();
  });

  it('opens the group when the incomplete step arrives after completion', async () => {
    const mounted = await mount(
      restoreAttempt({ status: 'completed', completedAt: 13_400, steps: [incompleteStep({})] })
    );
    expect(mounted.group().props.accessibilityState).toEqual({ expanded: false });
    mounted.update(INCOMPLETE_ATTEMPT);
    expect(mounted.group().props.accessibilityLabel).toBe('Session restore incomplete');
    expect(mounted.group().props.accessibilityState).toEqual({ expanded: true });
    mounted.unmount();
  });
});

async function expectSilentMount(attempt: PreparationAttempt): Promise<void> {
  const mounted = await mount(attempt);
  expect(announcements()).toEqual([]);
  expect(politeStatusNodes(mounted.renderer)).toHaveLength(0);
  mounted.unmount();
}

describe('PreparationGroup status announcements', () => {
  it.each(['ios', 'android'] as const)(
    'keeps historical and initial mounts silent on %s',
    async platform => {
      platformMock.OS = platform;
      accessibilityMock.announceForAccessibility.mockClear();

      await expectSilentMount(
        restoreAttempt({ status: 'completed', completedAt: 13_400, steps: [] })
      );
      await expectSilentMount(
        restoreAttempt({ status: 'failed', safeError: 'preparation_timeout', steps: [] })
      );
      await expectSilentMount(INCOMPLETE_ATTEMPT);
      await expectSilentMount(restoreAttempt({ status: 'running' }));
    }
  );

  it.each(['ios', 'android'] as const)(
    'announces transitions of the active attempt once on %s without a live region',
    async platform => {
      platformMock.OS = platform;
      accessibilityMock.announceForAccessibility.mockClear();
      const mounted = await mount(restoreAttempt({ status: 'running' }));

      expect(announcements()).toEqual([]);
      expect(politeStatusNodes(mounted.renderer)).toHaveLength(0);

      mounted.update(restoreAttempt({ status: 'running' }));
      expect(announcements()).toEqual([]);

      mounted.update(restoreAttempt({ status: 'completed', completedAt: 13_400, steps: [] }));
      expect(announcements()).toEqual(['Preparation complete']);
      expect(mounted.group().props.accessibilityState).toEqual({ expanded: false });

      mounted.update(
        restoreAttempt({ status: 'failed', safeError: 'preparation_cancelled', steps: [] })
      );
      expect(announcements()).toEqual(['Preparation complete', 'Session stopped']);
      expect(mounted.group().props.accessibilityState).toEqual({ expanded: true });

      mounted.update(INCOMPLETE_ATTEMPT);
      expect(announcements()).toEqual([
        'Preparation complete',
        'Session stopped',
        'Session restore incomplete',
      ]);

      mounted.update(
        restoreAttempt({ status: 'failed', safeError: 'preparation_timeout', steps: [] })
      );
      expect(announcements()).toEqual([
        'Preparation complete',
        'Session stopped',
        'Session restore incomplete',
        'Environment preparation timed out',
      ]);
      expect(mounted.group().props.accessibilityLabel).toBe('Environment preparation timed out');
      expect(politeStatusNodes(mounted.renderer)).toHaveLength(0);
      mounted.unmount();
    }
  );

  it.each(['ios', 'android'] as const)(
    'stays silent when a recycled row swaps a live attempt for a historical one on %s',
    async platform => {
      platformMock.OS = platform;
      accessibilityMock.announceForAccessibility.mockClear();
      const mounted = await mount(restoreAttempt({ id: 'attempt-live', status: 'running' }));

      mounted.update(
        restoreAttempt({ id: 'attempt-old', status: 'completed', completedAt: 13_400, steps: [] })
      );
      mounted.update(
        restoreAttempt({
          id: 'attempt-older',
          status: 'failed',
          safeError: 'preparation_timeout',
          steps: [],
        })
      );

      expect(announcements()).toEqual([]);
      expect(politeStatusNodes(mounted.renderer)).toHaveLength(0);
      mounted.unmount();
    }
  );
});
