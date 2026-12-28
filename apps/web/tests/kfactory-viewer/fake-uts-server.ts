import { createFakeUts, type FakeUts } from '@kilocode/web-shared/tests/helpers/uts-kilo-web.helper';
import http from 'node:http';
import { kfactoryViewerUtsClientKey } from './env';

export type FakeUtsServer = {
  sessions: FakeUts['sessions'];
  close: () => Promise<void>;
};

/** Serves the in-process fake UTS on the fixed development issuer origin the app calls. */
export async function startFakeUtsServer(): Promise<FakeUtsServer> {
  const privateJwk = kfactoryViewerUtsClientKey();
  const { kty, crv, x, kid } = JSON.parse(privateJwk) as Record<'kty' | 'crv' | 'x' | 'kid', string>;
  const publicKey = await crypto.subtle.importKey(
    'jwk',
    { kty, crv, x },
    { name: 'Ed25519' },
    false,
    ['verify']
  );
  const uts = createFakeUts({ privateJwk, publicKey, kid });

  const server = http.createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const answer = await uts.fetch(`${uts.issuer}${request.url ?? '/'}`, {
        method: request.method,
        body: new URLSearchParams(Buffer.concat(chunks).toString('utf8')),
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
    sessions: uts.sessions,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
