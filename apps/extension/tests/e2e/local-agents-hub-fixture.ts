/* eslint-disable eslint/id-length, eslint/sort-keys, import/no-nodejs-modules, max-lines, typescript-eslint/consistent-type-definitions -- wire field names, fixture object order, and a local HTTP + WebSocket hub; AGENTS.md prefers type over interface */
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { z } from 'zod';
import { WebSocketServer } from 'ws';
import type { WebSocket as ClientWebSocket } from 'ws';

/*
 * A fake loopback hub for the local-agents E2E: it serves the pairing page and
 * speaks just enough WebSocket to run the SPEC handshake, auth, ext.hello, and
 * JSON-RPC envelopes. The framing is hand-rolled so the test adds no runtime
 * dependency to the extension package.
 */

export type FakeHubFrame = Record<string, unknown>;

const frameSchema = z.record(z.string(), z.unknown());

export type FakeHub = {
  close(): Promise<void>;
  connected: boolean;
  frames: FakeHubFrame[];
  /** A form whose fields hold text already, laid out in the unnamed wrappers real pages use. */
  formUrl: string;
  /** A single-use page: its document loads are counted, so a second request is visible. */
  oncePageHits(): number;
  onceUrl: string;
  origin: string | undefined;
  /** A plain HTML page the agent can navigate to; same loopback host as the pairing URL. */
  pageUrl: string;
  pairingUrl(hubId: string, token: string): string;
  port: number;
  /** A destination on this hub's origin that answers with a redirect to `target`. */
  redirectUrl(target: string): string;
  send(frame: FakeHubFrame): void;
  setAllowedOrigin(origin: string): void;
  setPairing(input: { key: string; token: string }): void;
  wsUrl: string;
};

const HUB_ID = '6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

export const fakeHubBase64Url = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString('base64url');

export const fakeHubMac = (key: string, message: string): string =>
  createHmac('sha256', Buffer.from(key, 'base64url')).update(message, 'utf8').digest('base64url');

export const fakeHubNonce = (fill: number): string =>
  fakeHubBase64Url(new Uint8Array(16).fill(fill));

export const FAKE_HUB_ID = HUB_ID;

type PairingState = {
  allowedOrigin: string | null;
  key: string | null;
  /** Document requests the one-time page has served: a second load would mean the URL was requested twice. */
  oncePageHits: number;
  token: string | null;
  wsUrl: string;
};

const PAIRING_PAGE_HTML = '<!doctype html><html><body>Pairing in progress…</body></html>';

/** A plain page for the agent to navigate to and snapshot; no script, no secrets. */
const AGENT_PAGE_HTML = `<!doctype html>
<html>
  <head><title>Bridge page</title></head>
  <body>
    <h1>Bridge page</h1>
    <p>The agent reached this page through the extension runtime.</p>
    <a href="/next">Next</a>
    <button type="button">Go</button>
  </body>
</html>`;

const FORM_PAGE_HTML = `<!doctype html>
<html>
  <head><title>Form page</title></head>
  <body>
    <main>
      <div>
        <h2>Contact</h2>
        <div><label for="email">Email</label><input id="email" value="draft@example.com"></div>
        <div><input id="work-email" type="email" aria-label="Work email" value="draft@example.com"></div>
        <div><input id="age" type="number" aria-label="Age" value="42"></div>
      </div>
      <div><textarea id="notes" aria-label="Notes">draft notes</textarea></div>
      <div><div id="bio" contenteditable="true" role="textbox" aria-label="Bio">draft bio</div></div>
      <div><button type="button">Submit</button><div><p id="status">idle</p></div></div>
    </main>
  </body>
</html>`;

const startServer = async (state: PairingState): Promise<Server> => {
  const handleRequest = async (request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const { origin } = request.headers;

    if (url.pathname === '/__kilo_browser_pair/key') {
      const corsHeaders =
        typeof origin === 'string' ? { 'access-control-allow-origin': origin } : {};

      if (request.method === 'OPTIONS') {
        response.writeHead(204, {
          ...corsHeaders,
          'access-control-allow-headers': 'content-type',
          'access-control-allow-methods': 'POST',
        });
        response.end();

        return;
      }

      if (request.method !== 'POST') {
        response.writeHead(405, corsHeaders);
        response.end();

        return;
      }

      // The hub allowlists the extension origin; a missing Origin is a refusal.
      if (
        typeof origin !== 'string' ||
        state.allowedOrigin === null ||
        origin !== state.allowedOrigin
      ) {
        response.writeHead(403, corsHeaders);
        response.end();

        return;
      }

      let raw = '';

      for await (const chunk of request) {
        raw += typeof chunk === 'string' ? chunk : String(chunk);
      }

      const body = z.object({ t: z.string() }).safeParse(JSON.parse(raw || '{}'));

      if (!body.success) {
        response.writeHead(400, corsHeaders);
        response.end();

        return;
      }

      if (state.key === null || body.data.t !== state.token) {
        response.writeHead(404, corsHeaders);
        response.end();

        return;
      }

      response.writeHead(200, {
        ...corsHeaders,
        'cache-control': 'no-store',
        'content-type': 'application/json',
      });
      response.end(JSON.stringify({ key: state.key, v: 1, ws: state.wsUrl }));

      return;
    }

    if (url.pathname.startsWith('/__kilo_browser_pair')) {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(PAIRING_PAGE_HTML);

      return;
    }

    // The page the agent drives: same loopback host, no credentials, no script.
    if (url.pathname === '/page') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(AGENT_PAGE_HTML);

      return;
    }

    if (url.pathname === '/form') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(FORM_PAGE_HTML);

      return;
    }

    // A single-use destination: the first document load is the one the agent asked for, a second one would spend it again.
    if (url.pathname === '/once') {
      state.oncePageHits += 1;
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(AGENT_PAGE_HTML);

      return;
    }

    // A destination that answers with a redirect to `to`, so the browser loads that address.
    if (url.pathname === '/redirect') {
      const target = url.searchParams.get('to') ?? '';

      response.writeHead(302, { location: target });
      response.end();

      return;
    }

    response.writeHead(404);
    response.end();
  };
  const server = createServer((request, response) => {
    void (async (): Promise<void> => {
      try {
        await handleRequest(request, response);
      } catch (error: unknown) {
        if (!response.headersSent) {
          response.writeHead(error instanceof SyntaxError ? 400 : 500);
        }

        if (!response.writableEnded) {
          response.end();
        }
      }
    })();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return server;
};

export const startFakeHub = async (): Promise<FakeHub> => {
  const state: PairingState = {
    allowedOrigin: null,
    key: null,
    oncePageHits: 0,
    token: null,
    wsUrl: '',
  };
  const server = await startServer(state);
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  const wsUrl = `ws://127.0.0.1:${port}/__kilo_browser`;
  state.wsUrl = wsUrl;
  let socket: ClientWebSocket | null = null;
  const wss = new WebSocketServer({ noServer: true });
  let closePromise: Promise<void> | null = null;
  const closeHub = (): Promise<void> => {
    closePromise ??= (async () => {
      for (const client of wss.clients) {
        client.terminate();
      }

      wss.close();
      const closed = once(server, 'close');

      server.close();
      server.closeAllConnections();
      await closed;
    })();

    return closePromise;
  };
  const hub: FakeHub = {
    close: closeHub,
    connected: false,
    frames: [],
    formUrl: `http://127.0.0.1:${port}/form`,
    oncePageHits: () => state.oncePageHits,
    onceUrl: `http://127.0.0.1:${port}/once`,
    origin: undefined,
    pageUrl: `http://127.0.0.1:${port}/page`,
    setAllowedOrigin: origin => {
      state.allowedOrigin = origin;
    },
    setPairing: input => {
      state.key = input.key;
      state.token = input.token;
    },
    pairingUrl: (hubId, token) =>
      `http://127.0.0.1:${port}/__kilo_browser_pair#v=1&hub=${hubId}&t=${encodeURIComponent(token)}&ws=${encodeURIComponent(wsUrl)}`,
    port,
    redirectUrl: target => `http://127.0.0.1:${port}/redirect?to=${encodeURIComponent(target)}`,
    send: frame => {
      socket?.send(JSON.stringify(frame));
    },
    wsUrl,
  };

  server.on('upgrade', (request: IncomingMessage, stream: Duplex, head: Buffer) => {
    const { origin } = request.headers;

    if (typeof origin !== 'string') {
      stream.destroy();

      return;
    }

    wss.handleUpgrade(request, stream, head, (client: ClientWebSocket) => {
      socket = client;
      hub.origin = origin;
      hub.connected = true;

      client.on('message', (data: Buffer) => {
        const text = data.toString();

        try {
          hub.frames.push(frameSchema.parse(JSON.parse(text)));
        } catch {
          /* Malformed frames are ignored rather than crashing the test process. */
        }
      });
      client.on('close', () => {
        hub.connected = false;
      });
      client.on('error', () => {
        /* The close event drives connection state. */
      });
    });
  });

  return hub;
};
