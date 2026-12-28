import { vi } from 'vitest';

// Workers-only module. The Durable Object classes mark their retry-safe methods
// from a static block; workerd applies the mark, Node has no such module, and
// the marks are exercised only by the Workers runtime tests
// (vitest.workers.config.ts), which load the genuine module.
vi.mock('cloudflare:durable-objects', () => ({ retryable: () => undefined }));

class NodeWebSocketRequestResponsePair {
  constructor(
    readonly request: string,
    readonly response: string
  ) {}
}

(globalThis as { WebSocketRequestResponsePair?: unknown }).WebSocketRequestResponsePair =
  NodeWebSocketRequestResponsePair;
