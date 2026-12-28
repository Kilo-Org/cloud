import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

jest.mock('react-countup', () => ({
  __esModule: true,
  default: ({ className }: { className?: string }) =>
    React.createElement('span', { className }, 'amount'),
}));

import { AnimatedDollars } from './AnimatedDollars';

describe('AnimatedDollars', () => {
  it('renders with tabular numbers while preserving caller classes', () => {
    const markup = renderToStaticMarkup(
      React.createElement(AnimatedDollars, { dollars: 12, className: 'text-3xl font-bold' })
    );
    expect(markup).toContain('tabular-nums');
    expect(markup).toContain('text-3xl');
    expect(markup).toContain('font-bold');
  });
});
