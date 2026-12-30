import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { DayPicker } from 'react-day-picker';
import type * as CalendarModule from './calendar';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

type DayPickerCapturedProps = React.ComponentProps<typeof DayPicker>;

const mockDayPickerState: {
  calls: DayPickerCapturedProps[];
  getDefaultClassNamesCalls: number;
} = {
  calls: [],
  getDefaultClassNamesCalls: 0,
};

function createDefaultClassNames() {
  return {
    root: 'rdp-root',
    months: 'rdp-months',
    month: 'rdp-month',
    nav: 'rdp-nav',
    button_previous: 'rdp-button-previous',
    button_next: 'rdp-button-next',
    month_caption: 'rdp-month-caption',
    dropdowns: 'rdp-dropdowns',
    dropdown_root: 'rdp-dropdown-root',
    dropdown: 'rdp-dropdown',
    caption_label: 'rdp-caption-label',
    month_grid: 'rdp-month-grid',
    weekdays: 'rdp-weekdays',
    weekday: 'rdp-weekday',
    week: 'rdp-week',
    week_number_header: 'rdp-week-number-header',
    week_number: 'rdp-week-number',
    day: 'rdp-day',
    day_button: 'rdp-day-button',
    range_start: 'rdp-range-start',
    range_middle: 'rdp-range-middle',
    range_end: 'rdp-range-end',
    today: 'rdp-today',
    outside: 'rdp-outside',
    disabled: 'rdp-disabled',
    hidden: 'rdp-hidden',
  };
}

jest.mock('react-day-picker', () => ({
  DayPicker: (props: DayPickerCapturedProps) => {
    mockDayPickerState.calls.push(props);
    return createElement('div', { 'data-day-picker': '' });
  },
  getDefaultClassNames: () => {
    mockDayPickerState.getDefaultClassNamesCalls += 1;
    return createDefaultClassNames();
  },
}));

jest.mock('lucide-react', () => ({
  ChevronDownIcon: (props: React.SVGProps<SVGSVGElement>) => createElement('svg', props),
  ChevronLeftIcon: (props: React.SVGProps<SVGSVGElement>) => createElement('svg', props),
  ChevronRightIcon: (props: React.SVGProps<SVGSVGElement>) => createElement('svg', props),
}));

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('calendar test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

const CustomRoot = ({ children, className }: { children?: React.ReactNode; className?: string }) =>
  createElement('section', { className, 'data-custom-root': '' }, children);

const CustomChevron = ({ className, orientation }: { className?: string; orientation?: string }) =>
  createElement('i', { className, 'data-orientation': orientation });

const customFormatDay = (date: Date) => date.toISOString();
const customFormatMonthDropdown = () => 'custom-month';

let Calendar: typeof CalendarModule.Calendar;
let CalendarDayButton: typeof CalendarModule.CalendarDayButton;
let initialGetDefaultClassNamesCalls: number;

beforeAll(async () => {
  const dom = installDom();
  try {
    ({ Calendar, CalendarDayButton } = await import('./calendar'));
    initialGetDefaultClassNamesCalls = mockDayPickerState.getDefaultClassNamesCalls;
  } finally {
    dom.cleanup();
  }
});

describe('Calendar', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    mockDayPickerState.calls = [];
    const dom = installDom();
    cleanup = dom.cleanup;
    container = dom.container;
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  it('keeps DayPicker override and formatter identities stable across re-renders', () => {
    const firstMonth = new Date(2026, 0, 1);
    const secondMonth = new Date(2026, 1, 1);

    act(() => {
      root?.render(
        createElement(Calendar, {
          month: firstMonth,
          selected: firstMonth,
          onMonthChange: () => {},
        })
      );
    });
    act(() => {
      root?.render(
        createElement(Calendar, {
          month: secondMonth,
          selected: secondMonth,
          onMonthChange: () => {},
        })
      );
    });

    expect(mockDayPickerState.calls).toHaveLength(2);
    const [firstProps, secondProps] = mockDayPickerState.calls;
    expect(secondProps?.components?.Root).toBe(firstProps?.components?.Root);
    expect(secondProps?.components?.Chevron).toBe(firstProps?.components?.Chevron);
    expect(secondProps?.components?.DayButton).toBe(firstProps?.components?.DayButton);
    expect(secondProps?.components?.WeekNumber).toBe(firstProps?.components?.WeekNumber);
    expect(secondProps?.formatters?.formatMonthDropdown).toBe(
      firstProps?.formatters?.formatMonthDropdown
    );
    expect(typeof firstProps?.formatters?.formatMonthDropdown).toBe('function');
  });

  it('preserves default props and caller override precedence', () => {
    act(() => {
      root?.render(
        createElement(Calendar, {
          className: 'custom-calendar',
          classNames: { root: 'custom-root', day: 'custom-day' },
          formatters: {
            formatDay: customFormatDay,
            formatMonthDropdown: customFormatMonthDropdown,
          },
          components: { Root: CustomRoot, Chevron: CustomChevron },
        })
      );
    });

    const props = mockDayPickerState.calls[0];
    expect(props?.showOutsideDays).toBe(true);
    expect(props?.captionLayout).toBe('label');
    expect(props?.className).toContain('custom-calendar');
    expect(props?.classNames?.root).toBe('custom-root');
    expect(props?.classNames?.day).toBe('custom-day');
    expect(props?.classNames?.months).toContain('rdp-months');
    expect(props?.classNames?.button_previous).toContain('hover:bg-accent');
    expect(props?.formatters?.formatDay).toBe(customFormatDay);
    expect(props?.formatters?.formatMonthDropdown).toBe(customFormatMonthDropdown);
    expect(props?.components?.Root).toBe(CustomRoot);
    expect(props?.components?.Chevron).toBe(CustomChevron);
    expect(props?.components?.DayButton).toBe(CalendarDayButton);
    expect(typeof props?.components?.WeekNumber).toBe('function');
  });

  it('does not re-derive default class names during Calendar or day button renders', () => {
    const calendarRenderDate = new Date(2026, 2, 1);

    act(() => {
      root?.render(createElement(Calendar, { month: calendarRenderDate }));
    });
    act(() => {
      root?.render(createElement(Calendar, { month: new Date(2026, 3, 1) }));
    });

    for (let index = 0; index < 4; index += 1) {
      const date = new Date(2026, 4, index + 1);
      act(() => {
        root?.render(
          createElement(CalendarDayButton, {
            className: 'custom-day-button',
            day: { date },
            modifiers: {
              focused: false,
              selected: false,
              range_start: false,
              range_end: false,
              range_middle: false,
            },
          } as unknown as React.ComponentProps<typeof CalendarDayButton>)
        );
      });
    }

    expect(initialGetDefaultClassNamesCalls).toBe(1);
    expect(mockDayPickerState.getDefaultClassNamesCalls).toBe(1);
  });

  it('renders CalendarDayButton with its data attributes, classes, and focus handling', () => {
    const focus = jest.fn();
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'focus');
    Object.defineProperty(HTMLElement.prototype, 'focus', {
      configurable: true,
      writable: true,
      value: focus,
    });

    try {
      const date = new Date(2026, 5, 15);
      act(() => {
        root?.render(
          createElement(CalendarDayButton, {
            className: 'custom-day-button',
            day: { date },
            modifiers: {
              focused: true,
              selected: true,
              range_start: false,
              range_end: false,
              range_middle: false,
            },
          } as unknown as React.ComponentProps<typeof CalendarDayButton>)
        );
      });

      const button = container.querySelector('button');
      expect(button).toBeTruthy();
      expect(button?.getAttribute('data-day')).toBe(date.toLocaleDateString());
      expect(button?.getAttribute('data-selected-single')).toBe('true');
      expect(button?.getAttribute('data-range-start')).toBe('false');
      expect(button?.className).toContain('rdp-day-button');
      expect(button?.className).toContain('custom-day-button');
      expect(focus).toHaveBeenCalledTimes(1);
    } finally {
      if (descriptor) {
        Object.defineProperty(HTMLElement.prototype, 'focus', descriptor);
      } else {
        delete (HTMLElement.prototype as { focus?: () => void }).focus;
      }
    }
  });
});
