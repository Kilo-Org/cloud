import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TimezoneSelector } from './TimezoneSelector';

jest.mock('@/lib/utils', () => ({
  cn: (...values: Array<string | false | undefined>) => values.filter(Boolean).join(' '),
}));
jest.mock('lucide-react', () => ({ Check: () => null, ChevronsUpDown: () => null }));
jest.mock('@/components/ui/label', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  return {
    Label: (props: { htmlFor?: string; children?: React.ReactNode }) =>
      mockReact.createElement('label', { htmlFor: props.htmlFor }, props.children),
  };
});
jest.mock('@/components/ui/button', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  return {
    Button: (props: {
      id?: string;
      role?: string;
      'aria-expanded'?: boolean;
      disabled?: boolean;
      children?: React.ReactNode;
    }) =>
      mockReact.createElement(
        'button',
        {
          type: 'button',
          id: props.id,
          role: props.role,
          'aria-expanded': props['aria-expanded'],
          disabled: props.disabled,
        },
        props.children
      ),
  };
});
jest.mock('@/components/ui/popover', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const Box = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  return { Popover: Box, PopoverTrigger: Box, PopoverContent: Box };
});
jest.mock('@/components/ui/command', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const Box = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  return {
    Command: Box,
    CommandEmpty: Box,
    CommandGroup: Box,
    CommandInput: () => null,
    CommandItem: Box,
    CommandList: Box,
  };
});

describe('TimezoneSelector accessibility', () => {
  it('associates the Timezone label with the combobox button', () => {
    const html = renderToStaticMarkup(
      React.createElement(TimezoneSelector, { value: 'UTC', onValueChange: () => {} })
    );
    const label = html.match(/<label[^>]*for="([^"]+)"[^>]*>Timezone<\/label>/);
    expect(label).not.toBeNull();
    const id = label?.[1] ?? '';
    expect(id.length).toBeGreaterThan(0);

    const buttonTag = html.match(/<button[^>]*>/)?.[0] ?? '';
    expect(buttonTag).toContain(`id="${id}"`);
    expect(buttonTag).toContain('role="combobox"');
  });
});
