import {
  act,
  type ComponentProps,
  type ComponentPropsWithRef,
  createElement,
  type ReactNode,
  StrictMode,
  useImperativeHandle,
  useState,
} from 'react';
import { type View, type ViewInstance } from 'react-native';
import { afterEach, beforeEach, vi } from 'vitest';

import { renderWithProviders } from '@/test/render-with-providers';

import { NativeStateSurface, useStateSurface } from './centered-state-surface';

export type SurfaceProps = ComponentProps<typeof NativeStateSurface>;
type Options = SurfaceProps['options'];
export type NativeProps = NonNullable<Options['unstable_nativeProps']>;
type Measurement = Parameters<ViewInstance['measureInWindow']>[0];

const geometryHook = vi.hoisted(() => vi.fn(() => ({ status: 'unavailable', geometry: null })));
vi.mock('@/lib/hooks/use-native-state-geometry', () => ({ useNativeStateGeometry: geometryHook }));

const platform = vi.hoisted(() => ({ OS: 'ios' }));
const viewMeasurements = vi.hoisted(() => ({ pending: [] as Measurement[] }));
vi.mock('react-native', () => ({
  Platform: platform,
  useWindowDimensions: () => ({ width: 400, height: 800 }),
  View: ({ ref, ...props }: ComponentPropsWithRef<typeof View>) => {
    useImperativeHandle(ref, () => {
      const handle: Partial<ViewInstance> = {
        measureInWindow: onMeasure => {
          viewMeasurements.pending.push(onMeasure);
        },
      };
      return handle as ViewInstance;
    }, []);
    return createElement('View', props);
  },
}));

export function createHarness(initialOptions: Options = {}, strict = false) {
  const measurements: Measurement[] = [];
  const nodeMock: Partial<ViewInstance> = {
    measureInWindow: vi.fn((onMeasure: Measurement) => {
      measurements.push(onMeasure);
    }),
    scrollTop: 0,
  };
  const node = nodeMock as ViewInstance;
  const listeners = new Map<string, () => void>();
  let updateOptions: ((options: Options) => void) | undefined = undefined;
  let currentOptions = initialOptions;
  let geometry: ReturnType<typeof useStateSurface> = null;
  const navigation = {
    isFocused: () => true,
    setOptions: vi.fn((options: Options) => {
      updateOptions?.(options);
    }),
    addListener: vi.fn((event: string, listener: () => void) => {
      listeners.set(event, listener);
      return () => {
        listeners.delete(event);
      };
    }),
  };
  function Probe() {
    geometry = useStateSurface();
    return null;
  }
  function NativeScreen({
    children,
    nativeProps,
  }: {
    children: ReactNode;
    nativeProps?: NativeProps;
  }): ReactNode {
    // Match the navigator's attach/detach rhythm for callback refs without
    // detaching and re-attaching an unchanged ref on unrelated rerenders.
    useImperativeHandle(nativeProps?.ref, () => node, []);
    return children;
  }
  function Harness() {
    const [options, setOptions] = useState(initialOptions);
    currentOptions = options;
    updateOptions = next => {
      setOptions(previous => ({ ...previous, ...next }));
    };
    const navigationMock = navigation as Partial<SurfaceProps['navigation']>;
    const props: Partial<SurfaceProps> = {
      options,
      navigation: navigationMock as SurfaceProps['navigation'],
    };
    return (
      <NativeScreen nativeProps={options.unstable_nativeProps}>
        <NativeStateSurface {...(props as SurfaceProps)}>
          <Probe />
        </NativeStateSurface>
      </NativeScreen>
    );
  }
  return {
    mount: async () => {
      const mounted = await renderWithProviders(createElement('Root'));
      await act(async () => {
        await Promise.resolve();
        mounted.renderer.update(
          createElement(strict ? StrictMode : 'Root', null, createElement(Harness))
        );
      });
      return mounted;
    },
    node,
    navigation,
    listeners,
    measurements,
    geometry: () => geometry,
    props: () => currentOptions.unstable_nativeProps,
    update: async (options: Options) => {
      await act(async () => {
        await Promise.resolve();
        updateOptions?.(options);
      });
    },
    settle: async (top = 0, height = 800) => {
      await act(async () => {
        await Promise.resolve();
        for (const onMeasure of measurements.splice(0)) {
          onMeasure(0, top, 400, height);
        }
      });
    },
  };
}

beforeEach(() => {
  geometryHook.mockClear();
  viewMeasurements.pending.length = 0;
  platform.OS = 'ios';
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (onFrame: FrameRequestCallback) =>
    setTimeout(() => {
      onFrame(0);
    }, 16)
  );
  vi.stubGlobal('cancelAnimationFrame', clearTimeout);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

export { geometryHook, platform, viewMeasurements };
