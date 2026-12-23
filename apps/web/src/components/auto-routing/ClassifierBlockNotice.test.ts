import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as NoticeModule from './ClassifierBlockNotice';

const fetchBlock = jest.fn<Promise<unknown>, []>();
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    autoRouting: {
      getClassifierBlock: {
        queryOptions: (input: unknown, options: object) => ({
          ...options,
          queryKey: ['getClassifierBlock', input],
          queryFn: () => fetchBlock(),
        }),
      },
    },
  }),
}));

const requireNext = createRequire(createRequire(__filename).resolve('next/package.json'));
const { parseHTML } = requireNext('linkedom') as {
  parseHTML: (html: string) => { window: typeof globalThis; document: Document };
};
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
const globals = { window, document, React, IS_REACT_ACT_ENVIRONMENT: true };
const previous = new Map<string, PropertyDescriptor | undefined>();
let Notice: typeof NoticeModule;

beforeAll(async () => {
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  Notice = await import('./ClassifierBlockNotice');
});
afterAll(() => {
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

describe('ClassifierBlockAlert', () => {
  it.each([
    [{ reason: 'inference_region' } as const, 'cannot be limited to an inference region'],
    [{ reason: 'openrouter_disabled' } as const, 'needs OpenRouter'],
    [{ reason: 'model_access', model: 'vendor/classifier' } as const, 'vendor/classifier'],
  ])('explains %j', (block, text) => {
    const html = renderToStaticMarkup(createElement(Notice.ClassifierBlockAlert, { block }));
    expect(html).toContain(text);
    expect(html).toContain('use a fallback model');
  });
});

describe('ClassifierBlockNotice', () => {
  it('does not repeat an earlier warning when the check of a later visit fails', async () => {
    const { createRoot } = await import('react-dom/client');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing root container');
    const client = new QueryClient({
      defaultOptions: { queries: { staleTime: 60_000, retry: false } },
    });
    const root = createRoot(container);
    const show = async (visible: boolean) => {
      await act(async () => {
        root.render(
          createElement(
            QueryClientProvider,
            { client },
            visible && createElement(Notice.ClassifierBlockNotice, { organizationId: 'org' })
          )
        );
      });
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 20));
      });
    };
    try {
      fetchBlock.mockResolvedValueOnce({ reason: 'openrouter_disabled' });
      await show(true);
      expect(container.textContent).toContain('needs OpenRouter');

      await show(false);
      fetchBlock.mockRejectedValueOnce(new Error('unavailable'));
      await show(true);
      expect(fetchBlock).toHaveBeenCalledTimes(2);
      expect(container.textContent).toBe('');
    } finally {
      await act(async () => root.unmount());
      client.clear();
    }
  });
});
