// Fixtures for the Vercel production exporter's tests: an Infisical stand-in that keeps folders and
// secrets in memory and answers the requests the exporter makes, with hooks for the refusals a real
// server returns.
function json(value, status) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

export function fakeInfisical({ initial = {}, getStatus, postStatus, folderStatus, tamper } = {}) {
  const folders = new Set();
  const store = new Map(Object.entries(initial));
  const requests = [];

  async function folderRequest(body) {
    const key = `${body.environment}|${body.path}|${body.name}`;
    requests.push({ route: 'folder', method: 'POST', name: body.name, path: body.path, body });
    const status = folderStatus?.(body.name) ?? 200;
    if (status !== 200) return json({ message: 'Fixture refusal' }, status);
    if (folders.has(key)) {
      return json(
        { message: `Folder with name '${body.name}' already exists in path '${body.path}'` },
        400
      );
    }
    folders.add(key);
    return json({ folder: { name: body.name, path: body.path } }, 200);
  }

  async function fetchImpl(url, init = {}) {
    const { pathname, searchParams } = new URL(url);
    const method = init.method ?? 'GET';

    if (pathname === '/api/v2/folders') {
      if (method !== 'POST') return json({ message: 'Method not allowed' }, 405);
      return folderRequest(JSON.parse(init.body));
    }

    const name = decodeURIComponent(pathname.slice('/api/v4/secrets/'.length));
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    const secretPath = method === 'POST' ? body.secretPath : searchParams.get('secretPath');
    requests.push({ route: 'secret', method, name, secretPath, body });

    if (method === 'GET') {
      const key = `${secretPath}/${name}`;
      const status = getStatus?.(name, requests) ?? 200;
      if (status !== 200) return json({ statusCode: status, error: 'Fixture' }, status);
      if (!store.has(key)) return json({ statusCode: 404, error: 'NotFound' }, 404);
      return json(
        {
          secret: {
            secretKey: name,
            environment: 'production',
            secretPath,
            type: 'shared',
            secretValue: store.get(key),
          },
        },
        200
      );
    }

    if (method === 'POST') {
      const status = postStatus?.(name) ?? 200;
      if (status !== 200) return json({ statusCode: status, error: 'Fixture' }, status);
      const key = `${body.secretPath}/${name}`;
      if (store.has(key)) {
        return json(
          {
            statusCode: 400,
            error: 'BadRequest',
            message: `Secret '${name}' already exists in path '${body.secretPath}' of environment '${body.environment}'`,
          },
          400
        );
      }
      store.set(key, tamper === undefined ? body.secretValue : tamper(name, body.secretValue));
      return json(
        {
          secret: {
            secretKey: name,
            version: 1,
            environment: body.environment,
            secretPath: body.secretPath,
            type: 'shared',
            secretValue: body.secretValue,
          },
        },
        200
      );
    }

    return json({ statusCode: 405, error: 'MethodNotAllowed' }, 405);
  }

  return { folders, store, requests, fetchImpl };
}
