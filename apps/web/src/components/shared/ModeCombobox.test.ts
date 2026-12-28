import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BUILTIN_AGENT_MODES } from '@kilocode/app-shared/agent-profile';
import { ModeCombobox, NEXT_MODE_OPTIONS } from './ModeCombobox';

const previousReact = Reflect.get(globalThis, 'React');
beforeAll(() => Object.assign(globalThis, { React }));
afterAll(() => {
  if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
  else Object.assign(globalThis, { React: previousReact });
});

describe('NEXT_MODE_OPTIONS', () => {
  it('derives rows from the canonical built-in modes in order', () => {
    expect(NEXT_MODE_OPTIONS.map(option => option.value)).toEqual([...BUILTIN_AGENT_MODES]);
    expect(NEXT_MODE_OPTIONS.map(option => option.label)).toEqual([
      'Code',
      'Plan',
      'Debug',
      'Orchestrator',
      'Ask',
    ]);
    expect(NEXT_MODE_OPTIONS.find(option => option.value === 'orchestrator')?.deprecated).toBe(
      true
    );
  });
});

describe('ModeCombobox selected label', () => {
  it.each(['compact', 'full'] as const)(
    'shows an unlisted current mode in the %s picker',
    variant => {
      const html = renderToStaticMarkup(
        createElement(ModeCombobox, {
          value: 'subagent-only',
          options: NEXT_MODE_OPTIONS,
          onValueChange: () => {},
          variant,
        })
      );

      expect(html).toContain('subagent-only');
      expect(html).not.toContain('Select mode');
    }
  );

  it.each([undefined, ''])('shows the placeholder for an empty mode: %p', value => {
    const html = renderToStaticMarkup(
      createElement(ModeCombobox, { value, onValueChange: () => {} })
    );

    expect(html).toContain('Select mode');
  });
});
