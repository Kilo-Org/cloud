import { Asset } from 'expo-asset';
import { Directory, File, Paths } from 'expo-file-system';
import { type ComponentRef, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Platform, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import { z } from 'zod';

import MERMAID_SCRIPT_ASSET from '@/../assets/vendor/mermaid-11.12.0.min.txt';
import { tokenSchemeForSurface } from '@/lib/pr-review/diff/syntax-colors';

import { MarkdownCodeFence } from './markdown-code-fence';
import { type MarkdownCopyCodeHandler } from './markdown-handlers';
import { HOST_PAGE, PAGE_FILE_NAME, SCRIPT_FILE_NAME } from './markdown-mermaid-host';
import { type MarkdownPalette } from './markdown-palette';
import { DIAGRAM_MESSAGE_KIND, RENDER_STATE_KEY } from './markdown-mermaid-protocol';
import { darkPieThemeVariables, lightPieThemeVariables } from './mermaid-pie-theme';

/**
 * Mermaid 11.12.0 (`dist/mermaid.min.js`, MIT) ships with the app as an asset,
 * so a diagram never fetches code at runtime. SHA-256
 * 07e37dfa97b337ccc85365d57eddf99b9706f09db3b59b260d0333b23b343c4b, the same
 * bytes jsDelivr serves for that version.
 *
 * The script stays a file. Once per process it is copied next to a static host
 * page in the cache directory, and every diagram WebView loads that page by
 * file URL, so the 2.7 MB never enters the JS heap or crosses the bridge. Each
 * diagram sends only its own source, after the page loads. The script's file
 * name carries the version, so an app update can never pair a new page with an
 * old script. The page is app code, so it is rewritten once per process and a
 * page edit ships even when the Mermaid version stays the same.
 */
const HOST_DIRECTORY_NAME = 'mermaid-host';

type MermaidHost = { pageUri: string; directoryUri: string };

/** Wait before a failed preparation may run again, keyed to no diagram in
 * particular: the whole process either has its host or records the failure. */
export const MERMAID_HOST_RETRY_MS = 30_000;

let mermaidHost: Promise<MermaidHost> | null = null;
let lastFailedAt: number | null = null;
let now: () => number = () => Date.now();

async function prepareMermaidHost(): Promise<MermaidHost> {
  const directory = new Directory(Paths.cache, HOST_DIRECTORY_NAME);
  directory.create({ idempotent: true, intermediates: true });
  const script = new File(directory, SCRIPT_FILE_NAME);
  if (!script.exists) {
    const asset = Asset.fromModule(MERMAID_SCRIPT_ASSET);
    await asset.downloadAsync();
    await new File(asset.localUri ?? asset.uri).copy(script);
  }
  const page = new File(directory, PAGE_FILE_NAME);
  await page.write(HOST_PAGE);
  return { pageUri: page.uri, directoryUri: directory.uri };
}

/**
 * The prepared host, or the reason it is not: a failure makes every diagram
 * still mounting draw its source as a code fence, and arms the cooldown so the
 * next attempt waits `MERMAID_HOST_RETRY_MS` instead of repeating the whole
 * asset download and copy per mount. A successful preparation clears the
 * record, so a later failure waits a fresh window.
 */
async function loadMermaidHost(): Promise<MermaidHost> {
  const elapsed = now() - (lastFailedAt ?? 0);
  if (
    mermaidHost === null &&
    lastFailedAt !== null &&
    elapsed >= 0 &&
    elapsed < MERMAID_HOST_RETRY_MS
  ) {
    // The last preparation attempt just failed, so re-running the whole asset
    // copy this soon repeats work a broken cache device cannot finish. Every
    // diagram in the window draws its fence from the rejection instead, and a
    // diagram after the window starts the next attempt. A negative elapsed
    // time means the device clock moved backwards, which is not an elapsed
    // wait, so the next attempt runs rather than holding the old window.
    throw new Error('mermaid host preparation is cooling down');
  }
  mermaidHost ??= prepareMermaidHost();
  try {
    const host = await mermaidHost;
    lastFailedAt = null;
    return host;
  } catch (error) {
    // A failed copy is retried by a later diagram, spaced by the cooldown,
    // instead of being cached or repeated per mount.
    mermaidHost = null;
    lastFailedAt = now();
    throw error;
  }
}

/** For tests: aim the cooldown's clock, so a case can set it at or past the
 * window without fake timers. Module state itself resets between cases. */
export function __setMermaidHostClockForTests(clock: () => number): void {
  now = clock;
}

const MIN_HEIGHT = 48;

const MERMAID_ORIGIN_WHITELIST = ['file://*'];

type MarkdownMermaidProps = {
  source: string;
  palette: MarkdownPalette;
  selectable: boolean;
  onCopyCode?: MarkdownCopyCodeHandler;
};

const DiagramMessageSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal(DIAGRAM_MESSAGE_KIND.HEIGHT),
    height: z.number(),
    source: z.string(),
  }),
  z.object({ kind: z.literal(DIAGRAM_MESSAGE_KIND.ERROR), source: z.string() }),
]);

/** What the page should paint: the diagram, the theme it takes, and the card it
 * sits on. `themeVariables` is null for a theme that takes mermaid's own. */
type RenderState = {
  [RENDER_STATE_KEY.SOURCE]: string;
  [RENDER_STATE_KEY.DARK]: boolean;
  [RENDER_STATE_KEY.BACKGROUND]: string;
  [RENDER_STATE_KEY.THEME_VARIABLES]: Record<string, string> | null;
};

/**
 * The script the app runs in the loaded page. The diagram travels as a JSON
 * literal in a JS context (never as HTML), so its text cannot become markup.
 *
 * `themeVariables` is present on the wire only when a theme needs overrides: a
 * theme that takes mermaid's own colours sends nothing, and an empty map there
 * would say a theme override was chosen. Both of this component's themes now
 * send their measured pie fills, so null is the contract a future theme keeps
 * rather than a state this caller reaches.
 */
function renderCall(state: RenderState): string {
  const {
    [RENDER_STATE_KEY.SOURCE]: source,
    [RENDER_STATE_KEY.DARK]: dark,
    [RENDER_STATE_KEY.BACKGROUND]: background,
    [RENDER_STATE_KEY.THEME_VARIABLES]: themeVariables,
  } = state;
  const wire = {
    [RENDER_STATE_KEY.SOURCE]: source,
    [RENDER_STATE_KEY.DARK]: dark,
    [RENDER_STATE_KEY.BACKGROUND]: background,
    ...(themeVariables === null ? {} : { [RENDER_STATE_KEY.THEME_VARIABLES]: themeVariables }),
  };
  return `window.kiloRenderDiagram(${JSON.stringify(wire)});true;`;
}

/** The page's message, or undefined when it is not one the page sends. */
function parseDiagramMessage(data: string) {
  try {
    return DiagramMessageSchema.safeParse(JSON.parse(data)).data;
  } catch {
    return undefined;
  }
}

/** iOS reports the cache through its `/private` symlink alias, so at most one
 * leading `/private` segment may differ between the page's two spellings. */
function withoutPrivatePrefix(pathname: string): string {
  return pathname.startsWith('/private/') ? pathname.slice('/private'.length) : pathname;
}

/** Only the prepared host page itself may load. Query strings and fragments are
 * rejected outright because Android's file access resolves them against a local
 * path (a suffix check lets an arbitrary file carry the page name as a query),
 * and every other local path, host, or scheme is outside the page. */
function parseLocalFileUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    const allowed =
      url.protocol === 'file:' && url.host === '' && url.search === '' && url.hash === '';
    return allowed ? url : null;
  } catch {
    return null;
  }
}

function isAllowedMermaidNavigation(requestUrl: string, pageUri: string): boolean {
  if (requestUrl.includes('?') || requestUrl.includes('#')) {
    return false;
  }
  const request = parseLocalFileUrl(requestUrl);
  const page = parseLocalFileUrl(pageUri);
  if (request === null || page === null) {
    return false;
  }
  if (request.pathname === page.pathname) {
    return true;
  }
  return (
    Platform.OS === 'ios' &&
    withoutPrivatePrefix(request.pathname) === withoutPrivatePrefix(page.pathname)
  );
}

/**
 * A ```mermaid fence drawn as a diagram in a WebView. A load or parse failure
 * falls back to the fence's source as a code block, so the text never disappears.
 */
export const MarkdownMermaid = memo(function MarkdownMermaid({
  source,
  palette,
  selectable,
  onCopyCode,
}: Readonly<MarkdownMermaidProps>) {
  // The theme follows the diagram's own page, which the palette derives from the
  // app scheme rather than from the bubble the diagram sits in, so the diagram
  // stays legible whatever the chat surface around it looks like.
  const dark = tokenSchemeForSurface(palette.diagramSurface) === 'onDark';
  // The page's imperative surface: `injectJavaScript` redraws the diagram in the
  // loaded page. `ComponentRef` is how this package's ref is typed, because its
  // JSX element infers its props type parameter from the attributes.
  const webViewRef = useRef<ComponentRef<typeof WebView> | null>(null);
  const [height, setHeight] = useState(MIN_HEIGHT);
  // A failure belongs to the source that produced it: a recycled row hands a
  // new diagram to a mounted instance, and a late host rejection or page
  // message from the superseded diagram must not mask the new one.
  const [failure, setFailure] = useState<{ source: string } | null>(null);
  const failed = failure?.source === source;
  const [host, setHost] = useState<MermaidHost | null>(null);
  // The host is prepared once per process, so a source change only re-runs this
  // after a failed copy: a failure clears the cached promise, and the retry then
  // either recovers the host or re-asserts the fallback.
  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        const prepared = await loadMermaidHost();
        if (active) {
          setHost(prepared);
        }
      } catch {
        if (active) {
          setFailure({ source });
        }
      }
    };
    void load();
    return () => {
      active = false;
    };
  }, [source]);
  const webSource = useMemo(() => (host === null ? null : { uri: host.pageUri }), [host]);
  const webViewStyle = useMemo(
    () => ({ backgroundColor: palette.diagramSurface }),
    [palette.diagramSurface]
  );
  // The theme overrides a diagram needs, derived once per theme rather than per
  // injection: every redraw of a loaded page carries the map, and a fresh object
  // each time would be pointless work for a page whose theme has not changed.
  // Both themes state their own measured pie fills, because mermaid's own
  // palettes put a slice near the page colour in either mode. The page still
  // picks mermaid's `dark` or `default` theme name, so only the pie keys are
  // overridden and every other diagram type keeps mermaid's own colours.
  const themeVariables = useMemo(
    () => (dark ? darkPieThemeVariables() : lightPieThemeVariables()),
    [dark]
  );
  // What the page should be painting. The load handler and the color effect both
  // read it, so the injection that follows a load carries the colors in effect by
  // then instead of the ones a prop had while the page was loading.
  const wantedRender = useRef<RenderState>({
    [RENDER_STATE_KEY.SOURCE]: source,
    [RENDER_STATE_KEY.DARK]: dark,
    [RENDER_STATE_KEY.BACKGROUND]: palette.diagramSurface,
    [RENDER_STATE_KEY.THEME_VARIABLES]: themeVariables,
  });
  // The source whose diagram the loaded page is drawing, or `null` while the
  // page is loading or has failed. A color change may redraw a loaded page; a
  // source change remounts the page and its own load draws the new diagram.
  const loadedSource = useRef<string | null>(null);
  // Every source change starts a fresh render attempt: drop the previous
  // diagram's failure and measured height synchronously during render (React's
  // "adjust state when a prop changes" pattern), and forget the loaded page with
  // them. A source that comes back gets its own attempt rather than a failure
  // recorded for an earlier one, and a source that cycles back to a value the
  // previous page carried cannot inject into the page that is loading for it.
  const [prevSource, setPrevSource] = useState(source);
  if (prevSource !== source) {
    setPrevSource(source);
    setFailure(null);
    setHeight(MIN_HEIGHT);
    loadedSource.current = null;
  }
  const injectWantedRender = useCallback(() => {
    webViewRef.current?.injectJavaScript(renderCall(wantedRender.current));
  }, []);
  const pageUri = host?.pageUri;
  const handleShouldStartLoad = useCallback(
    (request: { url: string }) =>
      pageUri !== undefined && isAllowedMermaidNavigation(request.url, pageUri),
    [pageUri]
  );
  const handleLoadStart = useCallback(() => {
    loadedSource.current = null;
  }, []);
  const handleLoadEnd = useCallback(() => {
    loadedSource.current = source;
    injectWantedRender();
  }, [source, injectWantedRender]);
  const handleMessage = useCallback(
    (event: WebViewMessageEvent): void => {
      const message = parseDiagramMessage(event.nativeEvent.data);
      if (message === undefined) {
        // A malformed message keeps the source as a code block.
        setFailure({ source });
      } else if (message.source === source) {
        if (message.kind === DIAGRAM_MESSAGE_KIND.HEIGHT) {
          setHeight(Math.max(MIN_HEIGHT, message.height));
        } else {
          // A failed render keeps the source as a code block.
          setFailure({ source });
        }
      }
      // A message from a diagram that was replaced is ignored: it carries
      // the source it belongs to, so its height or failure cannot speak
      // for the diagram now in the page.
    },
    [source]
  );
  const handleError = useCallback(() => {
    loadedSource.current = null;
    setFailure({ source });
  }, [source]);
  const containerStyle = useMemo(
    () => ({ height, backgroundColor: palette.diagramSurface }),
    [height, palette.diagramSurface]
  );
  // Redraw into the page already loaded when the surface or the palette
  // changes, instead of reloading it: the vendored script is then read once per
  // diagram rather than once per palette change.
  useEffect(() => {
    wantedRender.current = {
      [RENDER_STATE_KEY.SOURCE]: source,
      [RENDER_STATE_KEY.DARK]: dark,
      [RENDER_STATE_KEY.BACKGROUND]: palette.diagramSurface,
      [RENDER_STATE_KEY.THEME_VARIABLES]: themeVariables,
    };
    if (loadedSource.current === source) {
      injectWantedRender();
    }
  }, [source, dark, palette.diagramSurface, themeVariables, injectWantedRender]);

  if (failed) {
    // The fence's source is drawn on the same card as every other code fence,
    // so a diagram that will not render reads as code rather than as loose
    // paragraph text.
    return (
      <MarkdownCodeFence
        code={source}
        language="mermaid"
        palette={palette}
        selectable={selectable}
        onCopyCode={onCopyCode}
      />
    );
  }

  return (
    <View className="my-1 overflow-hidden rounded-lg" style={containerStyle}>
      {host === null || webSource === null ? null : (
        <WebView
          // The page is per diagram: a source change remounts it, while the
          // colors reach it through the injection above.
          key={source}
          ref={webViewRef}
          source={webSource}
          originWhitelist={MERMAID_ORIGIN_WHITELIST}
          // Android: let the file page load its sibling script. iOS: limit the
          // page's file reads to the host directory.
          allowFileAccess={Platform.OS === 'android'}
          allowingReadAccessToURL={host.directoryUri}
          scrollEnabled={false}
          // Only the host page itself may load; every tap stays in the app.
          onShouldStartLoadWithRequest={handleShouldStartLoad}
          onLoadStart={handleLoadStart}
          onLoadEnd={handleLoadEnd}
          onMessage={handleMessage}
          onError={handleError}
          // The page paints the card surface itself, so the native view must not
          // flash its own white background before the diagram loads.
          style={webViewStyle}
        />
      )}
    </View>
  );
});
