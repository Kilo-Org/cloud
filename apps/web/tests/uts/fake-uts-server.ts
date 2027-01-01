import {
  createFakeUts,
  type FakeSession,
} from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import http from 'node:http';
import { fakeUtsClientKey } from './client-key';

/** Test-only: workers add sessions here, because the server runs in Playwright's main process. */
const SESSIONS_PATH = '/__test/sessions';

export type FakeUtsServer = { close: () => Promise<void> };

export async function registerFakeUtsSession(handle: string, session: FakeSession): Promise<void> {
  const response = await fetch(`${UTS_ENDPOINTS.development.issuer}${SESSIONS_PATH}`, {
    method: 'POST',
    body: JSON.stringify({ handle, session }),
  });
  if (!response.ok) throw new Error(`Fake UTS refused the session: ${response.status}`);
}

/** Serves the in-process fake UTS on the fixed development issuer origin the app calls. */
export async function startFakeUtsServer(): Promise<FakeUtsServer> {
  const privateJwk = fakeUtsClientKey();
  const { kty, crv, x, kid } = JSON.parse(privateJwk) as Record<string, string>;
  const publicJwk = { kty, crv, x };
  const publicKey = await crypto.subtle.importKey('jwk', publicJwk, 'Ed25519', false, ['verify']);
  const uts = createFakeUts({ privateJwk, publicKey, kid });

  const server = http.createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const body = Buffer.concat(chunks).toString('utf8');
      if (request.method === 'POST' && request.url === SESSIONS_PATH) {
        const added = JSON.parse(body) as { handle: string; session: FakeSession };
        uts.sessions.set(added.handle, added.session);
        response.writeHead(204);
        response.end();
        return;
      }
      const answer = await uts.fetch(`${uts.issuer}${request.url ?? '/'}`, {
        method: request.method,
        body: new URLSearchParams(body),
        redirect: 'manual',
      });
      response.writeHead(answer.status, Object.fromEntries(answer.headers));
      response.end(await answer.text());
    } catch {
      response.writeHead(500);
      response.end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(new URL(uts.issuer).port), () => resolve());
  });

  return {
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
