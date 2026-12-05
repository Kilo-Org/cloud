import { readBoundedStream } from '@kilocode/worker-utils/bounded-stream-reader';
import path from 'node:path';
import { getPlatformProxy } from 'wrangler';
import { AwsClient } from 'aws4fetch';
import { z } from 'zod';
import type { ArtifactObjectStore } from '../src/sandbox-control/runtime-artifact-keys.js';
import {
  RUNTIME_HARD_MAX_TRANSFER_BYTES,
  RUNTIME_DESCRIPTOR_MAX_BYTES,
} from '../src/sandbox-control/runtime-release.js';

export function remoteArtifactStore(options: {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** Set for R2 temporary credentials (scripts/ci/r2-temp-credentials.sh); absent for a key pair. */
  sessionToken?: string;
  request?: typeof fetch;
}): ArtifactObjectStore {
  z.string()
    .regex(/^[a-f0-9]{32}$/)
    .parse(options.accountId);
  z.string()
    .regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/)
    .parse(options.bucket);
  const signer = new AwsClient({
    accessKeyId: options.accessKeyId,
    secretAccessKey: options.secretAccessKey,
    ...(options.sessionToken ? { sessionToken: options.sessionToken } : {}),
    service: 's3',
    region: 'auto',
  });
  const request = options.request ?? fetch;
  /**
   * The handler consumes the response inside the retry loop, so a timeout or reset while a
   * payload body is streaming is retried like a failed request. Errors thrown by the handler
   * itself are definitive answers and are not retried.
   */
  const send = async <T>(
    key: string,
    method: string,
    handle: (response: Response) => Promise<T>,
    bytes?: Uint8Array,
    contentType?: string
  ): Promise<T> => {
    if (!/^runtime-artifacts\/v1\/[a-z0-9/._-]+$/.test(key) || key.includes('..')) {
      throw new Error('invalid runtime artifact key');
    }
    const timeoutMs = isPayloadKey(key) ? 5 * 60_000 : 60_000;
    for (let attempt = 1; ; attempt += 1) {
      try {
        const signed = await signer.sign(
          `https://${options.accountId}.r2.cloudflarestorage.com/${options.bucket}/${key}`,
          {
            method,
            ...(bytes
              ? {
                  body: new Uint8Array(bytes).buffer,
                  headers: {
                    'If-None-Match': '*',
                    'Content-Type': contentType ?? 'application/json',
                  },
                }
              : {}),
          }
        );
        const response = await request(signed, { signal: AbortSignal.timeout(timeoutMs) });
        if ((response.status !== 429 && response.status < 500) || attempt >= STORE_ATTEMPTS)
          return await handle(response);
        await response.body?.cancel();
      } catch (error) {
        if (!isTransportError(error)) throw error;
        if (attempt >= STORE_ATTEMPTS)
          throw new Error(`runtime store ${method} ${key} failed after ${attempt} attempts`, {
            cause: error,
          });
      }
      await new Promise(resolve => setTimeout(resolve, attempt * 1_000));
    }
  };
  return {
    async putIfAbsent(key, bytes, contentType) {
      const existing = await send(key, 'HEAD', async response => {
        await response.body?.cancel();
        return response.status;
      });
      if (existing >= 200 && existing < 300) return false;
      if (existing !== 404) throw new Error(`runtime store HEAD failed (${existing})`);
      const status = await send(
        key,
        'PUT',
        async response => {
          await response.body?.cancel();
          return response.status;
        },
        bytes,
        contentType
      );
      if (status === 412) return false;
      if (status < 200 || status >= 300) throw new Error(`runtime store PUT failed (${status})`);
      return true;
    },
    getBytes(key) {
      return send(key, 'GET', async response => {
        if (response.status === 404) {
          if (response.body) {
            const result = await readBoundedStream(
              response.body as ReadableStream<Uint8Array>,
              4096
            );
            if (!result.ok) throw new Error('Runtime store error response exceeds its byte cap');
            const body = new TextDecoder().decode(result.bytes);
            if (/<Code>\s*NoSuchBucket\s*<\/Code>/.test(body))
              throw new Error('Runtime publication bucket does not exist');
          }
          return null;
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error(`runtime store GET failed (${response.status})`);
        }
        if (!response.body) throw new Error('runtime store returned no object body');
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        const cap = isPayloadKey(key)
          ? RUNTIME_HARD_MAX_TRANSFER_BYTES
          : RUNTIME_DESCRIPTOR_MAX_BYTES;
        try {
          for (;;) {
            const result = await reader.read();
            if (result.done) break;
            const chunk: unknown = result.value;
            if (!(chunk instanceof Uint8Array))
              throw new Error('runtime store returned a non-binary chunk');
            size += chunk.byteLength;
            if (size > cap) throw new Error('runtime store object exceeds its byte cap');
            chunks.push(chunk);
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return bytes;
      });
    },
  };
}

const STORE_ATTEMPTS = 3;

/** Payload objects and cached source tarballs are large; descriptors and handoffs are small. */
const isPayloadKey = (key: string) => key.includes('/objects/') || key.includes('/sources/');

/** Network failures, resets and timeouts, including those raised while reading a body. */
const isTransportError = (error: unknown) =>
  error instanceof TypeError ||
  (error instanceof DOMException && (error.name === 'TimeoutError' || error.name === 'AbortError'));

/** Use the same private bucket API and persistence as local Wrangler development. */
export async function localR2ArtifactStore(packageRoot: string) {
  const platform = await getPlatformProxy<{ RUNTIME_RELEASE_BUCKET?: R2Bucket }>({
    configPath: path.join(packageRoot, 'wrangler.jsonc'),
    environment: 'dev',
    persist: { path: path.join(packageRoot, '.wrangler/state/v3') },
    remoteBindings: false,
  });
  const bucket = platform.env.RUNTIME_RELEASE_BUCKET;
  if (!bucket) {
    await platform.dispose();
    throw new Error('Local runtime bucket is not configured');
  }
  const store: ArtifactObjectStore = {
    async putIfAbsent(key, bytes, contentType) {
      if ((await bucket.head(key)) !== null) return false;
      return (
        (await bucket.put(key, new Uint8Array(bytes), {
          onlyIf: { etagDoesNotMatch: '*' },
          httpMetadata: { contentType },
        })) !== null
      );
    },
    async getBytes(key) {
      const object = await bucket.get(key);
      return object === null ? null : new Uint8Array(await object.arrayBuffer());
    },
  };
  return { store, dispose: platform.dispose };
}
