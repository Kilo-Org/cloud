import { z } from 'zod';
import { fetchKiloServer, type KiloServer } from '../kilo-server-auth.js';

export {
  kilo2MessageSchema,
  kilo2SessionSchema,
  kilo2FormSchema,
  kilo2PermissionSchema,
  kilo2EventSchema,
} from '../../../src/shared/kilo2-conversation.js';
export type {
  Kilo2Message,
  Kilo2Session,
  Kilo2Event,
} from '../../../src/shared/kilo2-conversation.js';

export class Kilo2HttpError extends Error {
  static get ['name']() {
    return 'Kilo2HttpError';
  }

  constructor(
    readonly status: number,
    operation: string,
    readonly type?: 'rpc.unavailable'
  ) {
    super(`Kilo v2 ${operation} failed: HTTP ${status}`);
  }
}

export const KILO2_REQUEST_TIMEOUT_MS = 20_000;

export function createKilo2Api(server: KiloServer) {
  async function request(
    path: string,
    options: {
      method?: string;
      body?: unknown;
      signal?: AbortSignal;
      readRpcUnavailable?: { onAbort?: () => void };
    } = {}
  ): Promise<unknown> {
    const signal = options.signal ?? AbortSignal.timeout(KILO2_REQUEST_TIMEOUT_MS);
    const response = await fetchKiloServer(server, path, {
      method: options.method ?? 'GET',
      signal,
      ...(options.body === undefined
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(options.body),
          }),
    });
    if (!response.ok) {
      let type: Kilo2HttpError['type'];
      if (options.readRpcUnavailable && response.status === 400) {
        const body = z
          .object({ type: z.literal('rpc.unavailable') })
          .safeParse(await response.json().catch(() => undefined));
        if (signal.aborted) {
          try {
            options.readRpcUnavailable.onAbort?.();
          } finally {
            signal.throwIfAborted();
          }
        }
        if (body.success) type = body.data.type;
      }
      throw new Kilo2HttpError(response.status, path.split('?')[0], type);
    }
    if (response.status === 204) return undefined;
    return response.json();
  }
  async function data(path: string, options?: Parameters<typeof request>[1]) {
    return z.object({ data: z.unknown() }).parse(await request(path, options)).data;
  }
  return { request, data };
}

export type Kilo2Api = ReturnType<typeof createKilo2Api>;
export const kilo2SessionPath = (id: string) => `/api/session/${encodeURIComponent(id)}`;
