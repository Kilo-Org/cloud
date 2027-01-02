import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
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

type LinkedomModule = {
  parseHTML: (html: string) => {
    window: typeof globalThis & { Event: typeof Event };
    document: Document;
  };
};

const globals = globalThis as typeof globalThis & Record<string, unknown>;

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const values = {
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('AnimatedLogo test root missing');
  const createElement = document.createElement.bind(document);
  document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
    const element = createElement(tagName, options);
    if (tagName.toLowerCase() === 'video') {
      Object.defineProperties(element, {
        play: { configurable: true, value: () => Promise.resolve() },
        pause: { configurable: true, value: () => {} },
        currentTime: { configurable: true, writable: true, value: 0 },
      });
    }
    return element;
  }) as typeof document.createElement;
  return {
    window,
    container: container as HTMLElement,
    cleanup: () => {
      for (const name of Object.keys(values)) {
        if (previous.get(name) === undefined) delete globals[name];
        else globals[name] = previous.get(name);
      }
    },
  };
}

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

  it('handles a rejected play promise on hover and still pauses on leave', async () => {
    const dom = installDom();
    const root: Root = createRoot(dom.container);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    try {
      await act(async () => {
        root.render(createElement(AnimatedLogo));
      });

      const link = dom.container.querySelector('a');
      const video = dom.container.querySelector('video');
      if (!link || !video) throw new Error('AnimatedLogo elements missing');

      const play = jest.fn(() => Promise.reject(new Error('play blocked')));
      const pause = jest.fn();
      Object.defineProperty(video, 'play', { configurable: true, value: play });
      Object.defineProperty(video, 'pause', { configurable: true, value: pause });
      Object.defineProperty(video, 'currentTime', {
        configurable: true,
        writable: true,
        value: 0,
      });

      process.on('unhandledRejection', onUnhandled);
      await act(async () => {
        link.dispatchEvent(new dom.window.Event('mouseover', { bubbles: true }));
      });
      await new Promise(resolve => setImmediate(resolve));
      await new Promise(resolve => setImmediate(resolve));

      expect(play).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);

      await act(async () => {
        link.dispatchEvent(new dom.window.Event('mouseout', { bubbles: true }));
      });
      expect(pause).toHaveBeenCalledTimes(1);
      expect(video.currentTime).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });
});
