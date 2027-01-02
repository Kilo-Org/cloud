import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { del, get, put } from '@vercel/blob';
import { createLocalOidcToken, startLocalBlobServer } from './local-blob-server';

describe('local Blob substitute', () => {
  const storeId = 'store_local_m0_test';
  const token = createLocalOidcToken();
  let dataDir: string;
  let previousApiUrl: string | undefined;

  beforeEach(() => {
    dataDir = mkdtempSync(path.join(tmpdir(), 'kfactory-local-blob-'));
    previousApiUrl = process.env.VERCEL_BLOB_API_URL;
  });

  afterEach(() => {
    if (previousApiUrl === undefined) delete process.env.VERCEL_BLOB_API_URL;
    else process.env.VERCEL_BLOB_API_URL = previousApiUrl;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('supports upload, exact readback, download, deletion and persistence across restarts', async () => {
    const server = await startLocalBlobServer({
      port: 0,
      host: '127.0.0.1',
      storeId,
      token,
      dataDir,
      publicUrl: 'http://127.0.0.1:0',
    });
    const url = `http://127.0.0.1:${server.port}`;
    process.env.VERCEL_BLOB_API_URL = url;
    try {
      const created = await put('factory/check.txt', 'exact sentinel bytes', {
        access: 'private',
        storeId,
        oidcToken: token,
        contentType: 'text/plain; charset=utf-8',
        addRandomSuffix: false,
        allowOverwrite: false,
      });
      expect(created.pathname).toBe('factory/check.txt');

      const read = await get(`${url}/factory/check.txt`, {
        access: 'private',
        storeId,
        oidcToken: token,
        useCache: false,
      });
      expect(read?.statusCode).toBe(200);
      expect(await new Response(read?.stream).text()).toBe('exact sentinel bytes');

      const persisted = await startLocalBlobServer({
        port: 0,
        host: '127.0.0.1',
        storeId,
        token,
        dataDir,
        publicUrl: url,
      });
      const restartedUrl = `http://127.0.0.1:${persisted.port}`;
      try {
        process.env.VERCEL_BLOB_API_URL = restartedUrl;
        const afterRestart = await get(`${restartedUrl}/factory/check.txt`, {
          access: 'private',
          storeId,
          oidcToken: token,
          useCache: false,
        });
        expect(afterRestart?.statusCode).toBe(200);
        expect(await new Response(afterRestart?.stream).text()).toBe('exact sentinel bytes');
      } finally {
        await persisted.close();
      }
      process.env.VERCEL_BLOB_API_URL = url;

      await del('factory/check.txt', { storeId, oidcToken: token });
      const deleted = await get(`${url}/factory/check.txt`, {
        access: 'private',
        storeId,
        oidcToken: token,
        useCache: false,
      });
      expect(deleted).toBeNull();
    } finally {
      await server.close();
    }
  });

  it('uses the resolved port in the advertised URL when started on port 0 without publicUrl', async () => {
    const server = await startLocalBlobServer({
      port: 0,
      host: '127.0.0.1',
      storeId,
      token,
      dataDir,
    });
    try {
      expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
      expect(server.url).not.toContain(':0');
      process.env.VERCEL_BLOB_API_URL = server.url;
      const created = await put('factory/resolved-port.txt', 'resolved', {
        access: 'private',
        storeId,
        oidcToken: token,
        addRandomSuffix: false,
      });
      expect(created.url).toContain(`http://127.0.0.1:${server.port}/`);
    } finally {
      await server.close();
    }
  });

  it('rejects missing store ids and injects controlled failures', async () => {
    const server = await startLocalBlobServer({
      port: 0,
      host: '127.0.0.1',
      storeId,
      token,
      dataDir,
      publicUrl: 'http://127.0.0.1:0',
    });
    const url = `http://127.0.0.1:${server.port}`;
    process.env.VERCEL_BLOB_API_URL = url;
    try {
      await expect(
        put('factory/wrong-store.txt', 'nope', {
          access: 'private',
          storeId: 'store_local_wrong',
          oidcToken: token,
          addRandomSuffix: false,
        })
      ).rejects.toThrow();
      expect(server.stats().requests.some(item => item.operation === 'store')).toBe(true);

      server.setFault({
        operation: 'put',
        status: 503,
        code: 'bad_request',
        error: 'upload_failed',
        remaining: 1,
      });
      await expect(
        put('factory/faulted.txt', 'nope', {
          access: 'private',
          storeId,
          oidcToken: token,
          addRandomSuffix: false,
        })
      ).rejects.toThrow();
      await expect(
        put('factory/faulted.txt', 'ok after clear', {
          access: 'private',
          storeId,
          oidcToken: token,
          addRandomSuffix: false,
        })
      ).resolves.toMatchObject({ pathname: 'factory/faulted.txt' });

      server.setFault({
        operation: 'delete',
        status: 503,
        code: 'bad_request',
        error: 'delete_failed',
        remaining: 1,
      });
      await expect(del('factory/faulted.txt', { storeId, oidcToken: token })).rejects.toThrow();
      expect(server.stats().count).toBe(1);
      await expect(
        del('factory/faulted.txt', { storeId, oidcToken: token })
      ).resolves.toBeUndefined();
      expect(server.stats().count).toBe(0);
    } finally {
      await server.close();
    }
  });
});
