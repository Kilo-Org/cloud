import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

jest.mock('react-markdown', () =>
  process.getBuiltinModule('module').createRequire(__filename)('react-markdown')
);
jest.mock('remark-gfm', () =>
  process.getBuiltinModule('module').createRequire(__filename)('remark-gfm')
);

import { MessageContent } from './MessageContent';

Object.assign(globalThis, { React });

function markdown(content: string, say?: string, isStreaming?: boolean): string {
  return renderToStaticMarkup(React.createElement(MessageContent, { content, say, isStreaming }));
}

describe('MessageContent markdown', () => {
  const variants = [
    ['text', undefined],
    ['completion_result', 'completion_result'],
  ] as const;

  describe.each(variants)('%s messages', (_name, say) => {
    it('renders markdown images as external links instead of auto-loading images', () => {
      const html = markdown(
        '![pixel](https://example.com/pixel.png) ![secure](http://example.com/image.png)',
        say
      );

      expect(html).not.toContain('<img');
      expect(html).toContain(
        '<a href="https://example.com/pixel.png" target="_blank" rel="noopener noreferrer">pixel</a>'
      );
      expect(html).toContain(
        '<a href="http://example.com/image.png" target="_blank" rel="noopener noreferrer">secure</a>'
      );
    });

    it('renders images with unsafe or relative sources as plain labels', () => {
      const html = markdown(
        '![js](javascript:alert(1)) ![data](data:image/png;base64,abc) ![local](/api/track.png) ![proto](//evil.example/pixel.png)',
        say
      );

      expect(html).not.toContain('<img');
      expect(html).not.toContain('<a');
      expect(html).not.toContain('href=');
      expect(html).toContain('js');
      expect(html).toContain('data');
      expect(html).toContain('local');
      expect(html).toContain('proto');
    });

    it('labels empty-alt images and keeps linked images inside a single anchor', () => {
      const bare = markdown('![](https://example.com/pixel.png)', say);
      expect(bare).toContain(
        '<a href="https://example.com/pixel.png" target="_blank" rel="noopener noreferrer">Image</a>'
      );

      const linked = markdown(
        '[![badge](https://example.com/badge.png)](https://example.com)',
        say
      );
      expect(linked).not.toContain('<img');
      expect(linked.match(/<a\b/g)).toHaveLength(1);
      expect(linked).toContain(
        '<a href="https://example.com" target="_blank" rel="noopener noreferrer">badge</a>'
      );
    });

    it('renders http and https links as anchors and rejects unsafe or relative targets', () => {
      const html = markdown(
        [
          '[http](http://example.com)',
          '[https](https://example.com/path)',
          '[javascript](javascript:alert(1))',
          '[data](data:text/plain,hello)',
          '[file](file:///etc/passwd)',
          '[mail](mailto:test@example.com)',
          '[vbscript](vbscript:msgbox(1))',
          '[relative](/api/admin)',
          '[protocol-relative](//evil.example)',
        ].join(' '),
        say
      );

      expect(html).toContain(
        '<a href="http://example.com" target="_blank" rel="noopener noreferrer">http</a>'
      );
      expect(html).toContain(
        '<a href="https://example.com/path" target="_blank" rel="noopener noreferrer">https</a>'
      );
      expect(html.match(/<a\b/g)).toHaveLength(2);
      for (const label of [
        'javascript',
        'data',
        'file',
        'mail',
        'vbscript',
        'relative',
        'protocol-relative',
      ]) {
        expect(html).toContain(label);
      }
      for (const blocked of [
        'javascript:',
        'data:',
        'file:',
        'mailto:',
        'vbscript:',
        '/api/admin',
        '//evil.example',
      ]) {
        expect(html).not.toContain(`href="${blocked}`);
      }
    });

    it('escapes raw HTML instead of rendering live elements', () => {
      const html = markdown(
        '<img src="https://example.com/pixel.png"> <script>alert(1)</script>',
        say
      );

      expect(html).not.toContain('<img');
      expect(html).not.toContain('<script');
      expect(html).toContain('&lt;img src=&quot;https://example.com/pixel.png&quot;&gt;');
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    });
  });

  it('preserves streaming fallbacks for empty markdown content', () => {
    expect(markdown('', 'completion_result', true)).toContain('Completing...');
    expect(markdown('', undefined, true)).toContain('Thinking...');
  });
});
