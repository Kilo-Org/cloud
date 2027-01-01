import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

jest.mock('@/components/ui/label', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  const Label = (props: { htmlFor?: string; children?: React.ReactNode }) =>
    mockReact.createElement('label', { htmlFor: props.htmlFor }, props.children);
  return { Label };
});

jest.mock('@/components/ui/button', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  const Button = (props: { id?: string; role?: string; children?: React.ReactNode }) =>
    mockReact.createElement('button', { id: props.id, role: props.role }, props.children);
  return { Button };
});

jest.mock('@/components/ui/popover', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  return {
    Popover: ({ children }: { children?: React.ReactNode }) =>
      mockReact.createElement('div', null, children),
    PopoverTrigger: ({ children }: { children?: React.ReactNode }) => children ?? null,
    PopoverContent: ({ children }: { children?: React.ReactNode }) =>
      mockReact.createElement('div', null, children),
  };
});

jest.mock('@/components/ui/command', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  const Box = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  return {
    Command: Box,
    CommandEmpty: Box,
    CommandGroup: Box,
    CommandInput: () => mockReact.createElement('input'),
    CommandItem: ({ children }: { children?: React.ReactNode }) =>
      mockReact.createElement('div', null, children),
    CommandList: Box,
  };
});

jest.mock('lucide-react', () => {
  const mockReact = jest.requireActual<typeof React>('react');
  const Icon = () => mockReact.createElement('span', { 'aria-hidden': true });
  return { ChevronsUpDown: Icon, Check: Icon };
});

import { TimezoneSelector } from './TimezoneSelector';

describe('TimezoneSelector accessibility', () => {
  it('associates the Timezone label with the combobox button', () => {
    const html = renderToStaticMarkup(
      React.createElement(TimezoneSelector, { value: 'UTC', onValueChange: () => {} })
    );
    const labelMatch = html.match(/<label[^>]*for="([^"]+)"[^>]*>Timezone<\/label>/);
    expect(labelMatch?.[1]).toBeTruthy();
    const id = labelMatch?.[1];
    const buttonMatch = html.match(/<button[^>]*>/);
    expect(buttonMatch?.[0]).toContain(`id="${id}"`);
    expect(buttonMatch?.[0]).toContain('role="combobox"');
  });
});
