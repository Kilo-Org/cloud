import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { formatClockTime } from '@/lib/format';
import { act, TestRenderer } from '@/test/renderer';
import { ScheduleSettings } from './briefing-schedule-settings';

const mutate = vi.hoisted(() => vi.fn());

vi.mock('react-native', () => ({ View: 'View', Platform: { OS: 'android' } }));
vi.mock('@expo/ui/community/datetime-picker', () => ({ DateTimePicker: 'NativeDateTimePicker' }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values === undefined ? key : `${key}:${JSON.stringify(values)}`,
    i18n: { language: 'de', resolvedLanguage: 'de' },
  }),
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'de' } }));
vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({ useOfflineBannerState: () => false }));
vi.mock('@tanstack/react-query', () => ({
  hashKey: (key: unknown) => JSON.stringify(key),
  useMutation: () => ({ mutate, isPending: false }),
  useQueryClient: () => ({
    cancelQueries: vi.fn(),
    getQueriesData: () => [],
    setQueriesData: vi.fn(),
    setQueryData: vi.fn(),
    invalidateQueries: vi.fn(),
  }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    agentBriefing: {
      updatePreferences: { mutationOptions: (options: unknown) => options },
      preferences: { pathKey: () => ['briefing', 'preferences'] },
    },
  }),
}));

type Rendered = TestRenderer.ReactTestRenderer;
type Node = TestRenderer.ReactTestInstance;

const preferences = {
  timezone: 'America/Los_Angeles',
  nightStart: '23:00',
  morningStart: '08:00',
  morningEnd: '12:00',
};

function mount(input: typeof preferences = preferences): Rendered {
  const holder: { renderer?: Rendered } = {};
  act(() => {
    holder.renderer = TestRenderer.create(createElement(ScheduleSettings, { preferences: input }));
  });
  if (!holder.renderer) {
    throw new Error('Schedule settings are not mounted');
  }
  return holder.renderer;
}

function all(renderer: Rendered, type: string): Node[] {
  return renderer.root.findAll(node => (node.type as string) === type);
}

function first(renderer: Rendered, type: string): Node {
  const [node] = all(renderer, type);
  if (!node) {
    throw new Error(`${type} is missing`);
  }
  return node;
}

/** The device-timezone button, then one row per stored time. */
function row(renderer: Rendered, index: number): Node {
  const node = all(renderer, 'Button')[index];
  if (!node) {
    throw new Error(`Row ${index} is missing`);
  }
  return node;
}

function press(node: Node): void {
  const { onPress } = node.props as { onPress: () => void };
  act(() => {
    onPress();
  });
}

function choose(node: Node, date: Date): void {
  const { onValueChange } = node.props as {
    onValueChange: (event: object, date: Date) => void;
  };
  act(() => {
    onValueChange({}, date);
  });
}

function edit(node: Node, value: string): void {
  const { onChangeText } = node.props as { onChangeText: (value: string) => void };
  act(() => {
    onChangeText(value);
  });
}

function renderedTexts(renderer: Rendered): string[] {
  return all(renderer, 'Text')
    .map(node => node.props.children)
    .filter((child): child is string => typeof child === 'string');
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe('briefing schedule time rows', () => {
  it('opens the picker on the hour the row shows, in a zone behind UTC', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const renderer = mount();
    press(row(renderer, 1));
    const { value } = first(renderer, 'NativeDateTimePicker').props as { value: Date };
    expect(value.getHours()).toBe(23);
    expect(value.getMinutes()).toBe(0);
    act(() => {
      renderer.unmount();
    });
  });

  it('writes the chosen hour back to the row unchanged', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const renderer = mount();
    press(row(renderer, 1));
    choose(first(renderer, 'NativeDateTimePicker'), new Date(2000, 0, 1, 22, 0));
    expect(renderedTexts(renderer)).toContain('22:00');
    act(() => {
      renderer.unmount();
    });
  });
});

describe('briefing schedule validation', () => {
  it('builds the time button name from one formatted value in the active language', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const renderer = mount();
    press(row(renderer, 1));
    choose(first(renderer, 'NativeDateTimePicker'), new Date(2000, 0, 1, 22, 0));
    const label = row(renderer, 1).props.accessibilityLabel as string;
    // The name interpolates the same formatted clock the row shows, in the
    // picker's own locale convention.
    const clock = formatClockTime(new Date(2000, 0, 1, 22, 0), 'de');
    expect(label).toBe(
      `agentBriefing.scheduleTimeLabel:${JSON.stringify({
        label: 'agentBriefing.nightStart',
        time: clock,
      })}`
    );
    expect(renderedTexts(renderer)).toContain(clock);
    act(() => {
      renderer.unmount();
    });
  });

  it('shows the time zone error inline and sends no mutation', () => {
    const renderer = mount();
    edit(first(renderer, 'FormField'), 'Mitteleuropa/Berlin');
    press(all(renderer, 'Button').at(-1) as Node);
    expect(mutate).not.toHaveBeenCalled();
    const { error } = first(renderer, 'FormField').props as { error?: string };
    expect(error).toBe('agentBriefing.invalidSchedule');
    edit(first(renderer, 'FormField'), 'Europe/Berlin');
    const cleared = first(renderer, 'FormField').props as { error?: string };
    expect(cleared.error).toBeUndefined();
    act(() => {
      renderer.unmount();
    });
  });

  it('names the empty night window inline and sends no mutation', () => {
    const renderer = mount();
    press(row(renderer, 1));
    choose(first(renderer, 'NativeDateTimePicker'), new Date(2000, 0, 1, 8, 0));
    press(all(renderer, 'Button').at(-1) as Node);
    expect(mutate).not.toHaveBeenCalled();
    expect(renderedTexts(renderer)).toContain('agentBriefing.scheduleEmptyNight');
    act(() => {
      renderer.unmount();
    });
  });

  it('names the empty morning window inline and sends no mutation', () => {
    const renderer = mount();
    press(row(renderer, 3));
    choose(first(renderer, 'NativeDateTimePicker'), new Date(2000, 0, 1, 8, 0));
    press(all(renderer, 'Button').at(-1) as Node);
    expect(mutate).not.toHaveBeenCalled();
    expect(renderedTexts(renderer)).toContain('agentBriefing.scheduleEmptyMorning');
    act(() => {
      renderer.unmount();
    });
  });

  it('names the full-day periods inline, clears the message on the next pick, and sends no mutation', () => {
    const renderer = mount();
    press(row(renderer, 1));
    choose(first(renderer, 'NativeDateTimePicker'), new Date(2000, 0, 1, 8, 0));
    press(row(renderer, 2));
    choose(first(renderer, 'NativeDateTimePicker'), new Date(2000, 0, 1, 6, 0));
    press(all(renderer, 'Button').at(-1) as Node);
    expect(mutate).not.toHaveBeenCalled();
    expect(renderedTexts(renderer)).toContain('agentBriefing.scheduleFullDay');
    // Its own refusal leaves the surface as soon as a picker changes a time.
    press(row(renderer, 1));
    choose(first(renderer, 'NativeDateTimePicker'), new Date(2000, 0, 1, 23, 0));
    expect(renderedTexts(renderer)).not.toContain('agentBriefing.scheduleFullDay');
    act(() => {
      renderer.unmount();
    });
  });

  it('saves a valid schedule in the active language', () => {
    const renderer = mount();
    press(all(renderer, 'Button').at(-1) as Node);
    expect(mutate.mock.calls[0]?.[0]).toEqual({
      timezone: 'America/Los_Angeles',
      nightStart: '23:00',
      morningStart: '08:00',
      morningEnd: '12:00',
      language: 'de',
    });
    // The attempt settles on this call's own outcome, so the card learns the
    // save's result from the per-call callbacks rather than a toast.
    expect(mutate.mock.calls[0]?.[1]).toMatchObject({
      onSuccess: expect.any(Function),
      onError: expect.any(Function),
    });
    act(() => {
      renderer.unmount();
    });
  });

  it('reports a refused save inline and restores the stored plan on Discard', () => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    const renderer = mount();
    edit(first(renderer, 'FormField'), 'Europe/Berlin');
    press(row(renderer, 1));
    choose(first(renderer, 'NativeDateTimePicker'), new Date(2000, 0, 1, 22, 0));
    press(all(renderer, 'Button').at(-1) as Node);

    const callbacks = mutate.mock.calls[0]?.[1] as { onError?: () => void } | undefined;
    const refuse = callbacks?.onError;
    if (!refuse) {
      throw new Error('the save did not pass its outcome callbacks');
    }
    act(() => {
      refuse();
    });

    // The card says the save was refused, and keeps what the person typed:
    // only Discard may throw that away.
    expect(renderedTexts(renderer)).toContain('common.couldNotSaveSetting');
    const edited = first(renderer, 'FormField').props as { defaultValue?: string };
    expect(edited.defaultValue).toBe('Europe/Berlin');
    expect(renderedTexts(renderer)).toContain('22:00');

    const discard = all(renderer, 'Button').find(
      node =>
        node.findAll(child => (child.type as string) === 'Text')[0]?.props.children ===
        'common.discard'
    );
    if (!discard) {
      throw new Error('Discard is missing');
    }
    press(discard);

    expect(renderedTexts(renderer)).not.toContain('common.couldNotSaveSetting');
    const restored = first(renderer, 'FormField').props as { defaultValue?: string };
    expect(restored.defaultValue).toBe('America/Los_Angeles');
    expect(renderedTexts(renderer)).toContain('23:00');
    act(() => {
      renderer.unmount();
    });
  });
});
