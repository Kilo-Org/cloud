import http from 'node:http';

export type FakeBlobServer = {
  url: string;
  close: () => Promise<void>;
};

export function createFakeOidcToken(): string {
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + 86_400,
      sub: 'kfactory-viewer-e2e',
    })
  ).toString('base64url');
  return `e2e.${payload}.signature`;
}

async function readRequestBody(request: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function startFakeBlobServer(port: number, token: string): Promise<FakeBlobServer> {
  const objects = new Map<string, { body: string; contentType: string }>();
  const baseUrl = `http://localhost:${port}`;

  const server = http.createServer(async (request, response) => {
    try {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const url = new URL(request.url ?? '/', baseUrl);
      if (request.method === 'PUT' && url.pathname === '/') {
        const pathname = url.searchParams.get('pathname');
        if (!pathname) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'missing_pathname' }));
          return;
        }
        const body = await readRequestBody(request);
        const contentTypeHeader = request.headers['x-content-type'];
        const contentType =
          typeof contentTypeHeader === 'string' ? contentTypeHeader : 'application/octet-stream';
        objects.set(pathname, { body, contentType });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            url: `${baseUrl}/${pathname}`,
            downloadUrl: `${baseUrl}/${pathname}`,
            pathname,
            contentType,
            contentDisposition: 'inline',
            etag: `"e2e-${objects.size}"`,
          })
        );
        return;
      }
      if (request.method === 'GET') {
        const pathname = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
        const object = objects.get(pathname);
        if (!object) {
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'not_found' }));
          return;
        }
        response.writeHead(200, {
          'content-type': object.contentType,
          'x-content-type-options': 'nosniff',
        });
        response.end(object.body);
        return;
      }
      if (request.method === 'POST' && url.pathname === '/delete') {
        const body = JSON.parse(await readRequestBody(request)) as { urls?: unknown };
        const urls = Array.isArray(body.urls) ? body.urls : [];
        for (const target of urls) {
          if (typeof target !== 'string') continue;
          let pathname = target;
          try {
            pathname = decodeURIComponent(new URL(target).pathname.replace(/^\/+/, ''));
          } catch {
            pathname = target.replace(/^\/+/, '');
          }
          objects.delete(pathname);
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ deleted: urls.length }));
        return;
      }
      response.writeHead(405);
      response.end();
    } catch {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'fake_blob_failure' }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve());
  });

  return {
    url: baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
      }),
  };
}
