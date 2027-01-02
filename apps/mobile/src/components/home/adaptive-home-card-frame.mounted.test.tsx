import { type ElementType } from 'react';
import { View } from 'react-native';
import { describe, expect, it, vi } from 'vitest';

import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';

import { AdaptiveHomeCardFrame, CardControl } from './adaptive-home-card-frame';

vi.mock('react-native', () => ({ Pressable: 'Pressable', View: 'View', Text: 'Text' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/utils', () => ({
  cn: (...classes: (string | undefined)[]) => classes.filter(Boolean).join(' '),
}));

function LayerFlag({ name }: Readonly<{ name: string }>) {
  return <View nativeID={name} testID="layer-flag" />;
}

function ControlProbe() {
  return (
    <CardControl
      accessibilityRole="button"
      accessibilityLabel="control"
      className="min-h-[44px] active:opacity-70"
      onPress={() => undefined}
    >
      <View />
    </CardControl>
  );
}

function renderControl(showBriefing: boolean): ReactTestRenderer {
  const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(
      <AdaptiveHomeCardFrame
        live={<ControlProbe />}
        briefing={<ControlProbe />}
        showBriefing={showBriefing}
      />
    );
  });
  if (!ref.current) {
    throw new Error('CardControl did not mount');
  }
  return ref.current;
}

function frameElement(showBriefing: boolean, withBriefing = true) {
  return (
    <AdaptiveHomeCardFrame
      live={<LayerFlag name="live" />}
      briefing={withBriefing ? <LayerFlag name="briefing" /> : undefined}
      showBriefing={showBriefing}
    />
  );
}

function render(showBriefing: boolean): ReactTestRenderer {
  const ref: { current: ReactTestRenderer | undefined } = { current: undefined };
  act(() => {
    ref.current = TestRenderer.create(frameElement(showBriefing));
  });
  if (!ref.current) {
    throw new Error('AdaptiveHomeCardFrame did not mount');
  }
  return ref.current;
}

function flags(renderer: ReactTestRenderer) {
  return renderer.root
    .findAllByType('View' as ElementType)
    .filter(node => node.props.nativeID !== undefined)
    .map(node => String(node.props.nativeID));
}

function cardFrame(renderer: ReactTestRenderer) {
  const frame = renderer.root
    .findAllByType('View' as ElementType)
    .find(node => node.props.testID === 'home-card-frame');
  if (!frame) {
    throw new Error('Missing home-card-frame');
  }
  return frame;
}

function activeLayer(renderer: ReactTestRenderer) {
  const layer = cardFrame(renderer)
    .findAllByType('View' as ElementType)
    .find(node => node.props.testID === 'home-card-layer');
  if (!layer) {
    throw new Error('Missing active card layer');
  }
  return layer;
}

function layout(height: number, width = 300) {
  return { nativeEvent: { layout: { x: 0, y: 0, width, height } } };
}

function measure(renderer: ReactTestRenderer, height: number, width = 300) {
  const node = activeLayer(renderer)
    .findAllByType('View' as ElementType)
    .find(child => typeof child.props.onLayout === 'function');
  if (!node) {
    throw new Error('Missing active card measurement');
  }
  const onLayout = node.props.onLayout as (event: ReturnType<typeof layout>) => void;
  act(() => {
    onLayout(layout(height, width));
  });
}

describe('CardControl', () => {
  it('renders a press target with the layout classes and press feedback', () => {
    const [control] = renderControl(false).root.findAllByType('Pressable' as ElementType);
    expect(String(control?.props.className)).toContain('min-h-[44px]');
    expect(String(control?.props.className)).toContain('active:opacity-70');
    expect(typeof control?.props.onPress).toBe('function');
  });

  it('renders one actionable press target for the active layer only', () => {
    for (const showBriefing of [false, true]) {
      const renderer = renderControl(showBriefing);
      const controls = renderer.root.findAllByType('Pressable' as ElementType);
      expect(controls).toHaveLength(1);
      expect(typeof controls[0]?.props.onPress).toBe('function');
      expect(String(controls[0]?.props.className)).toContain('active:opacity-70');
    }
  });
});

describe('AdaptiveHomeCardFrame', () => {
  it('mounts only the live card when the briefing is hidden', () => {
    const renderer = render(false);
    expect(flags(renderer)).toEqual(['live']);
    expect(renderer.root.findAllByType('Text' as ElementType)).toHaveLength(0);
    const hiddenLayers = renderer.root
      .findAllByType('View' as ElementType)
      .filter(
        node =>
          node.props.pointerEvents === 'none' ||
          node.props.accessibilityElementsHidden === true ||
          node.props.importantForAccessibility === 'no-hide-descendants' ||
          String(node.props.className ?? '').includes('opacity-0')
      );
    expect(hiddenLayers).toHaveLength(0);
  });

  it('mounts only the briefing card when the briefing is visible', () => {
    const renderer = render(true);
    expect(flags(renderer)).toEqual(['briefing']);
  });

  it('keeps the tallest measured height when the active card switches', () => {
    const renderer = render(false);
    const layer = activeLayer(renderer);
    expect(String(layer.props.className)).toContain('w-full');
    expect(String(layer.props.className)).toContain('self-stretch');

    measure(renderer, 140);
    expect(cardFrame(renderer).props.style).toEqual({ minHeight: 140 });

    act(() => {
      renderer.update(frameElement(true));
    });
    expect(flags(renderer)).toEqual(['briefing']);

    measure(renderer, 96);
    expect(cardFrame(renderer).props.style).toEqual({ minHeight: 140 });

    measure(renderer, 180);
    expect(cardFrame(renderer).props.style).toEqual({ minHeight: 180 });
  });

  it('shrinks when the active card relayouts shorter', () => {
    const renderer = render(false);
    measure(renderer, 140);
    measure(renderer, 90);
    expect(cardFrame(renderer).props.style).toEqual({ minHeight: 90 });
  });

  it('reclamps the reserved height when the available width changes', () => {
    const renderer = render(false);
    measure(renderer, 140);
    act(() => {
      renderer.update(frameElement(true));
    });
    measure(renderer, 100, 600);
    expect(cardFrame(renderer).props.style).toEqual({ minHeight: 100 });
  });

  it('drops the reserved height when the briefing is cleared', () => {
    const renderer = render(true);
    measure(renderer, 200);
    act(() => {
      renderer.update(frameElement(false, false));
    });
    measure(renderer, 90);
    expect(cardFrame(renderer).props.style).toEqual({ minHeight: 90 });
  });
});
