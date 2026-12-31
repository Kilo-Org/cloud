import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TimezoneSelector } from './TimezoneSelector';

jest.mock('@/components/ui/label', () => ({
  Label: (props: React.LabelHTMLAttributes<HTMLLabelElement>) => {
    const mockReact = jest.requireActual('react') as typeof React;
    return mockReact.createElement('label', props, props.children);
  },
}));
jest.mock('@/components/ui/button', () => ({
  Button: (props: React.ButtonHTMLAttributes<HTMLButtonElement>) => {
    const mockReact = jest.requireActual('react') as typeof React;
    return mockReact.createElement('button', props, props.children);
  },
}));
jest.mock('@/components/ui/popover', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const Container = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  return {
    Popover: Container,
    PopoverTrigger: ({ children }: { children?: React.ReactNode }) => children,
    PopoverContent: Container,
  };
});
jest.mock('@/components/ui/command', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const Container = ({ children }: { children?: React.ReactNode }) =>
    mockReact.createElement('div', null, children);
  return {
    Command: Container,
    CommandInput: () => mockReact.createElement('input'),
    CommandList: Container,
    CommandEmpty: Container,
    CommandGroup: Container,
    CommandItem: Container,
  };
});
jest.mock('lucide-react', () => {
  const mockReact = jest.requireActual('react') as typeof React;
  const Icon = () => mockReact.createElement('span');
  return { Check: Icon, ChevronsUpDown: Icon };
});

function renderSelectors() {
  return renderToStaticMarkup(
    React.createElement(
      'div',
      null,
      React.createElement(TimezoneSelector, { value: 'UTC', onValueChange: () => {} }),
      React.createElement(TimezoneSelector, { value: 'UTC', onValueChange: () => {} })
    )
  );
}

describe('TimezoneSelector', () => {
  test('associates each Timezone label with its combobox trigger using unique ids', () => {
    const html = renderSelectors();
    const labelForIds = Array.from(
      html.matchAll(/<label[^>]*\bfor="([^"]+)"[^>]*>Timezone<\/label>/g)
    ).map(match => match[1]);
    const comboboxIds = Array.from(html.matchAll(/<button[^>]*\brole="combobox"[^>]*>/g)).map(
      match => match[0].match(/\bid="([^"]+)"/)?.[1]
    );

    expect(labelForIds).toHaveLength(2);
    expect(labelForIds.every(Boolean)).toBe(true);
    expect(new Set(labelForIds).size).toBe(2);
    expect(comboboxIds).toEqual(labelForIds);
  });
});
