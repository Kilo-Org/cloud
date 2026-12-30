import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('next/image', () => ({
  __esModule: true,
  default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => React.createElement('img', props),
}));

jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) =>
    React.createElement('a', props, children),
}));

import { AnimatedLogo } from './AnimatedLogo';

describe('AnimatedLogo', () => {
  it('does not eagerly preload the hover-only animation video', () => {
    const html = renderToStaticMarkup(<AnimatedLogo />);

    expect(html).toContain('src="/kilo-anim.mp4"');
    expect(html).toContain('poster="/kilo-v1.svg"');
    expect(html).toContain('preload="none"');
    expect(html).not.toContain('preload="auto"');
  });

  it('preserves the video attributes, styling, and fallback image', () => {
    const html = renderToStaticMarkup(<AnimatedLogo />);

    expect(html).toContain('width="48"');
    expect(html).toContain('height="48"');
    expect(html).toContain('muted');
    expect(html).toContain('loop');
    expect(html.toLowerCase()).toContain('playsinline');
    expect(html).toContain('src="/kilo-v1.svg"');
    expect(html).toContain('alt="Kilo Code Logo"');
    expect(html).toContain('href="https://kilo.ai"');
  });
});
