import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { installLinkedom } from '@/tests/setup/installLinkedom';
import type * as SliderModule from './slider';

let Slider: typeof SliderModule.Slider;

beforeAll(async () => {
  const dom = installLinkedom({ globals: { React } });
  try {
    ({ Slider } = await import('./slider'));
  } finally {
    dom.cleanup();
  }
});

describe('Slider', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let container: HTMLElement;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  it('forwards accessible labeling props to the range input', async () => {
    const dom = installLinkedom({ globals: { React } });
    container = dom.container;
    cleanup = dom.cleanup;
    root = createRoot(container);
    await act(async () => {
      root?.render(
        createElement(Slider, {
          min: 0,
          max: 100,
          value: [50],
          onValueChange: jest.fn(),
          id: 'volume-slider',
          'aria-label': 'Volume',
          'aria-labelledby': 'volume-label',
          'aria-describedby': 'volume-help',
        })
      );
    });

    const input = container.querySelector<HTMLInputElement>('input[type="range"]');
    expect(input).not.toBeNull();
    expect(input?.getAttribute('id')).toBe('volume-slider');
    expect(input?.getAttribute('aria-label')).toBe('Volume');
    expect(input?.getAttribute('aria-labelledby')).toBe('volume-label');
    expect(input?.getAttribute('aria-describedby')).toBe('volume-help');
  });
});
