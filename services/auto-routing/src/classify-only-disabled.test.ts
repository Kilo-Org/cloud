import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { MANUAL_LABELING_ENABLED } from './classifier-config';
import { classifyOnlyHandler } from './classify-only';
import type { HonoEnv } from './hono-env';
import type * as ModelClassifierModule from './model-classifier';

const classifyNormalizedInput = vi.hoisted(() => vi.fn());
vi.mock('./model-classifier', async importOriginal => ({
  ...(await importOriginal<typeof ModelClassifierModule>()),
  classifyNormalizedInput,
}));

const payload = {
  input: {
    apiKind: 'chat_completions',
    requestedModel: 'synthetic/manual-model',
    systemPromptPrefix: null,
    userPromptPrefix: 'Synthetic classification test',
    latestUserPromptPrefix: null,
    messageCount: 1,
    hasTools: false,
    stream: false,
    providerHints: { provider: null, providerOptions: null },
  },
  userId: 'synthetic-user',
  sessionId: null,
  machineId: null,
  clientRequestId: null,
  mode: null,
  userAgent: null,
  bodyBytes: 0,
};

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the real manual labeling gate', () => {
  it.each([null, '0', '0.5', '1', 'malformed'])(
    'does no classifier, config, secret, state, analytics or billing I/O with KV rate %s',
    async rate => {
      expect(MANUAL_LABELING_ENABLED).toBe(false);
      const configGet = vi.fn(async () => rate);
      const forbidden = vi.fn(() => {
        throw new Error('Disabled labeling attempted I/O');
      });
      const env = new Proxy({ AUTO_ROUTING_CONFIG: { get: configGet } } as unknown as Env, {
        get(target, key, receiver) {
          if (key === 'AUTO_ROUTING_CONFIG') return Reflect.get(target, key, receiver);
          return forbidden();
        },
      });
      vi.stubGlobal('fetch', forbidden);
      const random = vi.spyOn(Math, 'random').mockReturnValue(0);
      const app = new Hono<HonoEnv>();
      app.post('/classify', classifyOnlyHandler);
      const response = await app.request(
        'https://auto-routing.example.test/classify',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        },
        env
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ sampled: false, classification: null });
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
      expect(configGet).not.toHaveBeenCalled();
      expect(forbidden).not.toHaveBeenCalled();
      expect(random).not.toHaveBeenCalled();
    }
  );
});
