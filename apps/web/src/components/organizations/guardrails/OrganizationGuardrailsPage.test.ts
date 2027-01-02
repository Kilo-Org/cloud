/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked module is required after the mock registers. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { QueryClient, QueryClientProvider, type UseMutationOptions } from '@tanstack/react-query';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import {
  createEmptyEnkryptOutputDetectors,
  createDefaultEnkryptInputDetectors,
} from '@kilocode/web-shared/lib/ai-gateway/enkrypt-guardrail/detectors';
import type * as EnkryptGuardrailsDraftModule from './enkrypt-guardrails-draft';
import type { OrganizationGuardrailsPage as PageComponent } from './OrganizationGuardrailsPage';

type EnkryptGuardrailsConfig = EnkryptGuardrailsDraftModule.EnkryptGuardrailsConfig;
type GuardrailGroup = EnkryptGuardrailsDraftModule.GuardrailGroup;
type GuardrailsResponse = EnkryptGuardrailsConfig & {
  groups: GuardrailGroup[];
  output: { enabled: false; detectors: ReturnType<typeof createEmptyEnkryptOutputDetectors> };
  output_available: false;
  invalid_saved_detectors: boolean;
  invalid_saved_output_detectors: false;
  version: string;
};
type GuardrailsUpdate = EnkryptGuardrailsConfig & {
  organizationId: string;
  expected_version?: string;
};

const BLOCKING_DELAY_NOTICE =
  'Enkrypt has speed and capacity limits, so blocking scans can delay requests that are large or sent during busy periods.';
const organizationId = 'aaaaaaaa-1111-4111-8111-111111111111';
const engineering = { id: 'bbbbbbbb-2222-4222-8222-222222222222', name: 'Engineering' };
const support = { id: 'cccccccc-3333-4333-8333-333333333333', name: 'Support' };
const queryKey = ['organization-guardrails', organizationId];
const initialVersion = '1'.repeat(64);
let mockConfig: GuardrailsResponse;
let mockRefetchGate: Promise<void> | null = null;
const mockUpdate = jest.fn<(input: GuardrailsUpdate) => Promise<GuardrailsResponse>>();

jest.mock('./enkrypt-guardrails-draft', () => {
  const actual = jest.requireActual<typeof EnkryptGuardrailsDraftModule>(
    './enkrypt-guardrails-draft'
  );
  return {
    ...actual,
    configKey: jest.fn(actual.configKey),
    fromDraft: jest.fn(actual.fromDraft),
    getEnkryptGuardrailsIssues: jest.fn(actual.getEnkryptGuardrailsIssues),
  };
});
const { configKey, fromDraft, getEnkryptGuardrailsIssues } =
  require('./enkrypt-guardrails-draft') as typeof EnkryptGuardrailsDraftModule;

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    organizations: {
      guardrails: {
        get: {
          queryOptions: () => ({
            queryKey,
            queryFn: async () => {
              if (mockRefetchGate) await mockRefetchGate;
              return mockConfig;
            },
            initialData: mockConfig,
            staleTime: Infinity,
          }),
          queryKey: () => queryKey,
        },
        update: {
          mutationOptions: (
            options: UseMutationOptions<GuardrailsResponse, Error, GuardrailsUpdate>
          ) => ({ ...options, mutationFn: (input: GuardrailsUpdate) => mockUpdate(input) }),
        },
      },
    },
  }),
}));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ isAdmin: false }),
}));
jest.mock('@/contexts/RoleTestingContext', () => ({
  useRoleTesting: () => ({ assumedRole: null }),
  useRoleTestingSafe: () => ({ assumedRole: null }),
}));
type SelectInjectedProps = { onValueChange?: (value: string) => void };

function withSelectProps(children: React.ReactNode, props: SelectInjectedProps): React.ReactNode {
  return React.Children.map(children, child =>
    React.isValidElement<SelectInjectedProps>(child) ? React.cloneElement(child, props) : child
  );
}

jest.mock('@/components/ui/select', () => ({
  Select: ({
    children,
    value,
    onValueChange,
  }: {
    children: React.ReactNode;
    value: string;
    onValueChange: (value: string) => void;
  }) =>
    createElement(
      'div',
      { 'data-select-value': value },
      withSelectProps(children, { onValueChange })
    ),
  SelectTrigger: ({
    children,
    'aria-labelledby': labelledBy,
  }: {
    children: React.ReactNode;
    'aria-labelledby'?: string;
  }) =>
    createElement(
      'button',
      { type: 'button', role: 'combobox', 'aria-labelledby': labelledBy },
      children
    ),
  SelectValue: ({ children }: { children: React.ReactNode }) =>
    createElement('span', null, children),
  SelectContent: ({
    children,
    onValueChange,
  }: { children: React.ReactNode } & SelectInjectedProps) =>
    createElement('div', { role: 'listbox' }, withSelectProps(children, { onValueChange })),
  SelectItem: ({
    children,
    value,
    onValueChange,
  }: { children: React.ReactNode; value: string } & SelectInjectedProps) =>
    createElement(
      'button',
      { type: 'button', role: 'option', onClick: () => onValueChange?.(value) },
      children
    ),
}));
jest.mock('../OrganizationPageHeader', () => ({ OrganizationPageHeader: () => null }));
jest.mock('./mcp-and-skills/McpSkillGuardrailsSection', () => ({
  McpSkillGuardrailsSection: () => createElement('div', null, 'MCP and skill guardrails'),
}));

describe('OrganizationGuardrailsPage', () => {
  let container: HTMLElement;
  let root: Root;
  let cleanup: () => void;
  let queryClient: QueryClient;
  let Page: typeof PageComponent;

  beforeEach(async () => {
    jest.useFakeTimers();
    mockConfig = {
      enabled: true,
      group_id: null,
      detectors: createDefaultEnkryptInputDetectors(),
      output: { enabled: false, detectors: createEmptyEnkryptOutputDetectors() },
      groups: [],
      output_available: false,
      invalid_saved_detectors: false,
      invalid_saved_output_detectors: false,
      version: initialVersion,
    };
    jest.mocked(configKey).mockClear();
    jest.mocked(fromDraft).mockClear();
    jest.mocked(getEnkryptGuardrailsIssues).mockClear();
    mockRefetchGate = null;
    mockUpdate.mockReset().mockImplementation(async input => {
      mockConfig = {
        ...mockConfig,
        enabled: input.enabled,
        group_id: input.group_id,
        detectors: input.detectors,
        invalid_saved_detectors: false,
      };
      return mockConfig;
    });
    const { parseHTML } = createRequire(__filename)('linkedom') as {
      parseHTML: (html: string) => { window: typeof globalThis; document: Document };
    };
    const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
    document.oninput = null;
    const checkedDescriptor = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'checked'
    );
    Object.defineProperty(window.HTMLInputElement.prototype, 'checked', {
      configurable: true,
      get(this: HTMLInputElement) {
        return this.hasAttribute('checked');
      },
      set(this: HTMLInputElement, checked: boolean) {
        this.toggleAttribute('checked', checked);
      },
    });
    const globals = {
      React,
      window,
      document,
      HTMLElement: window.HTMLElement,
      HTMLInputElement: window.HTMLInputElement,
      HTMLTextAreaElement: window.HTMLTextAreaElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    };
    const previous = new Map(
      Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
    );
    Object.assign(globalThis, globals);
    cleanup = () => {
      if (checkedDescriptor) {
        Object.defineProperty(window.HTMLInputElement.prototype, 'checked', checkedDescriptor);
      } else {
        Reflect.deleteProperty(window.HTMLInputElement.prototype, 'checked');
      }
      for (const [key, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    };
    const element = document.getElementById('root');
    if (!element) throw new Error('Test root missing');
    container = element;
    const { createRoot } = await import('react-dom/client');
    ({ OrganizationGuardrailsPage: Page } = await import('./OrganizationGuardrailsPage'));
    queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root?.unmount());
    queryClient?.clear();
    cleanup?.();
    jest.useRealTimers();
  });

  function render() {
    act(() =>
      root.render(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(Page, { organizationId, role: 'owner' })
        )
      )
    );
  }

  function switchControl(label: string) {
    const found = labelledBy<HTMLButtonElement>('[role="switch"]', label);
    if (!found) throw new Error(`Switch missing: ${label}`);
    return found;
  }

  function labelledBy<T extends Element>(selector: string, label: string) {
    return Array.from(container.querySelectorAll<T>(selector)).find(candidate => {
      const labelId = candidate.getAttribute('aria-labelledby');
      return labelId && document.getElementById(labelId)?.textContent === label;
    });
  }

  function choiceGroup(label: string) {
    const found = labelledBy('[role="radiogroup"]', label);
    if (!found) throw new Error(`Choice missing: ${label}`);
    return found;
  }

  function choiceInputs(label: string) {
    return Array.from(choiceGroup(label).querySelectorAll<HTMLInputElement>('input[type="radio"]'));
  }

  function checkedChoice(label: string) {
    return choiceInputs(label).find(input => input.checked)?.parentElement?.textContent;
  }

  function choose(label: string, choice: 'Off' | 'Log only' | 'Block') {
    const input = choiceInputs(label).find(
      candidate => candidate.parentElement?.textContent === choice
    );
    if (!input) throw new Error(`Choice missing: ${label} ${choice}`);
    act(() => {
      input.setAttribute('checked', '');
      input.dispatchEvent(new Event('click', { bubbles: true }));
    });
  }

  function textElement(text: string) {
    const found = Array.from(container.querySelectorAll('*')).find(
      candidate => candidate.children.length === 0 && candidate.textContent === text
    );
    if (!found) throw new Error(`Text missing: ${text}`);
    return found;
  }

  function button(label: string) {
    const found = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent === label
    );
    if (!found) throw new Error(`Button missing: ${label}`);
    return found;
  }

  async function advance(ms = 800) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
  }

  it('shows input guardrails with the configurable detectors and no output guardrails', () => {
    mockConfig.invalid_saved_output_detectors = false;
    render();

    expect(container.textContent).toContain('Input guardrails');
    expect(container.textContent).not.toContain('Output guardrails');
    expect(container.textContent).not.toContain('output detector');
    expect(container.textContent).not.toContain('Policy violation');
    expect(switchControl('Input guardrails').getAttribute('aria-checked')).toBe('true');
    expect(checkedChoice('Prompt injection')).toBe('Log only');
    expect(checkedChoice('Personal data and credentials')).toBe('Off');
    expect(
      Array.from(container.querySelectorAll('[role="radiogroup"]')).map(group => {
        const id = group.getAttribute('aria-labelledby');
        return id ? document.getElementById(id)?.textContent : null;
      })
    ).toEqual(['Prompt injection', 'Personal data and credentials']);
    expect(container.textContent).toContain(
      'If Enkrypt is unavailable, requests are sent unscanned rather than rejected.'
    );
    expect(container.textContent).toContain('MCP and skill guardrails');
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('shows the input guardrail as the only section of the Enkrypt AI guardrails card', () => {
    render();

    const card = textElement('Enkrypt AI guardrails').closest('.bg-card');
    const sections = Array.from(card?.querySelectorAll('section > div > div > h3') ?? []);
    expect(sections.map(heading => heading.textContent)).toEqual(['Input guardrails']);
    expect(container.querySelectorAll('.bg-card')).toHaveLength(1);
  });

  it('saves Block, Off, and Log only choices for input detectors', async () => {
    render();

    choose('Prompt injection', 'Block');
    expect(checkedChoice('Prompt injection')).toBe('Block');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].detectors.injection_attack).toEqual({
      enabled: true,
      action: 'block',
    });
    expect(container.textContent).toContain('All changes saved.');

    choose('Prompt injection', 'Off');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Not saved yet. Turn on at least one input detector.');

    choose('Prompt injection', 'Log only');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate.mock.calls[1][0].detectors.injection_attack).toEqual({
      enabled: true,
      action: 'log',
    });
  });

  function groupSelect() {
    return labelledBy<HTMLButtonElement>('[role="combobox"]', 'Apply to');
  }

  function chooseGroup(name: string) {
    const option = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]')
    ).find(candidate => candidate.textContent === name);
    if (!option) throw new Error(`Group option missing: ${name}`);
    act(() => option.click());
  }

  it('hides the group choice while the organization has no groups', () => {
    render();

    expect(groupSelect()).toBeUndefined();
    expect(container.textContent).not.toContain('Apply to');
  });

  it('applies input guardrails to all members or one group and saves the choice', async () => {
    mockConfig.groups = [engineering, support];
    render();

    expect(groupSelect()?.textContent).toBe('All members');
    expect(
      Array.from(container.querySelectorAll('[role="option"]')).map(option => option.textContent)
    ).toEqual(['All members', 'Engineering', 'Support']);

    chooseGroup('Support');
    expect(groupSelect()?.textContent).toBe('Support');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenLastCalledWith({
      organizationId,
      enabled: true,
      group_id: support.id,
      detectors: mockConfig.detectors,
      expected_version: initialVersion,
    });
    expect(container.textContent).toContain('All changes saved.');

    chooseGroup('All members');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate.mock.calls[1][0].group_id).toBeNull();
    expect(groupSelect()?.textContent).toBe('All members');
  });

  it('keeps showing a saved group that is no longer listed so it can be cleared', async () => {
    mockConfig.group_id = engineering.id;
    render();

    expect(groupSelect()?.textContent).toBe('Unknown group');
    chooseGroup('All members');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].group_id).toBeNull();
    expect(groupSelect()).toBeUndefined();
  });

  function piiGroupCheckbox(label: string) {
    const labelElement = Array.from(container.querySelectorAll('label')).find(
      candidate => candidate.textContent === label
    );
    const input = document.getElementById(labelElement?.getAttribute('for') ?? '');
    if (!input) throw new Error(`Checkbox missing: ${label}`);
    return input as HTMLInputElement;
  }

  function togglePiiGroup(label: string) {
    const input = piiGroupCheckbox(label);
    act(() => {
      if (input.checked) input.removeAttribute('checked');
      else input.setAttribute('checked', '');
      input.dispatchEvent(new Event('click', { bubbles: true }));
    });
  }

  it('shows the four PII groups and saves Block with the defaults', async () => {
    render();

    expect(container.textContent).not.toContain('Data to detect');
    choose('Personal data and credentials', 'Block');
    expect(checkedChoice('Personal data and credentials')).toBe('Block');
    expect(container.textContent).toContain('Data to detect');
    expect(piiGroupCheckbox('API keys').checked).toBe(true);
    expect(piiGroupCheckbox('Credentials').checked).toBe(true);
    expect(piiGroupCheckbox('Personal information').checked).toBe(false);
    expect(piiGroupCheckbox('Contact information').checked).toBe(false);
    expect(container.textContent).toContain('Standalone passwords are excluded.');
    expect(container.textContent).toContain(
      'Detection is best effort: Enkrypt misses some personal data and credentials, and can flag identifiers in source code, so Block may reject ordinary coding requests. Try Log only first.'
    );
    expect(container.textContent).toContain(
      'Once Enkrypt detects an API key or credential, for example in a tool result that read a .env file, Block stops every request that still carries it until that message is reverted.'
    );
    await advance();

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0]).not.toHaveProperty('output');
    expect(mockUpdate.mock.calls[0][0].detectors.pii).toEqual({
      enabled: true,
      action: 'block',
      groups: ['api_key', 'credentials'],
    });
    expect(container.textContent).toContain('All changes saved.');
  });

  it('saves PII detection as Log only with independently selected groups', async () => {
    render();

    choose('Personal data and credentials', 'Log only');
    togglePiiGroup('API keys');
    togglePiiGroup('Contact information');
    expect(piiGroupCheckbox('API keys').checked).toBe(false);
    expect(piiGroupCheckbox('Credentials').checked).toBe(true);
    expect(piiGroupCheckbox('Personal information').checked).toBe(false);
    expect(piiGroupCheckbox('Contact information').checked).toBe(true);
    expect(container.textContent).not.toContain('until that message is reverted');
    await advance();

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].detectors.pii).toEqual({
      enabled: true,
      action: 'log',
      groups: ['credentials', 'contact_info'],
    });
  });

  it('keeps PII detection unsaved with an error on its groups until one is selected', async () => {
    render();

    choose('Personal data and credentials', 'Block');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    togglePiiGroup('API keys');
    togglePiiGroup('Credentials');
    await advance();

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const fieldset = piiGroupCheckbox('API keys').closest('fieldset');
    expect(fieldset?.textContent).toContain('Select at least one type of data to detect.');
    expect(container.textContent).toContain(
      'Not saved yet. Select at least one type of data to detect.'
    );

    togglePiiGroup('Personal information');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate.mock.calls[1][0].detectors.pii.groups).toEqual(['personal_info']);
  });

  it('saves PII turned off with Log as its resume action and keeps its groups', async () => {
    render();

    choose('Personal data and credentials', 'Block');
    await advance();
    expect(mockUpdate.mock.calls[0][0].detectors.pii).toEqual({
      enabled: true,
      action: 'block',
      groups: ['api_key', 'credentials'],
    });

    choose('Personal data and credentials', 'Off');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate.mock.calls[1][0].detectors.pii).toEqual({
      enabled: false,
      action: 'log',
      groups: ['api_key', 'credentials'],
    });
  });

  it('counts PII detection as a turned-on detector', async () => {
    render();

    choose('Personal data and credentials', 'Block');
    choose('Prompt injection', 'Off');
    await advance();

    expect(container.textContent).not.toContain('Turn on at least one input detector.');
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].detectors.injection_attack.enabled).toBe(false);
    expect(mockUpdate.mock.calls[0][0].detectors.pii.enabled).toBe(true);
  });

  it('has no preset action for the detectors', () => {
    render();

    expect(container.textContent).not.toContain('Kilo Default');
    expect(Array.from(container.querySelectorAll('button')).map(b => b.textContent)).not.toContain(
      'Apply Kilo Default'
    );
  });

  it('warns that blocking scans can delay requests only while a detector is set to Block', () => {
    render();
    expect(container.textContent).not.toContain(BLOCKING_DELAY_NOTICE);

    choose('Prompt injection', 'Block');
    expect(textElement(BLOCKING_DELAY_NOTICE).tagName).toBe('P');

    choose('Prompt injection', 'Log only');
    expect(container.textContent).not.toContain(BLOCKING_DELAY_NOTICE);

    choose('Personal data and credentials', 'Block');
    expect(container.textContent).toContain(BLOCKING_DELAY_NOTICE);

    choose('Personal data and credentials', 'Log only');
    expect(container.textContent).not.toContain(BLOCKING_DELAY_NOTICE);
  });

  it('places the blocking delay notice after the PII note, below the detector list', () => {
    render();
    choose('Personal data and credentials', 'Block');

    const notice = textElement(BLOCKING_DELAY_NOTICE);
    const list = notice.previousElementSibling;
    expect(list?.tagName).toBe('UL');
    expect(list?.textContent).toContain('Try Log only first.');
  });

  it('hides the blocking delay notice while input guardrails are off', () => {
    mockConfig.enabled = false;
    mockConfig.detectors.injection_attack = { enabled: true, action: 'block' };
    render();

    expect(container.textContent).not.toContain(BLOCKING_DELAY_NOTICE);
    act(() => switchControl('Input guardrails').click());
    expect(container.textContent).toContain(BLOCKING_DELAY_NOTICE);
  });

  it('saves input repairs without an output guardrail', async () => {
    mockConfig.invalid_saved_detectors = true;
    render();

    expect(container.textContent).toContain(
      'Review the input detectors below. Your changes save automatically.'
    );
    expect(button('Save detector settings').disabled).toBe(false);
    await act(async () => button('Save detector settings').click());
    await advance(0);

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenLastCalledWith({
      organizationId,
      enabled: true,
      group_id: null,
      detectors: mockConfig.detectors,
      expected_version: initialVersion,
    });
    expect(container.textContent).not.toContain("Saved input detector settings can't be read");
  });

  it('recomputes canonical keys and validation only when a referenced configuration changes', async () => {
    let resolveUpdate: (() => void) | undefined;
    mockUpdate.mockImplementationOnce(
      input =>
        new Promise(resolve => {
          resolveUpdate = () => {
            mockConfig = {
              ...mockConfig,
              enabled: input.enabled,
              group_id: input.group_id,
              detectors: input.detectors,
              invalid_saved_detectors: false,
            };
            resolve(mockConfig);
          };
        })
    );

    render();
    expect(jest.mocked(getEnkryptGuardrailsIssues)).toHaveBeenCalledTimes(1);
    expect(jest.mocked(fromDraft)).toHaveBeenCalledTimes(2);
    expect(jest.mocked(configKey)).toHaveBeenCalledTimes(3);

    jest.mocked(getEnkryptGuardrailsIssues).mockClear();
    jest.mocked(fromDraft).mockClear();
    jest.mocked(configKey).mockClear();

    choose('Prompt injection', 'Block');
    expect(jest.mocked(getEnkryptGuardrailsIssues)).toHaveBeenCalledTimes(2);
    expect(jest.mocked(fromDraft)).toHaveBeenCalledTimes(2);
    expect(jest.mocked(configKey)).toHaveBeenCalledTimes(2);

    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(jest.mocked(getEnkryptGuardrailsIssues)).toHaveBeenCalledTimes(2);
    expect(jest.mocked(fromDraft)).toHaveBeenCalledTimes(2);
    expect(jest.mocked(configKey)).toHaveBeenCalledTimes(2);

    await act(async () => resolveUpdate?.());
  });

  it('keeps failed autosaves paused until a manual retry', async () => {
    mockUpdate.mockRejectedValueOnce(new Error('Save unavailable'));
    render();
    act(() => switchControl('Input guardrails').click());
    await advance();

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Save unavailable');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    await act(async () => button('Try again').click());
    await advance(0);
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate.mock.calls.every(([input]) => !('output' in input))).toBe(true);
    expect(container.textContent).toContain('All changes saved.');
  });

  it('pauses stale saves on conflict and adopts the latest settings only after reloading', async () => {
    const newerVersion = '2'.repeat(64);
    render();
    const conflict = Object.assign(new Error('AI Guardrails changed on the server.'), {
      data: { code: 'CONFLICT' },
    });
    mockUpdate.mockRejectedValueOnce(conflict);
    choose('Prompt injection', 'Block');
    mockConfig = { ...mockConfig, enabled: false, version: newerVersion };
    await advance();

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].expected_version).toBe(initialVersion);
    expect(container.textContent).toContain('AI Guardrails changed on the server.');
    expect(container.textContent).toContain('Reload latest settings');
    expect(container.textContent).not.toContain('Try again');
    expect(switchControl('Input guardrails').getAttribute('aria-checked')).toBe('true');

    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    await act(async () => button('Reload latest settings').click());
    await advance(0);
    expect(switchControl('Input guardrails').getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).not.toContain('Reload latest settings');

    act(() => switchControl('Input guardrails').click());
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate.mock.calls[1][0].expected_version).toBe(newerVersion);
  });

  it('pauses autosave when a refetch brings a newer version while edits are unsaved', async () => {
    const newerVersion = '2'.repeat(64);
    render();
    choose('Prompt injection', 'Block');
    mockConfig = { ...mockConfig, enabled: false, version: newerVersion };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey });
    });
    await advance();

    expect(mockUpdate).not.toHaveBeenCalled();
    expect(container.textContent).toContain('Reload latest settings');
    expect(switchControl('Input guardrails').getAttribute('aria-checked')).toBe('true');

    await act(async () => button('Reload latest settings').click());
    await advance(0);
    expect(switchControl('Input guardrails').getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).not.toContain('Reload latest settings');
  });

  it('adopts newer settings and version when a refetch arrives without unsaved edits', async () => {
    const newerVersion = '2'.repeat(64);
    render();
    mockConfig = { ...mockConfig, enabled: false, version: newerVersion };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey });
    });
    await advance(0);

    expect(switchControl('Input guardrails').getAttribute('aria-checked')).toBe('false');
    expect(container.textContent).not.toContain('Reload latest settings');

    act(() => switchControl('Input guardrails').click());
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].expected_version).toBe(newerVersion);
  });

  it('disables Reload latest settings while a save is in flight', async () => {
    const newerVersion = '2'.repeat(64);
    let resolveSave: (() => void) | undefined;
    mockUpdate.mockImplementationOnce(
      input =>
        new Promise(resolve => {
          resolveSave = () => {
            mockConfig = {
              ...mockConfig,
              enabled: input.enabled,
              group_id: input.group_id,
              detectors: input.detectors,
              version: newerVersion,
            };
            resolve(mockConfig);
          };
        })
    );
    render();
    choose('Prompt injection', 'Block');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);

    mockConfig = { ...mockConfig, enabled: false, version: newerVersion };
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey });
    });
    await advance(0);
    const reload = button('Reload latest settings') as HTMLButtonElement;
    expect(reload.disabled).toBe(true);

    await act(async () => {
      reload.click();
      resolveSave?.();
    });
    await advance(0);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
  });

  it('keys the saved response by its configuration without the response version', async () => {
    render();
    choose('Prompt injection', 'Block');
    await advance();

    const keyed = jest.mocked(configKey).mock.calls.map(([config]) => config);
    expect(keyed.some(config => 'version' in config)).toBe(false);
  });

  it('reloads using the snapshot configuration without the response version', async () => {
    const newerVersion = '2'.repeat(64);
    render();
    choose('Prompt injection', 'Block');
    mockUpdate.mockRejectedValueOnce(
      Object.assign(new Error('AI Guardrails changed on the server.'), {
        data: { code: 'CONFLICT' },
      })
    );
    mockConfig = { ...mockConfig, enabled: false, version: newerVersion };
    await advance();
    jest.mocked(configKey).mockClear();

    await act(async () => button('Reload latest settings').click());
    await advance(0);

    const keyed = jest.mocked(configKey).mock.calls.map(([config]) => config);
    expect(keyed.length).toBeGreaterThan(0);
    expect(keyed.some(config => 'version' in config)).toBe(false);
    expect(container.textContent).not.toContain('Reload latest settings');
  });

  it('keeps edits made while a reload is in flight', async () => {
    const newerVersion = '2'.repeat(64);
    render();
    choose('Prompt injection', 'Block');
    mockUpdate.mockRejectedValueOnce(
      Object.assign(new Error('AI Guardrails changed on the server.'), {
        data: { code: 'CONFLICT' },
      })
    );
    mockConfig = { ...mockConfig, enabled: false, version: newerVersion };
    await advance();
    expect(container.textContent).toContain('Reload latest settings');

    let releaseRefetch: (() => void) | undefined;
    mockRefetchGate = new Promise(resolve => {
      releaseRefetch = resolve;
    });
    await act(async () => {
      button('Reload latest settings').click();
      await Promise.resolve();
    });
    choose('Prompt injection', 'Log only');
    await act(async () => {
      releaseRefetch?.();
      await Promise.resolve();
    });
    await advance(0);

    expect(checkedChoice('Prompt injection')).toBe('Log only');
    expect(container.textContent).toContain('Reload latest settings');
  });

  it('advances the version on save success so edits made during the save use the new version', async () => {
    const newerVersion = '2'.repeat(64);
    let resolveFirst: (() => void) | undefined;
    mockUpdate.mockImplementationOnce(
      input =>
        new Promise(resolve => {
          resolveFirst = () => {
            mockConfig = {
              ...mockConfig,
              enabled: input.enabled,
              group_id: input.group_id,
              detectors: input.detectors,
              version: newerVersion,
            };
            resolve(mockConfig);
          };
        })
    );
    render();
    choose('Prompt injection', 'Block');
    await advance();
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate.mock.calls[0][0].expected_version).toBe(initialVersion);

    choose('Personal data and credentials', 'Block');
    await act(async () => resolveFirst?.());
    await advance(0);
    await advance();

    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate.mock.calls[1][0].expected_version).toBe(newerVersion);
  });
});
