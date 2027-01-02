import { type QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createElement,
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { vi } from 'vitest';

import { Sheet } from '@/components/ui/sheet';
import { renderWithProviders } from '@/test/render-with-providers';

// Models the parts of `@expo/ui/community/bottom-sheet` the suites depend on:
// `index` drives a native presentation, a dismissal reports through a guard that
// is only cleared when `index` returns to >= 0, the report turns the native
// presentation off, and the report itself does not re-present. A report landing
// after a reopen therefore leaves the library `presented=false`, and re-asking
// for the index it already has restarts nothing — which is why the wrapper holds
// `index` at -1 until the report and only then asks for 0.
const nativeSheetState = vi.hoisted(() => ({
  mounts: 0,
  // One handle per mounted instance, kept after it unmounts: a report from an
  // instance the wrapper replaced is exactly what the deadline has to fence.
  handles: [] as { dismiss: () => void }[],
  // Android's BottomSheet fires its close callbacks synchronously from the
  // `index === -1` effect; iOS fires them from the native dismiss event later.
  synchronous: false,
  dismiss: (): void => undefined,
  // The iOS sheet reports a dimmed-area tap through this prop instead of
  // dismissing on its own.
  backdropTap: (): void => undefined,
  // What the wrapper last asked the native sheet to gate its report with.
  dismissGestures: true,
}));

export const nativeSheet = nativeSheetState;

vi.mock('@expo/ui/community/bottom-sheet', () => {
  type NativeSheetProps = {
    index: number;
    dismissGestures?: boolean;
    onClose?: () => void;
    onDismiss?: () => void;
    onBackdropTap?: () => void;
    children?: ReactNode;
  };

  function NativeSheetStub(props: NativeSheetProps) {
    const { index, dismissGestures = true, onClose, onDismiss, onBackdropTap } = props;
    const [presented, setPresented] = useState(index >= 0);
    const closedRef = useRef(index < 0);
    const closeRef = useRef(onClose);
    closeRef.current = onClose;
    const dismissRef = useRef(onDismiss);
    dismissRef.current = onDismiss;

    useEffect(() => {
      if (index === -1) {
        setPresented(false);
        // Android's BottomSheet runs `fireCloseCallbacks` from this branch
        // (BottomSheet.android.tsx), i.e. synchronously in a layout effect;
        // iOS reports later from the native dismiss event via nativeSheet.dismiss().
        if (nativeSheetState.synchronous) {
          nativeSheetState.dismiss();
        }
      } else {
        closedRef.current = false;
        setPresented(true);
      }
    }, [index]);

    useEffect(() => {
      nativeSheetState.mounts += 1;
    }, []);

    const handle = useRef({ dismiss: () => undefined });
    useEffect(() => {
      nativeSheetState.handles.push(handle.current);
    }, []);
    // Re-registered every commit so a test always drives the live handlers.
    useEffect(() => {
      handle.current.dismiss = () => {
        if (closedRef.current) {
          return;
        }
        closedRef.current = true;
        setPresented(false);
        closeRef.current?.();
        dismissRef.current?.();
      };
      nativeSheetState.dismiss = handle.current.dismiss;
      // The iOS sheet reports a dimmed-area tap only while the gesture is on
      // (repo-local `BottomSheet.ios` passes `dismissOnBackdropTap: dismissGestures`).
      nativeSheetState.backdropTap = () => {
        if (!dismissGestures) {
          return;
        }
        onBackdropTap?.();
      };
      nativeSheetState.dismissGestures = dismissGestures;
    });

    // `presented` goes through the host props so the suite can observe the
    // native presentation state without reaching into the stub.
    return createElement('BottomSheet', { ...props, presented });
  }

  return { BottomSheet: NativeSheetStub };
});

export type SheetProps = Parameters<typeof Sheet>[0];
type SheetWrapper = (element: ReactElement) => ReactElement;

const mounted: { unmount: () => void }[] = [];
const queryClients = new WeakMap<ReactTestRenderer, QueryClient>();

export function sheetElement(props: Partial<SheetProps>): ReactElement {
  const { children = createElement('View', { testID: 'sheet-content' }), ...rest } = props;
  // `createElement`'s typings require `children` inside the props object for a
  // component that declares it required, so the JSX rule's preference does not
  // apply to this call shape.
  // eslint-disable-next-line react/no-children-prop -- createElement, not JSX
  return createElement(Sheet, { visible: true, onClose: () => undefined, children, ...rest });
}

export function trackMounted(ui: { unmount: () => void }): void {
  mounted.push(ui);
}

export async function mountSheet(
  props: Partial<SheetProps> = {},
  wrap: SheetWrapper = element => element
) {
  const ui = await renderWithProviders(wrap(sheetElement(props)));
  trackMounted(ui);
  queryClients.set(ui.renderer, ui.queryClient);
  return ui;
}

export async function updateSheet(
  renderer: ReactTestRenderer,
  props: Partial<SheetProps>,
  wrap: SheetWrapper = element => element
): Promise<void> {
  const queryClient = queryClients.get(renderer);
  if (!queryClient) {
    throw new Error('renderer was not mounted through mountSheet()');
  }
  await act(async () => {
    renderer.update(
      createElement(QueryClientProvider, { client: queryClient }, wrap(sheetElement(props)))
    );
    await Promise.resolve();
  });
}

export function sheet(renderer: ReactTestRenderer): ReactTestInstance | undefined {
  return renderer.root.findAll(node => (node.type as string) === 'BottomSheet')[0];
}

export function resetSheetTestState(): void {
  nativeSheet.mounts = 0;
  nativeSheet.handles.length = 0;
  nativeSheet.synchronous = false;
  nativeSheet.dismiss = () => undefined;
  nativeSheet.backdropTap = () => undefined;
  nativeSheet.dismissGestures = true;
  for (const ui of mounted.splice(0)) {
    ui.unmount();
  }
}
