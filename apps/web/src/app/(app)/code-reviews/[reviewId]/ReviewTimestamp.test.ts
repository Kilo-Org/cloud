import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from '@jest/globals';
import { ReviewTimestamp } from './ReviewTimestamp';

describe('ReviewTimestamp', () => {
  it('renders nothing during SSR so timezone-dependent dates cannot mismatch hydration', () => {
    const html = renderToStaticMarkup(
      React.createElement(ReviewTimestamp, { value: '2026-01-02T03:04:05.000Z' })
    );

    expect(html).toBe('');
  });
});
