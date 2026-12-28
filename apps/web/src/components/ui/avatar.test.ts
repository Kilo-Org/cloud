import { describe, expect, it } from '@jest/globals';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { Avatar, AvatarFallback, AvatarImage } from './avatar';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

describe('AvatarFallback', () => {
  it('frames fallback initials on raised card surfaces', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        Avatar,
        null,
        React.createElement(AvatarImage, { src: 'https://example.com/avatar.png', alt: 'User' }),
        React.createElement(AvatarFallback, null, 'U')
      )
    );

    const fallback = html.match(/<span[^>]*>U<\/span>/)?.[0];
    expect(fallback).toContain('bg-surface-overlay');
    expect(fallback).toContain('border-border');
    expect(fallback).toMatch(/(?:^|\s)border(?=\s|")/);
    expect(fallback).toContain('text-foreground');
    expect(fallback).toContain('rounded-full');
    expect(fallback).toContain('font-medium');
  });

  it('keeps the framing when a caller passes a size class', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        Avatar,
        null,
        React.createElement(AvatarFallback, { className: 'text-xs' }, 'U')
      )
    );

    const fallback = html.match(/<span[^>]*>U<\/span>/)?.[0];
    expect(fallback).toContain('bg-surface-overlay');
    expect(fallback).toContain('border-border');
    expect(fallback).toContain('text-foreground');
    expect(fallback).toContain('text-xs');
  });
});
