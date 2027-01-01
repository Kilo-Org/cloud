import { createRequire } from 'node:module';

export type LinkedomWindow = Window & typeof globalThis & Record<string, unknown>;

export type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => { window: LinkedomWindow; document: Document };
};

export type LinkedomInstance = {
  window: LinkedomWindow;
  document: Document;
  container: HTMLElement;
  cleanup: () => void;
};

export type InstallLinkedomOptions = {
  html?: string;
  globals?: Record<string, unknown>;
  location?: URL;
};

const DEFAULT_HTML = '<!doctype html><html><body><div id="root"></div></body></html>';

let cachedLinkedom: LinkedomModule | undefined;

export function loadLinkedom(): LinkedomModule {
  if (cachedLinkedom) return cachedLinkedom;
  const requireFromHere = createRequire(__filename);
  const attempts: Array<() => unknown> = [
    () => requireFromHere('linkedom'),
    () => createRequire(requireFromHere.resolve('next/package.json'))('linkedom'),
    () => requireFromHere('../../../node_modules/linkedom'),
  ];
  for (const attempt of attempts) {
    try {
      cachedLinkedom = attempt() as LinkedomModule;
      return cachedLinkedom;
    } catch {
      // Try the next resolution path.
    }
  }
  throw new Error('Unable to resolve linkedom');
}

/**
 * Installs a linkedom window and its common DOM globals on `globalThis`, saving
 * property descriptors so cleanup restores pre-existing descriptors verbatim and
 * deletes globals that did not exist before installation.
 */
export function installLinkedom({
  html = DEFAULT_HTML,
  globals: extraGlobals = {},
  location,
}: InstallLinkedomOptions = {}): LinkedomInstance {
  const { window, document } = loadLinkedom().parseHTML(html, location ? { location } : undefined);
  const installed: Record<string, unknown> = {
    window,
    self: window,
    document,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    Element: window.Element,
    Node: window.Node,
    Text: window.Text,
    Comment: window.Comment,
    DocumentFragment: window.DocumentFragment,
    Document: window.Document,
    SVGElement: window.SVGElement,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    navigator: window.navigator,
    IS_REACT_ACT_ENVIRONMENT: true,
    ...extraGlobals,
  };
  const saved = Object.keys(installed).map(
    name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const
  );
  for (const [name, value] of Object.entries(installed)) {
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  }

  const cleanup = () => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  };

  const container = document.getElementById('root');
  if (!container) {
    cleanup();
    throw new Error('linkedom root missing');
  }
  return { window, document, container: container as HTMLElement, cleanup };
}
