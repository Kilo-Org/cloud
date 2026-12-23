import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type * as NoticeModule from './ClassifierBlockNotice';

jest.mock('@/lib/trpc/utils', () => ({ useTRPC: jest.fn() }));

const previousReact = Reflect.get(globalThis, 'React');
let ClassifierBlockAlert: typeof NoticeModule.ClassifierBlockAlert;

beforeAll(async () => {
  Object.assign(globalThis, { React });
  ({ ClassifierBlockAlert } = await import('./ClassifierBlockNotice'));
});
afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Reflect.set(globalThis, 'React', previousReact);
});

describe('ClassifierBlockAlert', () => {
  it.each([
    [{ reason: 'inference_region' } as const, 'cannot be limited to an inference region'],
    [{ reason: 'openrouter_disabled' } as const, 'needs OpenRouter'],
    [{ reason: 'model_access', model: 'vendor/classifier' } as const, 'vendor/classifier'],
  ])('explains %j', (block, text) => {
    const html = renderToStaticMarkup(createElement(ClassifierBlockAlert, { block }));
    expect(html).toContain(text);
    expect(html).toContain('use a fallback model');
  });
});
