// eslint-disable-next-line import/no-nodejs-modules -- runs the page's own script in a node context
import { createContext, runInContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import {
  contentSecurityPolicy,
  DEFAULT_VIEW_HEIGHT,
  VIEW_HOST_PAGE,
  viewArguments,
  viewDocument,
  viewExternalLink,
  viewHeightOf,
} from './remote-mcp-app';

/** The policy the CSP metadata a resource declared produces. */
const policyOf = (csp: Readonly<Record<string, unknown>>): string =>
  contentSecurityPolicy({ ui: { csp } });

describe('the policy a view runs under', () => {
  it('is nothing at all when the resource declared nothing', () => {
    expect(contentSecurityPolicy(undefined)).toBe(
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "img-src data:; font-src data:; media-src data:; connect-src 'none'; " +
        "frame-src 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
    );
    expect(contentSecurityPolicy({})).not.toContain('https://');
  });

  it('falls back to nothing when the metadata is not the shape the spec defines', () => {
    expect(contentSecurityPolicy({ ui: { csp: { connectDomains: 'https://api.example' } } })).toBe(
      contentSecurityPolicy(undefined)
    );
  });

  it('keeps only the origins the resource named, for what it named them for', () => {
    const policy = policyOf({
      connectDomains: ['https://api.example'],
      resourceDomains: ['https://cdn.example'],
    });
    expect(policy).toContain('connect-src https://api.example');
    expect(policy).toContain("script-src 'unsafe-inline' https://cdn.example");
    expect(policy).not.toContain('https://api.example https');
    expect(policy).toContain("frame-src 'none'");
  });

  it('drops a request that would widen the sandbox rather than trust it', () => {
    const policy = policyOf({
      connectDomains: [
        '*',
        "'unsafe-eval'",
        'https://ok.example',
        'https://a.example/x;y',
        'https://*',
        'https://*.example',
        'http://*',
        'https://*:8443',
        'https://ok.example/path',
        'https://user@ok.example',
      ],
      resourceDomains: ["'unsafe-inline' 'unsafe-eval'", 'data:text/html,<script>'],
    });
    expect(policy).toContain('connect-src https://ok.example');
    expect(policy).not.toContain('*');
    expect(policy).not.toContain('unsafe-eval');
    expect(policy).not.toContain('data:text/html');
    expect(policy).not.toContain('/path');
    expect(policy).not.toContain('@');
  });

  it('names each source as the origin it is, and nothing longer', () => {
    const policy = policyOf({
      connectDomains: [
        'https://api.example:8443',
        'wss://socket.example',
        'https://slash.example/',
        'https://смр.example',
      ],
      resourceDomains: ['http://127.0.0.1:8080', 'https://cdn.example'],
      baseUriDomains: ['https://[::1]:3000'],
    });
    expect(policy).toContain(
      'connect-src https://api.example:8443 wss://socket.example https://slash.example https://смр.example'
    );
    expect(policy).toContain(
      "script-src 'unsafe-inline' http://127.0.0.1:8080 https://cdn.example"
    );
    expect(policy).toContain('base-uri https://[::1]:3000');
  });

  it('drops a port no origin can have', () => {
    const policy = policyOf({
      connectDomains: [
        'https://api.example:0',
        'https://api.example:99999',
        'https://api.example:443',
      ],
    });
    expect(policy).toContain('connect-src https://api.example:443');
    expect(policy).not.toContain(':0');
    expect(policy).not.toContain('99999');
  });
});

describe('the document a view draws', () => {
  it('carries its policy before anything the resource wrote', () => {
    const document = viewDocument(
      '<html><head><title>x</title></head><body><script></script></body></html>',
      "default-src 'none'"
    );
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(document.indexOf('<title>'));
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(document.indexOf('<script>'));
  });

  it('still holds a document with no head, because a view is not required to have one', () => {
    const document = viewDocument('<p>a view</p>', "default-src 'none'");
    expect(document.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(document).toContain('<p>a view</p>');
  });

  it('keeps the doctype first, so a document without a head is not drawn in quirks mode', () => {
    const document = viewDocument(
      '<!doctype html><html><body><p>a view</p></body></html>',
      "default-src 'none'"
    );
    expect(document.startsWith('<!doctype html>')).toBe(true);
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(
      document.indexOf('<p>a view</p>')
    );
  });

  /* Each resource writes its head marker in a different position; the policy
     is still the first token the parser reads, after the doctype. */
  it.each([
    '<!-- <head> --><html><head><title>x</title></head><body></body></html>',
    '<script>const tag = "<head>";</script><html><head><title>x</title></head></html>',
    '<style>/* <head> */</style><html><head><title>x</title></head></html>',
    '<html data-note="<head>"><head><title>x</title></head></html>',
  ])('keeps the policy ahead of every part of the document, at any head position', html => {
    const document = viewDocument(html, "default-src 'none'");
    expect(document.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(document.indexOf('<head>'));
    expect(document.split('Content-Security-Policy')).toHaveLength(2);
  });

  it('keeps a byte-order mark and a doctype in front of the policy', () => {
    const document = viewDocument(
      '\uFEFF<!doctype html><!-- <head> --><html><head></head></html>',
      "default-src 'none'"
    );
    expect(document.startsWith('\uFEFF<!doctype html><meta ')).toBe(true);
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(
      document.indexOf('<!-- <head> -->')
    );
  });

  it('keeps a doctype that follows comments and whitespace in front of the policy', () => {
    const document = viewDocument(
      '<!-- a note -->\n<!doctype html><html><body><p>a view</p></body></html>',
      "default-src 'none'"
    );
    expect(document.startsWith('<!-- a note -->\n<!doctype html><meta ')).toBe(true);
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(
      document.indexOf('<p>a view</p>')
    );
  });

  /* Each document starts with a declaration that a parser reads as a comment
     of some length, and then with markup of its own. The policy follows the
     prologue the parser actually reads, so it comes before that markup. */
  it.each([
    '<?x><script>run()</script>?><!doctype html><html><head></head></html>',
    '<!--><script>run()</script>--><!doctype html><html><head></head></html>',
    '<!---><script>run()</script><!doctype html><html><head></head></html>',
    '<!note><script>run()</script><!doctype html><html><head></head></html>',
    '<!----><script>run()</script><!doctype html><html><head></head></html>',
    '<!-- a --!><script>run()</script><!-- b --><!doctype html><html><head></head></html>',
    '<!-- never closed <script>run()</script>',
  ])('places the policy in front of every token the document’s prologue does not own', html => {
    const document = viewDocument(html, "default-src 'none'");
    expect(document.startsWith('<meta http-equiv="Content-Security-Policy"')).toBe(true);
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(document.indexOf('<script>'));
    expect(document.split('Content-Security-Policy')).toHaveLength(2);
  });

  it('keeps a byte-order mark first when the document has no doctype', () => {
    const document = viewDocument('\uFEFF<script></script>', "default-src 'none'");
    expect(document.startsWith('\uFEFF<meta ')).toBe(true);
    expect(document.indexOf('Content-Security-Policy')).toBeLessThan(document.indexOf('<script>'));
  });

  it('reads a comment that never closes as the rest of the document', () => {
    const document = viewDocument(
      '<!-- open <!doctype html><html><head></head></html>',
      "default-src 'none'"
    );
    expect(document.startsWith('<meta ')).toBe(true);
  });
});

type FrameWindow = { postMessage: (data: unknown, targetOrigin: string) => void };

/** The iframe the page owns: the document it swaps in, and no URL of its own. */
type Frame = { contentWindow: FrameWindow | null; srcdoc: string; src?: string; title?: string };

/** The seam the app calls on the page, and the event a stray message arrives as. */
type Host = { mount: (html: string, label?: string) => void; deliver: (text: string) => void };
type RelayEvent = { source?: unknown; data?: unknown };

/**
 * The page as a webview runs it: its own script in a fresh context over one
 * iframe, one bridge and the listeners it registers.
 */
const runPage = () => {
  const script = /<script>([\s\S]*)<\/script>/.exec(VIEW_HOST_PAGE)?.[1] ?? '';
  const posted: string[] = [];
  const delivered: { data: unknown; targetOrigin: string }[] = [];
  const listeners: ((event: RelayEvent) => void)[] = [];
  const frameWindow: FrameWindow = {
    postMessage: (data, targetOrigin) => void delivered.push({ data, targetOrigin }),
  };
  const frame: Frame = { contentWindow: frameWindow, srcdoc: '' };
  const sandbox: Record<string, unknown> = {
    document: { getElementById: (id: string) => (id === 'view' ? frame : null) },
    ReactNativeWebView: { postMessage: (text: string) => posted.push(text) },
    addEventListener: (type: string, listener: (event: RelayEvent) => void) =>
      type === 'message' && listeners.push(listener),
  };
  const context = createContext(sandbox);
  // The page reads `window` as itself, the way a webview's global object is.
  runInContext(`window = globalThis;\n${script}`, context);
  return {
    host: sandbox.kiloMcpHost as Host,
    frame,
    frameWindow,
    posted,
    delivered,
    emit: (event: RelayEvent) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
};

describe('the page a view is drawn in', () => {
  it('runs the view in a sandbox that can script and nothing else', () => {
    expect(VIEW_HOST_PAGE).toContain('sandbox="allow-scripts"');
    for (const widened of 'allow-same-origin allow-top-navigation allow-popups allow-forms allow-modals'.split(
      ' '
    )) {
      expect(VIEW_HOST_PAGE).not.toContain(widened);
    }
  });

  it('draws the resource document into the frame, and gives it no URL to fetch', () => {
    const page = runPage();
    page.host.mount('<p>halo</p>');
    expect(page.frame.srcdoc).toBe('<p>halo</p>');
    // The view cannot reach the network on its own say.
    expect(page.frame.src).toBeUndefined();
  });

  it('names the frame for assistive technology when the mount carries a label', () => {
    const page = runPage();
    page.host.mount('<p>halo</p>', 'Interactive chart');
    expect(page.frame.title).toBe('Interactive chart');
    expect(page.frame.srcdoc).toBe('<p>halo</p>');
  });

  it('replaces the frame name on a second mount', () => {
    const page = runPage();
    page.host.mount('<p>halo</p>', 'Interactive chart');
    page.host.mount('<p>again</p>', 'Trading table');
    expect(page.frame.title).toBe('Trading table');
    expect(page.frame.srcdoc).toBe('<p>again</p>');
  });

  it('leaves an existing frame name alone when the mount carries no label', () => {
    const page = runPage();
    page.host.mount('<p>halo</p>', 'Interactive chart');
    page.host.mount('<p>again</p>');
    expect(page.frame.title).toBe('Interactive chart');
    expect(page.frame.srcdoc).toBe('<p>again</p>');
  });

  it('relays only the frame’s own messages, and posts them as text', () => {
    const page = runPage();
    page.emit({ source: {}, data: 'x' });
    expect(page.posted).toEqual([]);
    page.emit({ source: undefined, data: 'x' });
    expect(page.posted).toEqual([]);
    page.emit({ source: page.frameWindow, data: 'hello' });
    expect(page.posted).toEqual(['hello']);
    page.emit({ source: page.frameWindow, data: { kind: 'chart' } });
    expect(page.posted).toEqual(['hello', '{"kind":"chart"}']);
  });

  it('delivers a bridge message into the frame, and nothing while no frame is there', () => {
    const page = runPage();
    page.host.deliver('{"kind":"chart"}');
    expect(page.delivered).toEqual([{ data: { kind: 'chart' }, targetOrigin: '*' }]);
    page.frame.contentWindow = null;
    page.host.deliver('{"kind":"chart"}');
    expect(page.delivered).toHaveLength(1);
  });
});

describe('the box a view takes in the transcript', () => {
  it('keeps the row where it was until the view reports a size', () => {
    expect(viewHeightOf(undefined)).toBe(DEFAULT_VIEW_HEIGHT);
    expect(viewHeightOf(210)).toBe(210);
  });

  it('holds a view that reports too little or too much inside the row', () => {
    expect(viewHeightOf(4)).toBe(120);
    expect(viewHeightOf(4096)).toBe(520);
  });
});

describe('the arguments a view is handed', () => {
  it('are the model’s, without the field the harness adds to every call', () => {
    expect(viewArguments({ wait: true, city: 'Oslo' })).toEqual({ city: 'Oslo' });
    expect(viewArguments({})).toEqual({});
  });
});

describe('the external links a view may open', () => {
  it('opens only public HTTPS destinations and rejects the rest', () => {
    const v6 = 'https://[2606:4700:4700::1111]/dns';
    const ok = (r: string, href: string, host: string): void => {
      expect(viewExternalLink(r)).toEqual({ href, host });
    };
    ok('https://Example.COM/path?q=1', 'https://example.com/path?q=1', 'example.com');
    ok('https://example.com.:8443/x', 'https://example.com.:8443/x', 'example.com:8443');
    ok(v6, v6, '[2606:4700:4700::1111]');
    const badUrls =
      'http://example.com/ tel:+15551234567 mailto:hello@example.com file:///tmp/example data:text/html,hi custom://example.com/ not-a-url https:// https://user@example.com/ https://user:secret@example.com/';
    const badHosts =
      'localhost localhost. api.localhost local printer.local service.internal home.arpa router.home.arpa localdomain host.localdomain intranet 127.0.0.1 127.1 10.0.0.1 169.254.169.254 172.16.0.1 192.168.1.1 192.0.2.1 198.51.100.1 203.0.113.1 [::1] [::] [fe80::1] [fc00::1] [fd12::1] [ff02::1] [2001:db8::1] [::ffff:127.0.0.1] [64:ff9b::808:808] [2002:7f00:1::] [2001:2::]';
    const rejected = [
      ...badUrls.split(' '),
      ['java', 'script:void(0)'].join(''),
      ...badHosts.split(' ').map(host => `https://${host}/`),
    ];
    expect(rejected.filter(raw => viewExternalLink(raw) !== undefined)).toEqual([]);
  });
});
