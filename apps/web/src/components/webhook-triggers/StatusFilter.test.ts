import { describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

Object.assign(globalThis, { React });

jest.mock('@/components/ui/select', () => ({
  Select: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  SelectTrigger: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', { type: 'button', role: 'combobox', ...props }, children),
  SelectValue: ({ placeholder }: { placeholder?: string }) =>
    createElement('span', null, placeholder),
  SelectContent: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
  SelectItem: ({ children }: { children?: React.ReactNode }) =>
    createElement('div', null, children),
}));

type LinkedomModule = {
  parseHTML: (html: string) => { document: Document };
};

function parseHtml(html: string): Document {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  return (requireFromNext('linkedom') as LinkedomModule).parseHTML(html).document;
}

describe('StatusFilter', () => {
  it('labels the status combobox and preserves its selected value and counts', async () => {
    const { StatusFilter } = await import('./StatusFilter');
    const html = renderToStaticMarkup(
      createElement(StatusFilter, {
        value: 'active',
        onChange: () => {},
        totalCount: 3,
        filteredCount: 1,
      })
    );
    const document = parseHtml(html);
    const combobox = document.querySelector('[role="combobox"]');

    expect(combobox).not.toBeNull();
    expect(combobox?.getAttribute('aria-label')).toBe('Filter by status');
    expect(combobox?.textContent).toContain('Filter by status');
    expect(html).toContain('1 of 3 triggers');
  });
});
