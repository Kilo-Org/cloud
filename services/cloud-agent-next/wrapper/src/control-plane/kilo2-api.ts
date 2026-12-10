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

/**
 * The runtime's own refusal for an agent id it does not register. The message is
 * built from the slug alone, so the retained sentence stays bounded and holds no
 * server text beyond the caller's own selection.
 */
const NATIVE_AGENT_NOT_FOUND = /^Agent not found: "([a-z][a-z0-9-]{0,49})"\.?$/;

function nativeAgentNotFoundMessage(body: unknown): string | undefined {
  const parsed = z.object({ message: z.string().max(200) }).safeParse(body);
  if (!parsed.success) return undefined;
  const match = NATIVE_AGENT_NOT_FOUND.exec(parsed.data.message);
  return match ? `Agent not found: "${match[1]}".` : undefined;
}

export class Kilo2HttpError extends Error {
  static get ['name']() {
    return 'Kilo2HttpError';
  }

  constructor(
    readonly status: number,
    operation: string,
    readonly type?: 'rpc.unavailable',
    /**
     * A recognized native refusal, kept as the message so the shared failure
     * classifier attributes it to the caller's configuration instead of an
     * opaque HTTP failure.
     */
    nativeMessage?: string
  ) {
    super(nativeMessage ?? `Kilo v2 ${operation} failed: HTTP ${status}`);
  }
}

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
    const signal = options.signal ?? AbortSignal.timeout(20_000);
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
      let nativeMessage: string | undefined;
      if (response.status === 400 || response.status === 404) {
        const body: unknown = await response.json().catch(() => undefined);
        if (options.readRpcUnavailable && response.status === 400) {
          if (signal.aborted) {
            try {
              options.readRpcUnavailable.onAbort?.();
            } finally {
              signal.throwIfAborted();
            }
          }
          const parsed = z.object({ type: z.literal('rpc.unavailable') }).safeParse(body);
          if (parsed.success) type = parsed.data.type;
        }
        nativeMessage = nativeAgentNotFoundMessage(body);
      }
      throw new Kilo2HttpError(response.status, path.split('?')[0], type, nativeMessage);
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
