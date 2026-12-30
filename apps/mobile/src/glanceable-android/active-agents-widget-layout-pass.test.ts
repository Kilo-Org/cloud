import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetHomeWidgetDataForTests } from '@/lib/glanceable/home-widget-data';
import { setSurfaceExtras } from '@/lib/glanceable/surface-extras';
import { darkColors, lightColors } from '@/lib/hooks/theme-colors.generated';

import { _getLayoutPassCountForTests, _resetLayoutPassCountForTests } from './active-agents-widget';
import {
  byKey,
  DESIGN,
  NOW,
  placed,
  rectOf,
  render,
  texts,
} from './active-agents-widget.test-helpers';
import { stateProps, STATES } from './active-agents-widget.test-fixtures';

vi.mock('react-native-android-widget', () => ({
  FlexWidget: () => null,
  ImageWidget: () => null,
  OverlapWidget: () => null,
  TextWidget: () => null,
}));

beforeEach(() => {
  _resetHomeWidgetDataForTests();
  _resetLayoutPassCountForTests();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
  setSurfaceExtras({ newestSessionTitle: null, actionFeedback: null });
});

const COLOR_KEYS = new Set(['backgroundColor', 'color', 'borderColor']);

function geometry(root: ReturnType<typeof render>['light']) {
  return placed(root).map(node => ({
    key: node.key,
    rect: rectOf(node),
    text: node.props.text,
    maxLines: node.props.maxLines,
    truncate: node.props.truncate,
    clickAction: node.props.clickAction,
    clickActionData: node.props.clickActionData,
    accessibilityLabel: node.props.accessibilityLabel,
    style: Object.fromEntries(
      Object.entries(node.props.style ?? {}).filter(([key]) => !COLOR_KEYS.has(key))
    ),
  }));
}

function inkColor(node: ReturnType<typeof byKey>) {
  return (node.props.style as { color?: string } | undefined)?.color;
}

function colorValues(root: ReturnType<typeof render>['light']) {
  return placed(root).flatMap(node =>
    Object.entries(node.props.style ?? {})
      .filter(([key]) => COLOR_KEYS.has(key))
      .map(([key, value]) => `${String(node.key)}:${key}=${String(value)}`)
  );
}

describe('Home widget layout pass', () => {
  it.each(Object.entries(DESIGN))(
    'runs the selected %s layout once per render in both directions',
    (_name: string, size: readonly [number, number]) => {
      const props = stateProps(STATES['needs input with Approve']);
      for (const rtl of [false, true]) {
        _resetLayoutPassCountForTests();
        render(props, size, rtl);
        expect(_getLayoutPassCountForTests()).toBe(1);
      }
    }
  );

  it('projects one palette-neutral scene into matching light and dark trees', () => {
    const props = stateProps(STATES['needs input with Approve']);
    for (const size of Object.values(DESIGN)) {
      const { light, dark } = render(props, size);
      expect(geometry(dark)).toEqual(geometry(light));
      expect(texts(dark)).toEqual(texts(light));
      expect(colorValues(light)).not.toEqual(colorValues(dark));
      expect(light.props.style?.backgroundColor).toBe(lightColors.background);
      expect(dark.props.style?.backgroundColor).toBe(darkColors.card);
    }
    const { light, dark } = render(props, DESIGN.medium);
    expect(byKey(light, 'create-glyph').props.style?.backgroundColor).toBe(lightColors.secondary);
    expect(byKey(dark, 'create-glyph').props.style?.backgroundColor).not.toBe(
      byKey(light, 'create-glyph').props.style?.backgroundColor
    );
    expect(inkColor(byKey(light, 'footer'))).toBe(lightColors.mutedForeground);
    expect(inkColor(byKey(dark, 'footer'))).toBe(darkColors.mutedForeground);
  });
});
