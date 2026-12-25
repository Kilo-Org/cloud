import { createElement, forwardRef, useImperativeHandle } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type TestRenderer } from '@/test/renderer';

import {
  containerHeight,
  countOf,
  DARK_THEME_VARIABLES,
  darkRenderState,
  deliver,
  injected,
  LIGHT_THEME_VARIABLES,
  lightRenderState,
  loadPage,
  mount,
  navigationAllowed,
  otherPalette,
  rerender,
  rerenderProps,
  unmount,
  webViewInstance,
  WebViewType,
} from './markdown-mermaid.mounted.test-helpers';

const FLOW_A = 'flowchart TD\n  a --> b';
const FLOW_B = 'flowchart TD\n  c --> d';
const PIE_SOURCE = 'pie title Status\n  "Working" : 3\n  "Idle" : 5';
const PIE_THEME_KEYS = [
  'pieSectionTextColor',
  'pieOpacity',
  'pieStrokeColor',
  ...Array.from({ length: 12 }, (_, index) => `pie${index + 1}`),
];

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

beforeEach(() => {
  // The prepared host is module state, so each case starts from a clean module
  // graph; otherwise an earlier case's host would answer this one's load.
  vi.resetModules();
  hostMock.downloadAsync.mockReset();
  hostMock.downloadAsync.mockImplementation(async () => {
    await Promise.resolve();
  });
  webViewMock.injectJavaScript.mockReset();
  webViewMock.renders = 0;
  rnStub.scheme.current = 'light';
  rnStub.Platform.OS = 'android';
  hostMock.roots.cache = 'file:///cache';
});

describe('MarkdownMermaid page rendering', () => {
  it('draws the diagram once the page has loaded', async () => {
    const renderer = await mount(FLOW_A);
    expect(countOf(renderer.root, WebViewType)).toBe(1);
    // Nothing is injected into a page that has not loaded: the script the page
    // needs may not be there yet.
    expect(webViewMock.injectJavaScript).not.toHaveBeenCalled();

    await loadPage(renderer);
    expect(injected(webViewMock.injectJavaScript)).toEqual([lightRenderState(FLOW_A)]);
    unmount(renderer);
  });

  it('leaves the page alone when only the color scheme changes', async () => {
    // The palette carries the diagram's own card, so a scheme flip alone
    // changes nothing about the injected colors: the page is neither redrawn
    // nor replaced (a replacement would read the 2.7 MB vendored script again
    // for every flip).
    const renderer = await mount(FLOW_A);
    await loadPage(renderer);
    const before = webViewInstance(renderer.root);
    webViewMock.injectJavaScript.mockReset();

    rnStub.scheme.current = 'dark';
    await rerender(renderer, FLOW_A);

    expect(webViewInstance(renderer.root)).toBe(before);
    expect(webViewMock.injectJavaScript).not.toHaveBeenCalled();

    // A palette whose diagram card is dark still redraws the loaded page in
    // place, with the dark theme that card calls for.
    await rerender(renderer, FLOW_A, otherPalette);

    expect(webViewInstance(renderer.root)).toBe(before);
    expect(injected(webViewMock.injectJavaScript)).toEqual([darkRenderState(FLOW_A)]);
    unmount(renderer);
  });

  it('redraws in place when the palette changes', async () => {
    const renderer = await mount(FLOW_A);
    await loadPage(renderer);
    const before = webViewInstance(renderer.root);
    webViewMock.injectJavaScript.mockReset();

    await rerender(renderer, FLOW_A, otherPalette);

    expect(webViewInstance(renderer.root)).toBe(before);
    expect(injected(webViewMock.injectJavaScript)).toEqual([darkRenderState(FLOW_A)]);
    unmount(renderer);
  });

  it('reloads the page for a new diagram', async () => {
    const renderer = await mount(FLOW_A);
    await loadPage(renderer);
    const before = webViewInstance(renderer.root);

    await rerender(renderer, FLOW_B);

    expect(webViewInstance(renderer.root)).not.toBe(before);
    await loadPage(renderer);
    expect(injected(webViewMock.injectJavaScript).at(-1)).toEqual(lightRenderState(FLOW_B));
    unmount(renderer);
  });

  it('draws the current colors when the palette changes during a page load', async () => {
    const renderer = await mount(FLOW_A);
    await rerender(renderer, FLOW_A, otherPalette);
    // A color change is not injected into a page that has not loaded.
    expect(webViewMock.injectJavaScript).not.toHaveBeenCalled();

    await loadPage(renderer);
    expect(injected(webViewMock.injectJavaScript)).toEqual([darkRenderState(FLOW_A)]);
    unmount(renderer);
  });

  it('does not inject into a page loading for a source it saw before', async () => {
    // A recycled row can hand the previous diagram back. The page for it is
    // loading, so the loaded-page record must not survive the change.
    const renderer = await mount(FLOW_A);
    await loadPage(renderer);
    await rerender(renderer, FLOW_B);
    webViewMock.injectJavaScript.mockReset();

    await rerender(renderer, FLOW_A, otherPalette);
    expect(webViewMock.injectJavaScript).not.toHaveBeenCalled();

    await loadPage(renderer);
    expect(injected(webViewMock.injectJavaScript)).toEqual([darkRenderState(FLOW_A)]);
    unmount(renderer);
  });

  it('tells a dark diagram the measured pie theme', async () => {
    const renderer = await mount(PIE_SOURCE, otherPalette);
    await loadPage(renderer);

    const [state] = injected(webViewMock.injectJavaScript);
    // Twelve slices, the ink the percentage is painted in, full opacity and the
    // page-coloured stroke: mermaid's own dark theme would give a near-black
    // first slice and its own 0.7 opacity.
    expect(Object.keys(DARK_THEME_VARIABLES)).toEqual(PIE_THEME_KEYS);
    expect(state).toEqual(darkRenderState(PIE_SOURCE));
    unmount(renderer);
  });

  it('tells a light diagram the measured pie theme', async () => {
    const renderer = await mount(PIE_SOURCE);
    await loadPage(renderer);

    const [state] = injected(webViewMock.injectJavaScript);
    // Twelve slices, the ink the percentage is painted in, full opacity and the
    // page-coloured stroke: mermaid's own default palette would give a pastel
    // first slice that fades into the page, and its own 0.7 opacity.
    expect(Object.keys(LIGHT_THEME_VARIABLES)).toEqual(PIE_THEME_KEYS);
    expect(state).toEqual(lightRenderState(PIE_SOURCE));
    unmount(renderer);
  });

  it('carries the pie theme into the redraw a palette change makes', async () => {
    const renderer = await mount(PIE_SOURCE);
    await loadPage(renderer);
    const before = webViewInstance(renderer.root);
    webViewMock.injectJavaScript.mockReset();

    await rerender(renderer, PIE_SOURCE, otherPalette);

    expect(webViewInstance(renderer.root)).toBe(before);
    expect(injected(webViewMock.injectJavaScript)).toEqual([darkRenderState(PIE_SOURCE)]);
    unmount(renderer);
  });

  it('allows only the prepared host page to load', async () => {
    const renderer = await mount(FLOW_A);
    const page = 'file:///cache/mermaid-host/diagram-11.12.0.html';
    const rejected = [
      `${page}?/diagram-11.12.0.html`,
      `${page}#/diagram-11.12.0.html`,
      'file:///data/data/com.kilo/shared_prefs/other.xml?/diagram-11.12.0.html',
      'file:///data/data/com.kilo/shared_prefs/other.xml#/diagram-11.12.0.html',
      'file:///cache/other/diagram-11.12.0.html',
      'file:///cache/mermaid-host/../diagram-11.12.0.html',
      'file://elsewhere/cache/mermaid-host/diagram-11.12.0.html',
      'https://cache/mermaid-host/diagram-11.12.0.html',
      'not a url',
    ];

    expect(navigationAllowed(renderer, page)).toBe(true);
    for (const url of rejected) {
      expect(navigationAllowed(renderer, url)).toBe(false);
    }
    unmount(renderer);
  });

  it('allows the iOS /private alias of the prepared host page', async () => {
    rnStub.Platform.OS = 'ios';
    const renderer = await mount(FLOW_A);

    const allowed = 'file:///private/cache/mermaid-host/diagram-11.12.0.html';
    const rejected = [
      'file:///private/cache/mermaid-host/../diagram-11.12.0.html',
      'file:///private/data/data/com.kilo/shared_prefs/other.xml?/diagram-11.12.0.html',
    ];
    expect(navigationAllowed(renderer, allowed)).toBe(true);
    for (const url of rejected) {
      expect(navigationAllowed(renderer, url)).toBe(false);
    }
    unmount(renderer);
  });

  it('allows one /private segment difference in either direction', async () => {
    rnStub.Platform.OS = 'ios';
    hostMock.roots.cache = 'file:///private/cache';
    const renderer = await mount(FLOW_A);

    expect(
      navigationAllowed(renderer, 'file:///private/cache/mermaid-host/diagram-11.12.0.html')
    ).toBe(true);
    expect(navigationAllowed(renderer, 'file:///cache/mermaid-host/diagram-11.12.0.html')).toBe(
      true
    );
    expect(
      navigationAllowed(renderer, 'file:///private/private/cache/mermaid-host/diagram-11.12.0.html')
    ).toBe(false);
    unmount(renderer);
  });

  it('ignores a height a superseded diagram reports', async () => {
    const renderer = await mount(FLOW_A);
    await loadPage(renderer);
    await rerender(renderer, FLOW_B);

    // The page can still deliver the height of the diagram it drew before the
    // app replaced the source; it must not size the new one.
    await deliver(renderer, { kind: 'height', height: 300, source: FLOW_A });
    expect(containerHeight(renderer.root)).toBe(48);

    await deliver(renderer, { kind: 'height', height: 220, source: FLOW_B });
    expect(containerHeight(renderer.root)).toBe(220);
    unmount(renderer);
  });

  it('bails out an unchanged diagram and keeps its WebView handlers stable', async () => {
    type WebViewHostProps = {
      onLoadStart?: unknown;
      onLoadEnd?: unknown;
      onMessage?: unknown;
      onError?: unknown;
      onShouldStartLoadWithRequest?: unknown;
      originWhitelist?: unknown;
      source?: unknown;
      style?: unknown;
    };
    const containerStyle = (renderer: TestRenderer.ReactTestRenderer): unknown => {
      const view = renderer.root.findAll(node => node.type === ('View' as never))[0];
      if (view === undefined) {
        throw new Error('MarkdownMermaid rendered no container view');
      }
      return (view.props as { style?: unknown }).style;
    };

    const renderer = await mount(FLOW_A);
    await loadPage(renderer);
    const firstProps = webViewInstance(renderer.root).props as WebViewHostProps;
    const firstContainerStyle = containerStyle(renderer);

    webViewMock.renders = 0;
    await rerender(renderer, FLOW_A);
    // The memoized component bails out, so its WebView child never renders.
    expect(webViewMock.renders).toBe(0);

    // Changing a prop that is not part of the native page still re-renders the
    // diagram; every native handler and shared style keeps its identity.
    webViewMock.injectJavaScript.mockReset();
    await rerenderProps(renderer, { source: FLOW_A, selectable: false });
    expect(webViewMock.renders).toBe(1);
    expect(webViewMock.injectJavaScript).not.toHaveBeenCalled();
    const secondProps = webViewInstance(renderer.root).props as WebViewHostProps;
    expect(secondProps.onLoadStart).toBe(firstProps.onLoadStart);
    expect(secondProps.onLoadEnd).toBe(firstProps.onLoadEnd);
    expect(secondProps.onMessage).toBe(firstProps.onMessage);
    expect(secondProps.onError).toBe(firstProps.onError);
    expect(secondProps.onShouldStartLoadWithRequest).toBe(firstProps.onShouldStartLoadWithRequest);
    expect(secondProps.originWhitelist).toBe(firstProps.originWhitelist);
    expect(secondProps.source).toBe(firstProps.source);
    expect(secondProps.style).toBe(firstProps.style);
    expect(containerStyle(renderer)).toBe(firstContainerStyle);

    // A palette change repaints the page in place while callbacks stay stable.
    await rerenderProps(renderer, { source: FLOW_A, palette: otherPalette });
    const thirdProps = webViewInstance(renderer.root).props as WebViewHostProps;
    expect(thirdProps.onLoadStart).toBe(firstProps.onLoadStart);
    expect(thirdProps.onLoadEnd).toBe(firstProps.onLoadEnd);
    expect(thirdProps.onMessage).toBe(firstProps.onMessage);
    expect(thirdProps.onError).toBe(firstProps.onError);
    expect(thirdProps.onShouldStartLoadWithRequest).toBe(firstProps.onShouldStartLoadWithRequest);
    expect(thirdProps.originWhitelist).toBe(firstProps.originWhitelist);
    expect(thirdProps.style).not.toBe(firstProps.style);
    unmount(renderer);
  });
});
