import http from 'node:http';
import { startRecordingProxy } from './local-recorder';

async function startEchoServer(): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        method: request.method,
        url: request.url,
        organization: request.headers['x-kilocode-organizationid'] ?? null,
        transferEncoding: request.headers['transfer-encoding'] ?? null,
        contentLength: request.headers['content-length'] ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      })
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected address');
  return { server, url: `http://127.0.0.1:${address.port}` };
}

describe('startRecordingProxy', () => {
  it('forwards requests, records organization headers without credentials, and supports hold and drop', async () => {
    const echo = await startEchoServer();
    const proxy = await startRecordingProxy({ port: 0, targetBaseUrl: echo.url });
    try {
      const forwarded = await fetch(`${proxy.url}/echo?x=1`, {
        method: 'POST',
        headers: {
          authorization: 'Bearer super-secret-token',
          'x-kilocode-organizationid': '00000000-0000-4000-8000-000000000001',
          'idempotency-key': 'key-1',
        },
        body: 'payload',
      });
      expect(await forwarded.json()).toMatchObject({
        method: 'POST',
        url: '/echo?x=1',
        organization: '00000000-0000-4000-8000-000000000001',
        body: 'payload',
      });
      const requestLog = proxy.requests()[0];
      expect(requestLog).toMatchObject({
        method: 'POST',
        path: '/echo',
        status: 200,
        credential: 'bearer',
        hasIdempotencyKey: true,
        organizationHeaders: ['00000000-0000-4000-8000-000000000001'],
      });
      expect(JSON.stringify(proxy.requests())).not.toContain('super-secret-token');

      const chunked = await new Promise<{
        status: number;
        body: string;
        transferEncoding: string | null;
        contentLength: string | null;
      }>((resolve, reject) => {
        const request = http.request(
          `${proxy.url}/chunked`,
          { method: 'POST', headers: { 'transfer-encoding': 'chunked' } },
          response => {
            const chunks: Buffer[] = [];
            response.on('data', chunk => chunks.push(Buffer.from(chunk)));
            response.on('end', () => {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                transferEncoding?: string | null;
                contentLength?: string | null;
                body?: string;
              };
              resolve({
                status: response.statusCode ?? 0,
                body: parsed.body ?? '',
                transferEncoding: parsed.transferEncoding ?? null,
                contentLength: parsed.contentLength ?? null,
              });
            });
            response.on('error', reject);
          }
        );
        request.on('error', reject);
        request.write('chunk-one');
        request.write('chunk-two');
        request.end();
      });
      expect(chunked.status).toBe(200);
      expect(chunked.body).toBe('chunk-onechunk-two');
      expect(chunked.transferEncoding).toBeNull();
      expect(chunked.contentLength).toBe(String('chunk-onechunk-two'.length));

      proxy.holdNext({ method: 'GET', pathPrefix: '/held' });
      const held = fetch(`${proxy.url}/held`);
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(proxy.pending()).toHaveLength(1);
      proxy.releaseAll();
      await expect((await held).json()).resolves.toMatchObject({ url: '/held' });

      proxy.dropNextResponse({ method: 'POST', pathPrefix: '/drop' });
      const dropped = await fetch(`${proxy.url}/drop`, { method: 'POST', body: 'committed' });
      expect(dropped.status).toBe(502);
      expect(proxy.requests().at(-1)).toMatchObject({ method: 'POST', path: '/drop', status: 200 });
    } finally {
      await proxy.close();
      await new Promise<void>(resolve => echo.server.close(() => resolve()));
    }
  });
});
