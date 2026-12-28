// Shared mount and query harness for the mermaid mounted suites. This module is
// imported by the test files, whose hoisted vi.mock registrations are already in
// place when these imports evaluate; the split keeps each suite under the
// max-lines budget (same pattern as chat-composer-input-row.mounted.test-helpers).

import { createElement, forwardRef, useImperativeHandle } from 'react';
import { vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { darkPieThemeVariables, lightPieThemeVariables } from './mermaid-pie-theme';

const rnStub = vi.hoisted(() => ({
  Platform: { OS: 'android', select: (values: Record<string, unknown>) => values.android },
  View: 'View',
  // Mutable so a case can flip the color scheme under a mounted diagram.
  scheme: { current: 'light' as 'light' | 'dark' },
  useColorScheme: () => rnStub.scheme.current,
}));

// The only awaited host-preparation step is the vendored script's asset
// download, so this is what a case makes fail or succeed. `exists` is false, so
// the copy path runs on every preparation.
const hostMock = vi.hoisted(() => {
  const downloadAsync = vi.fn(async () => {
    await Promise.resolve();
  });
  const roots = { cache: 'file:///cache' };
  const Directory = vi.fn(function DirectoryMock(_cache: unknown, name: string) {
    return { uri: `${roots.cache}/${name}`, create: vi.fn() };
  });
  const File = vi.fn(function FileMock(parent: unknown, name: string) {
    const base =
      typeof parent === 'string'
        ? parent
        : ((parent as { uri?: string } | null)?.uri ?? roots.cache);
    return {
      uri: `${base}/${name}`,
      exists: false,
      write: vi.fn(),
      copy: vi.fn(async () => {
        await Promise.resolve();
      }),
    };
  });
  return { downloadAsync, Directory, File, roots };
});

// The imperative surface the component draws a diagram through. Every call is
// recorded so a case can see how many times the page was asked to render.
const webViewMock = vi.hoisted(() => ({ injectJavaScript: vi.fn(), renders: 0 }));
export { rnStub, hostMock, webViewMock };

vi.mock('react-native', () => rnStub);
vi.mock('react-native-webview', () => {
  const WebView = forwardRef(function WebViewMock(props: Record<string, unknown>, ref: unknown) {
    webViewMock.renders += 1;
    useImperativeHandle(
      ref as never,
      () => ({ injectJavaScript: webViewMock.injectJavaScript }),
      []
    );
    return createElement('WebView', props);
  });
  return { WebView };
});
vi.mock('./markdown-code-fence', () => ({ MarkdownCodeFence: 'MarkdownCodeFence' }));
vi.mock('expo-asset', () => ({
  Asset: {
    fromModule: () => ({
      downloadAsync: hostMock.downloadAsync,
      uri: 'asset://mermaid.js',
      localUri: 'asset://mermaid.js',
    }),
  },
}));
vi.mock('expo-file-system', () => ({
  Directory: hostMock.Directory,
  File: hostMock.File,
  Paths: { cache: 'file:///cache' },
}));

export function resetMermaidHarness(): void {
  hostMock.downloadAsync.mockReset();
  hostMock.downloadAsync.mockImplementation(async () => {
    await Promise.resolve();
  });
  webViewMock.injectJavaScript.mockReset();
  webViewMock.renders = 0;
  rnStub.scheme.current = 'light';
  rnStub.Platform.OS = 'android';
  hostMock.roots.cache = 'file:///cache';
}

// The two surfaces deliberately differ, so a case proves which one the diagram
// page paints: only `diagramSurface` reaches the page and picks the theme, while
// `codeSurface` keeps serving code fences on the bubble.
const palette = {
  textColor: '#111111',
  mutedTextColor: '#666666',
  codeBackground: '#e8ca02',
  codeSurface: '#e8ca02',
  diagramSurface: '#f4f4f4',
  borderColor: '#cccccc',
};

export const otherPalette = {
  ...palette,
  codeBackground: '#f4f4f4',
  codeSurface: '#f4f4f4',
  diagramSurface: '#101010',
};

type HostProps = {
  onLoadStart?: () => void;
  onLoadEnd?: () => void;
  onMessage?: (event: { nativeEvent: { data: string } }) => void;
  onShouldStartLoadWithRequest?: (request: { url: string }) => boolean;
  style?: { height: number };
};

export const WebViewType = 'WebView' as never;
export const FenceType = 'MarkdownCodeFence' as never;

export const DARK_THEME_VARIABLES = darkPieThemeVariables();
export const LIGHT_THEME_VARIABLES = lightPieThemeVariables();

/** What a dark diagram's render call carries: the theme alongside the source and
 * the card it paints. */
export function darkRenderState(source: string, background = '#101010') {
  return { source, dark: true, background, themeVariables: DARK_THEME_VARIABLES };
}

/** What a light diagram's render call carries: the same shape with the light
 * page's own measured fills. */
export function lightRenderState(source: string, background = '#f4f4f4') {
  return { source, dark: false, background, themeVariables: LIGHT_THEME_VARIABLES };
}

export function unmount(renderer: TestRenderer.ReactTestRenderer) {
  act(() => {
    renderer.unmount();
  });
}

// Host preparation crosses several awaits, so let the task queue drain before
// asserting what the effect settled on.
async function flush() {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  setTimeout(resolve, 0);
  await promise;
}

/** What `injectJavaScript` was called with, parsed back into render inputs. */
export function injected(injectJavaScript: { mock: { calls: unknown[][] } }): unknown[] {
  return injectJavaScript.mock.calls.map(([script]) => {
    const call = /^window\.kiloRenderDiagram\((.*)\);true;$/s.exec(String(script));
    if (call?.[1] === undefined) {
      throw new Error(`unexpected injected script: ${String(script)}`);
    }
    return JSON.parse(call[1]);
  });
}

// The prepared host promise is module state, so the suites call
// `vi.resetModules()` between cases; a static import would keep the first one.
export async function mount(source: string, theme = palette) {
  const { MarkdownMermaid } = await import('./markdown-mermaid');
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(
      createElement(MarkdownMermaid, { source, palette: theme, selectable: true })
    );
    await flush();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

type RerenderProps = {
  source: string;
  palette?: typeof palette;
  selectable?: boolean;
};

export async function rerenderProps(
  renderer: TestRenderer.ReactTestRenderer,
  props: RerenderProps
) {
  const { MarkdownMermaid } = await import('./markdown-mermaid');
  await act(async () => {
    renderer.update(
      createElement(MarkdownMermaid, {
        source: props.source,
        palette: props.palette ?? palette,
        selectable: props.selectable ?? true,
      })
    );
    await flush();
  });
}

export async function rerender(
  renderer: TestRenderer.ReactTestRenderer,
  source: string,
  theme = palette
) {
  await rerenderProps(renderer, { source, palette: theme });
}

export function countOf(root: TestRenderer.ReactTestInstance, type: never) {
  return root.findAll(node => node.type === type).length;
}

/** The rendered WebView element itself, so a case can tell a redraw from a reload. */
export function webViewInstance(root: TestRenderer.ReactTestInstance) {
  const [webView] = root.findAll(node => node.type === WebViewType);
  if (!webView) {
    throw new Error('WebView not rendered');
  }
  return webView;
}

function webViewProps(root: TestRenderer.ReactTestInstance): HostProps {
  return webViewInstance(root).props as HostProps;
}

export function containerHeight(root: TestRenderer.ReactTestInstance): number {
  const [view] = root.findAll(node => node.type === ('View' as never));
  if (!view) {
    throw new Error('container view not rendered');
  }
  return (view.props as HostProps).style?.height ?? -1;
}

/** Run the load the page reports, the point at which the diagram is drawn. */
export async function loadPage(renderer: TestRenderer.ReactTestRenderer) {
  const { onLoadStart, onLoadEnd } = webViewProps(renderer.root);
  if (!onLoadStart || !onLoadEnd) {
    throw new Error('WebView has no load handlers');
  }
  await act(async () => {
    onLoadStart();
    onLoadEnd();
    await Promise.resolve();
  });
}

export async function deliver(renderer: TestRenderer.ReactTestRenderer, data: unknown) {
  const { onMessage } = webViewProps(renderer.root);
  if (!onMessage) {
    throw new Error('WebView has no onMessage');
  }
  await act(async () => {
    onMessage({ nativeEvent: { data: JSON.stringify(data) } });
    await Promise.resolve();
  });
}

/** Ask the WebView's navigation check whether a URL may load. */
export function navigationAllowed(renderer: TestRenderer.ReactTestRenderer, url: string): boolean {
  const { onShouldStartLoadWithRequest } = webViewProps(renderer.root);
  if (!onShouldStartLoadWithRequest) {
    throw new Error('WebView has no onShouldStartLoadWithRequest');
  }
  return onShouldStartLoadWithRequest({ url });
}
