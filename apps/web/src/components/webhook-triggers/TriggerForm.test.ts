import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { EnvironmentSummary } from '@kilocode/cloud-agent-profile';
import type { toast as SonnerToast } from 'sonner';
import {
  getSandboxAllocationRequest,
  type SandboxAllocation,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import type * as EnvironmentHooks from '@/hooks/useCloudAgentEnvironments';
import type { TriggerForm as TriggerFormComponent, TriggerFormProps } from './TriggerForm';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

const environmentsRefetch = jest.fn();
const mockUseCloudAgentEnvironments = jest.fn<typeof EnvironmentHooks.useCloudAgentEnvironments>();
let capturedRepositoryProps: { onValueChange?: (value: string) => void } = {};
let capturedModelProps: { onValueChange?: (value: string) => void } = {};
let capturedVariantProps: { variants?: string[]; onClear?: () => void } = {};
let capturedProfileProps: { onRepoDefaultsClick?: () => void } = {};
let mockDialogCloseAutoFocus: ((event: { preventDefault: () => void }) => void) | undefined;

jest.mock('@/hooks/useCloudAgentEnvironments', () => {
  const actual = jest.requireActual<typeof EnvironmentHooks>('@/hooks/useCloudAgentEnvironments');
  return {
    ...actual,
    useCloudAgentEnvironments: (options: Parameters<typeof actual.useCloudAgentEnvironments>[0]) =>
      mockUseCloudAgentEnvironments(options),
  };
});

jest.mock('sonner', () => ({ toast: { error: jest.fn(), success: jest.fn() } }));
jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({
    id: 'oauth/github/creator',
    kiloUserId: 'kilo-user-creator',
    name: 'test-creator',
    email: 'creator@example.com',
  }),
}));
jest.mock(
  'lucide-react',
  () =>
    new Proxy({}, { get: () => (props: Record<string, unknown>) => createElement('svg', props) })
);
jest.mock('@/components/ui/card', () => ({
  Card: ({ children }: { children: React.ReactNode }) => createElement('div', {}, children),
  CardContent: ({ children }: { children: React.ReactNode }) => createElement('div', {}, children),
  CardDescription: ({ children }: { children: React.ReactNode }) =>
    createElement('p', {}, children),
  CardHeader: ({ children }: { children: React.ReactNode }) => createElement('div', {}, children),
  CardTitle: ({ children }: { children: React.ReactNode }) => createElement('h2', {}, children),
}));
jest.mock('@/components/ui/button', () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    createElement('button', props, children),
}));
jest.mock('@/components/ui/input', () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => createElement('input', props),
}));
jest.mock('@/components/ui/textarea', () => ({
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) =>
    createElement('textarea', props),
}));
jest.mock('@/components/ui/label', () => ({
  Label: ({ children, ...props }: React.LabelHTMLAttributes<HTMLLabelElement>) =>
    createElement('label', props, children),
}));
jest.mock('@/components/ui/switch', () => ({
  Switch: ({
    onCheckedChange,
    ...props
  }: React.InputHTMLAttributes<HTMLInputElement> & {
    onCheckedChange?: (checked: boolean) => void;
  }) =>
    createElement('input', {
      ...props,
      type: 'checkbox',
      onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
        onCheckedChange?.(event.target.checked),
    }),
}));
jest.mock('@/components/ui/checkbox', () => ({
  Checkbox: ({
    onCheckedChange,
    ...props
  }: React.InputHTMLAttributes<HTMLInputElement> & {
    onCheckedChange?: (checked: boolean) => void;
  }) =>
    createElement('input', {
      ...props,
      type: 'checkbox',
      onChange: (event: React.ChangeEvent<HTMLInputElement>) =>
        onCheckedChange?.(event.target.checked),
    }),
}));
type SelectInjectedProps = {
  onValueChange?: (value: string) => void;
  selectDisabled?: boolean;
};

function withSelectProps(children: React.ReactNode, props: SelectInjectedProps): React.ReactNode {
  return React.Children.map(children, child =>
    React.isValidElement<SelectInjectedProps & { children?: React.ReactNode }>(child)
      ? React.cloneElement(child, props)
      : child
  );
}

jest.mock('@/components/ui/select', () => ({
  Select: ({
    children,
    value,
    onValueChange,
    disabled,
  }: {
    children: React.ReactNode;
    value: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => {
    const trigger = React.Children.toArray(children).find(
      (child): child is React.ReactElement<{ id?: string }> =>
        React.isValidElement<{ id?: string }>(child) && typeof child.props.id === 'string'
    );
    return createElement(
      'div',
      {
        'data-container-allocation': value,
        'data-select-id': trigger?.props.id,
        'data-disabled': String(disabled),
      },
      withSelectProps(children, { onValueChange, selectDisabled: disabled })
    );
  },
  SelectTrigger: ({ children }: { children: React.ReactNode }) =>
    createElement(React.Fragment, {}, children),
  SelectValue: () => null,
  SelectContent: ({ children, ...props }: { children: React.ReactNode } & SelectInjectedProps) =>
    createElement(React.Fragment, {}, withSelectProps(children, props)),
  SelectGroup: ({ children, ...props }: { children: React.ReactNode } & SelectInjectedProps) =>
    createElement(React.Fragment, {}, withSelectProps(children, props)),
  SelectLabel: ({ children }: { children: React.ReactNode }) =>
    createElement('div', { 'data-select-group-label': true }, children),
  SelectItem: ({
    children,
    value,
    disabled,
    onValueChange,
    selectDisabled,
  }: {
    children: React.ReactNode;
    value: string;
    disabled?: boolean;
    onValueChange?: (value: string) => void;
    selectDisabled?: boolean;
  }) =>
    createElement(
      'button',
      {
        type: 'button',
        'data-select-item': value,
        disabled: disabled || selectDisabled,
        onClick: () => onValueChange?.(value),
      },
      children
    ),
}));
jest.mock('@/components/ui/inline-delete-confirmation', () => ({
  InlineDeleteConfirmation: ({ buttonText = 'Delete' }: { buttonText?: string }) =>
    createElement('button', { type: 'button' }, buttonText),
}));
jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: React.ReactNode }) => createElement('div', {}, children),
  DialogContent: ({
    children,
    onCloseAutoFocus,
  }: {
    children: React.ReactNode;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
  }) => {
    mockDialogCloseAutoFocus = onCloseAutoFocus;
    return createElement('div', {}, children);
  },
  DialogDescription: ({ children }: { children: React.ReactNode }) =>
    createElement('p', {}, children),
  DialogFooter: ({ children }: { children: React.ReactNode }) => createElement('div', {}, children),
  DialogHeader: ({ children }: { children: React.ReactNode }) => createElement('div', {}, children),
  DialogTitle: ({ children }: { children: React.ReactNode }) => createElement('h2', {}, children),
}));
jest.mock('@/components/cloud-agent/ProfileSelector', () => ({
  ProfileSelector: ({
    currentUserId,
    onProfileSelect,
    onRepoDefaultsClick,
  }: {
    currentUserId?: string;
    onProfileSelect: (profileId: string) => void;
    onRepoDefaultsClick?: () => void;
  }) => {
    capturedProfileProps = { onRepoDefaultsClick };
    return createElement(
      'button',
      {
        type: 'button',
        'data-current-user-id': currentUserId ?? '',
        onClick: () => onProfileSelect('replacement-profile'),
      },
      'select-profile'
    );
  },
}));
jest.mock('@/components/cloud-agent/RepoProfileBindingsDialog', () => ({
  RepoProfileBindingsDialog: () => null,
}));
jest.mock('@/components/shared/RepositoryCombobox', () => ({
  RepositoryCombobox: ({
    value,
    onValueChange,
    disabled,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => {
    capturedRepositoryProps = { onValueChange };
    return createElement(
      'div',
      {},
      createElement(
        'button',
        { type: 'button', disabled, onClick: () => onValueChange(value) },
        'reselect-repository'
      ),
      createElement(
        'button',
        { type: 'button', disabled, onClick: () => onValueChange('kilo/other') },
        'select-repository'
      )
    );
  },
}));
jest.mock('@/components/shared/ModeCombobox', () => ({
  NEXT_MODE_OPTIONS: ['code', 'plan', 'debug', 'orchestrator', 'ask'].map(value => ({
    value,
    label: value,
    description: value,
  })),
  ModeCombobox: ({
    value,
    onValueChange,
    options,
    disabled,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    options: { value: string; label: string }[];
    disabled?: boolean;
  }) =>
    createElement(
      'div',
      { 'data-agent-mode': value },
      options.map(option =>
        createElement(
          'button',
          {
            key: option.value,
            type: 'button',
            disabled,
            onClick: () => onValueChange(option.value),
          },
          option.label
        )
      )
    ),
}));
jest.mock('@/components/shared/ModelCombobox', () => ({
  ModelCombobox: ({
    onValueChange,
    disabled,
  }: {
    onValueChange: (value: string) => void;
    disabled?: boolean;
  }) => {
    capturedModelProps = { onValueChange };
    return createElement(
      'div',
      {},
      createElement(
        'button',
        { type: 'button', disabled, onClick: () => onValueChange('alpha') },
        'alpha'
      ),
      createElement(
        'button',
        { type: 'button', disabled, onClick: () => onValueChange('beta') },
        'beta'
      ),
      createElement(
        'button',
        { type: 'button', disabled, onClick: () => onValueChange('gamma') },
        'gamma'
      )
    );
  },
}));
jest.mock('@/components/shared/VariantCombobox', () => ({
  VariantCombobox: ({
    value,
    variants,
    onValueChange,
    onClear,
    disabled,
  }: {
    value?: string;
    variants: string[];
    onValueChange: (value: string) => void;
    onClear?: () => void;
    disabled?: boolean;
  }) => {
    capturedVariantProps = { variants, onClear };
    return createElement(
      'div',
      { 'data-variant': value ?? 'unset', 'data-disabled': String(disabled) },
      createElement(
        'button',
        { type: 'button', disabled, onClick: () => onValueChange('high') },
        'high'
      ),
      createElement(
        'button',
        { type: 'button', disabled, onClick: () => onValueChange('none') },
        'none'
      ),
      onClear && createElement('button', { type: 'button', disabled, onClick: onClear }, 'default')
    );
  },
}));
jest.mock('./ScheduleBuilder', () => ({ ScheduleBuilder: () => null }));
jest.mock('./TimezoneSelector', () => ({ TimezoneSelector: () => null }));

beforeEach(() => {
  mockDialogCloseAutoFocus = undefined;
  environmentsRefetch.mockReset();
  mockUseCloudAgentEnvironments.mockReset();
  mockUseCloudAgentEnvironments.mockReturnValue({
    data: [],
    isLoading: false,
    isError: false,
    refetch: environmentsRefetch,
  } as unknown as ReturnType<typeof EnvironmentHooks.useCloudAgentEnvironments>);
});

type LinkedomModule = {
  parseHTML: (html: string) => { window: Record<string, unknown>; document: Document };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const parsed = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>'
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const previous = new Map<string, unknown>();
  for (const name of [
    'React',
    'window',
    'document',
    'HTMLElement',
    'Element',
    'Node',
    'Event',
    'IS_REACT_ACT_ENVIRONMENT',
  ]) {
    previous.set(name, globals[name]);
  }
  Object.assign(globals, {
    React,
    window: parsed.window,
    document: parsed.document,
    HTMLElement: (parsed.window as { HTMLElement: typeof HTMLElement }).HTMLElement,
    Element: (parsed.window as { Element: typeof Element }).Element,
    Node: (parsed.window as { Node: typeof Node }).Node,
    Event: (parsed.window as { Event: typeof Event }).Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = parsed.document.getElementById('root');
  if (!container) throw new Error('linkedom root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => {
      for (const [name, value] of previous) globals[name] = value;
    },
  };
}

const models = [
  { id: 'alpha', name: 'Alpha', variants: ['high', 'none'] },
  { id: 'beta', name: 'Beta', variants: ['high'] },
  { id: 'gamma', name: 'Gamma', variants: ['none'] },
];

function initialData(variant?: string, activationMode: 'webhook' | 'scheduled' = 'webhook') {
  return {
    triggerId: 'daily-report',
    activationMode,
    cronExpression: activationMode === 'scheduled' ? '0 9 * * *' : undefined,
    githubRepo: 'kilo/cloud',
    mode: 'ask' as const,
    model: 'alpha',
    ...(variant === undefined ? {} : { variant }),
    promptTemplate: 'Run the task',
    profileId: 'profile-1',
  };
}

const environmentId = '00000000-0000-4000-8000-000000000006';
const otherEnvironmentId = '00000000-0000-4000-8000-000000000007';

function githubEnvironment(
  overrides: { id?: string; name?: string; repoFullName?: string } = {}
): EnvironmentSummary {
  return {
    id: overrides.id ?? environmentId,
    name: overrides.name ?? 'Trigger environment',
    platform: 'github',
    repoFullName: overrides.repoFullName ?? 'kilo/cloud',
    gitlabCloneUrl: null,
    bitbucketWorkspaceUuid: null,
    bitbucketRepositoryUuid: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    plainVarCount: 0,
    secretCount: 0,
    commandCount: 0,
    sandboxAllocation: null,
    configurationRevision: 1,
  };
}

const multiRepositoryEnvironment: EnvironmentSummary = {
  id: '00000000-0000-4000-8000-000000000008',
  name: 'Multi repository environment',
  repositories: [
    { platform: 'github', repoFullName: 'kilo/cloud' },
    { platform: 'github', repoFullName: 'kilo/api' },
  ],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  plainVarCount: 0,
  secretCount: 0,
  commandCount: 0,
  sandboxAllocation: null,
  configurationRevision: 1,
};

function environmentsResult(
  overrides: {
    data?: EnvironmentSummary[];
    isLoading?: boolean;
    isError?: boolean;
  } = {}
) {
  return {
    data: [],
    isLoading: false,
    isError: false,
    refetch: environmentsRefetch,
    ...overrides,
  } as unknown as ReturnType<typeof EnvironmentHooks.useCloudAgentEnvironments>;
}

function selectEnvironment(container: HTMLElement, value: string) {
  const select = container.querySelector('[data-select-id="environmentId"]');
  if (!select) throw new Error('environment select missing');
  const item = select.querySelector<HTMLButtonElement>(`[data-select-item="${value}"]`);
  if (!item) throw new Error(`environment option not found: ${value}`);
  act(() => item.click());
}

function expectSubmittedEnvironmentToBeUnchanged(
  onSubmit: jest.Mock<TriggerFormProps['onSubmit']>
) {
  const [submission] = onSubmit.mock.calls.at(-1) ?? [];
  if (!submission) throw new Error('form submission missing');
  expect(submission.environmentId).toBeUndefined();
}

function submit(container: HTMLElement) {
  const form = container.querySelector('form');
  if (!form) throw new Error('form not found');
  act(() => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
}

function click(container: HTMLElement, text: string) {
  const button = Array.from(container.querySelectorAll('button')).find(
    item => item.textContent === text
  );
  if (!button) throw new Error(`button not found: ${text}`);
  act(() => button.click());
}

function changeValue(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
  act(() => {
    const reactPropsKey = Object.keys(element).find(key => key.startsWith('__reactProps'));
    const reactProps = reactPropsKey
      ? (
          element as unknown as Record<
            string,
            { onChange?: (event: { target: { value: string } }) => void }
          >
        )[reactPropsKey]
      : undefined;
    if (!reactProps?.onChange) throw new Error('change handler missing');
    reactProps.onChange({ target: { value } });
  });
}

function setCheckbox(element: HTMLInputElement, checked: boolean) {
  act(() => {
    const reactPropsKey = Object.keys(element).find(key => key.startsWith('__reactProps'));
    const reactProps = reactPropsKey
      ? (
          element as unknown as Record<
            string,
            { onChange?: (event: { target: { checked: boolean } }) => void }
          >
        )[reactPropsKey]
      : undefined;
    if (!reactProps?.onChange) throw new Error('checkbox change handler missing');
    reactProps.onChange({ target: { checked } });
  });
}

function expectSubmittedVariantToBeOmitted(onSubmit: jest.Mock<TriggerFormProps['onSubmit']>) {
  const [submission] = onSubmit.mock.calls.at(-1) ?? [];
  if (!submission) throw new Error('form submission missing');
  expect(Object.hasOwn(submission, 'variant')).toBe(false);
}

function sandboxCapabilities(
  overrides: Partial<SandboxSelectionCapabilities> = {}
): SandboxSelectionCapabilities {
  return {
    enabled: true,
    defaultDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
    effectiveDestination: getSandboxAllocationRequest('cloudflare-containers-standard-3'),
    options: [
      { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
      { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-4') },
      { allocation: getSandboxAllocationRequest('aws-ec2-4g') },
      { allocation: getSandboxAllocationRequest('aws-ec2-8g') },
    ],
    ...overrides,
  };
}

function selectSandbox(container: HTMLElement, value: SandboxAllocation | 'automatic') {
  const select = container.querySelector('[data-select-id="sandboxAllocation"]');
  if (!select) throw new Error('sandbox select missing');
  const item = select.querySelector<HTMLButtonElement>(`[data-select-item="${value}"]`);
  if (!item) throw new Error(`sandbox option not found: ${value}`);
  act(() => item.click());
}

function expectSubmittedSandboxAllocationToBeOmitted(
  onSubmit: jest.Mock<TriggerFormProps['onSubmit']>
) {
  const [submission] = onSubmit.mock.calls.at(-1) ?? [];
  if (!submission) throw new Error('form submission missing');
  expect(Object.hasOwn(submission, 'sandboxAllocation')).toBe(false);
}

let TriggerForm!: typeof TriggerFormComponent;
let toast!: typeof SonnerToast;

beforeAll(async () => {
  ({ TriggerForm } = await import('./TriggerForm'));
  ({ toast } = await import('sonner'));
});

describe('TriggerForm variants', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function render(props: Partial<TriggerFormProps>) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const onSubmit = jest.fn<TriggerFormProps['onSubmit']>();
    onSubmit.mockResolvedValue(undefined);
    const allProps: TriggerFormProps = {
      mode: 'edit',
      initialData: initialData('high'),
      repositories: [],
      models,
      onSubmit,
      ...props,
    };
    act(() => root?.render(createElement(TriggerForm, allProps)));
    return { container: dom.container, onSubmit, allProps };
  }

  it('keeps picker callbacks and model variants stable across unrelated text edits', () => {
    const { container } = render({ mode: 'create' });
    const repositoryOnChange = capturedRepositoryProps.onValueChange;
    const modelOnChange = capturedModelProps.onValueChange;
    const variantOnClear = capturedVariantProps.onClear;
    const profileDefaultsClick = capturedProfileProps.onRepoDefaultsClick;
    const variants = capturedVariantProps.variants;
    expect(repositoryOnChange).toBeDefined();
    expect(modelOnChange).toBeDefined();
    expect(variantOnClear).toBeDefined();
    expect(profileDefaultsClick).toBeDefined();
    expect(variants).toEqual(['high', 'none']);

    const prompt = container.querySelector<HTMLTextAreaElement>('#promptTemplate');
    if (!prompt) throw new Error('prompt template missing');
    changeValue(prompt, 'An unrelated edit');

    expect(capturedRepositoryProps.onValueChange).toBe(repositoryOnChange);
    expect(capturedModelProps.onValueChange).toBe(modelOnChange);
    expect(capturedVariantProps.onClear).toBe(variantOnClear);
    expect(capturedProfileProps.onRepoDefaultsClick).toBe(profileDefaultsClick);
    expect(capturedVariantProps.variants).toBe(variants);
  });

  it('restores focus to the Delete Trigger button when the delete dialog closes', () => {
    const { container } = render({ onDelete: async () => {} });
    const deleteButton = Array.from(container.querySelectorAll('button')).find(
      candidate => candidate.textContent === 'Delete Trigger'
    );
    expect(deleteButton).toBeDefined();
    const focusSpy = jest.spyOn(deleteButton!, 'focus');
    const preventDefault = jest.fn();

    expect(mockDialogCloseAutoFocus).toBeDefined();
    act(() => {
      mockDialogCloseAutoFocus?.({ preventDefault });
    });

    expect(preventDefault).toHaveBeenCalled();
    expect(focusSpy).toHaveBeenCalled();
  });

  it.each(['architect', 'code', 'ask', 'debug', 'orchestrator', 'plan', 'build'])(
    'round-trips built-in agent %s without custom-agent guidance',
    mode => {
      const { container, onSubmit } = render({
        initialData: { ...initialData(), mode },
      });
      expect(container.querySelector(`[data-agent-mode="${mode}"]`)).not.toBeNull();
      expect(container.querySelector('#customAgentSlug')).toBeNull();
      submit(container);
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ mode }));
    }
  );

  it('offers only runtime-supported modes when creating a trigger', () => {
    const { container } = render({ mode: 'create' });
    const picker = container.querySelector('[data-agent-mode]');
    if (!picker) throw new Error('mode picker missing');
    expect([...picker.querySelectorAll('button')].map(button => button.textContent)).toEqual([
      'code',
      'plan',
      'debug',
      'orchestrator',
      'ask',
      'Custom agent',
    ]);
  });

  it.each(['plan', 'build'])('resets custom-agent state when edit data changes to %s', mode => {
    const { container, allProps, onSubmit } = render({
      initialData: { ...initialData(), mode: 'foreman' },
    });
    act(() =>
      root?.render(
        createElement(TriggerForm, {
          ...allProps,
          initialData: { ...initialData(), mode },
        })
      )
    );
    expect(container.querySelector(`[data-agent-mode="${mode}"]`)).not.toBeNull();
    expect(container.querySelector('#customAgentSlug')).toBeNull();
    submit(container);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ mode }));
  });

  it.each(['webhook', 'scheduled'] as const)(
    'submits a custom agent with a selected profile for a %s trigger',
    activationMode => {
      const { container, onSubmit } = render({
        mode: 'create',
        initialData: initialData(undefined, activationMode),
      });
      click(container, 'Custom agent');
      submit(container);
      expect(onSubmit).not.toHaveBeenCalled();
      const input = container.querySelector<HTMLInputElement>('#customAgentSlug');
      if (!input) throw new Error('custom agent input missing');
      expect(container.textContent).toContain('.kilo/agent/foreman.md');
      expect(container.textContent).toContain('selected profile');
      changeValue(input, 'foreman');
      click(container, 'select-profile');
      submit(container);
      expect(onSubmit).toHaveBeenCalledWith(
        expect.objectContaining({
          mode: 'foreman',
          profileId: 'replacement-profile',
          activationMode,
        })
      );
    }
  );

  it.each(['webhook', 'scheduled'] as const)(
    'round-trips a saved custom agent when editing a %s trigger',
    activationMode => {
      const { container, onSubmit } = render({
        initialData: { ...initialData(undefined, activationMode), mode: 'foreman' },
      });
      expect(container.querySelector('[data-agent-mode="__custom_agent__"]')).not.toBeNull();
      expect(container.querySelector<HTMLInputElement>('#customAgentSlug')?.value).toBe('foreman');
      submit(container);
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ mode: 'foreman' }));
    }
  );

  it.each(['Foreman', 'bad_slug', '../foreman', '1foreman', 'custom', 'f'.repeat(51)])(
    'rejects malformed or reserved custom agent %s',
    slug => {
      const { container, onSubmit } = render({});
      click(container, 'Custom agent');
      const input = container.querySelector<HTMLInputElement>('#customAgentSlug');
      if (!input) throw new Error('custom agent input missing');
      changeValue(input, slug);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(container.querySelector('#customAgentError')).not.toBeNull();
      submit(container);
      expect(onSubmit).not.toHaveBeenCalled();
    }
  );

  it('switches a saved custom agent back to a built-in mode', () => {
    const { container, onSubmit } = render({
      initialData: { ...initialData(), mode: 'foreman' },
    });
    click(container, 'code');
    expect(container.querySelector('#customAgentSlug')).toBeNull();
    submit(container);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ mode: 'code' }));
  });

  it('preserves the slug when reselecting Custom agent', () => {
    const { container, onSubmit } = render({
      initialData: { ...initialData(), mode: 'foreman' },
    });
    click(container, 'Custom agent');
    expect(container.querySelector<HTMLInputElement>('#customAgentSlug')?.value).toBe('foreman');
    submit(container);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ mode: 'foreman' }));
  });

  it('resets the custom agent slug when edit data changes', () => {
    const { container, allProps, onSubmit } = render({
      initialData: { ...initialData(), mode: 'foreman' },
    });
    act(() =>
      root?.render(
        createElement(TriggerForm, {
          ...allProps,
          initialData: { ...initialData(), mode: 'reviewer-2' },
        })
      )
    );
    expect(container.querySelector<HTMLInputElement>('#customAgentSlug')?.value).toBe('reviewer-2');
    submit(container);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ mode: 'reviewer-2' }));
  });

  it('preserves in-progress edits, secret, and body schema when initialData is recreated with identical values', () => {
    const schemaA = { type: 'object', properties: { a: { type: 'string' } } };
    const schemaB = { type: 'object', properties: { b: { type: 'number' } } };
    const { container, allProps, onSubmit } = render({
      initialData: {
        ...initialData(),
        webhookAuthConfigured: true,
        webhookAuthHeader: 'x-webhook-secret',
        bodySchema: schemaA,
      },
    });

    const prompt = container.querySelector<HTMLTextAreaElement>('#promptTemplate');
    if (!prompt) throw new Error('prompt template missing');
    changeValue(prompt, 'Edited prompt');

    const secret = container.querySelector<HTMLInputElement>('#webhookAuthSecret');
    if (!secret) throw new Error('webhook secret missing');
    changeValue(secret, 'super-secret-value-123');

    const textarea = container.querySelector<HTMLTextAreaElement>('#bodySchema');
    if (!textarea) throw new Error('body schema textarea missing');
    changeValue(textarea, JSON.stringify(schemaB));

    act(() =>
      root?.render(
        createElement(TriggerForm, {
          ...allProps,
          initialData: {
            ...initialData(),
            webhookAuthConfigured: true,
            webhookAuthHeader: 'x-webhook-secret',
            bodySchema: { type: 'object', properties: { a: { type: 'string' } } },
          },
        })
      )
    );

    expect(container.querySelector<HTMLTextAreaElement>('#promptTemplate')?.value).toBe(
      'Edited prompt'
    );
    expect(container.querySelector<HTMLInputElement>('#webhookAuthSecret')?.value).toBe(
      'super-secret-value-123'
    );
    expect(container.querySelector<HTMLTextAreaElement>('#bodySchema')?.value).toBe(
      JSON.stringify(schemaB)
    );

    submit(container);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        promptTemplate: 'Edited prompt',
        webhookAuth: {
          enabled: true,
          header: 'x-webhook-secret',
          secret: 'super-secret-value-123',
        },
        bodySchema: schemaB,
      })
    );
  });

  it('resets body schema edits on a real initialData change even when bodySchema stays null', () => {
    const { container, allProps, onSubmit } = render({
      initialData: { ...initialData(), bodySchema: null },
    });
    const checkbox = container.querySelector<HTMLInputElement>('#bodyValidationEnabled');
    if (!checkbox) throw new Error('body validation checkbox missing');
    setCheckbox(checkbox, true);

    const textarea = container.querySelector<HTMLTextAreaElement>('#bodySchema');
    if (!textarea) throw new Error('body schema textarea missing');
    changeValue(
      textarea,
      JSON.stringify({ type: 'object', properties: { b: { type: 'number' } } })
    );

    act(() =>
      root?.render(
        createElement(TriggerForm, {
          ...allProps,
          initialData: {
            ...initialData(),
            promptTemplate: 'Changed from server',
            bodySchema: null,
          },
        })
      )
    );

    expect(container.querySelector('#bodySchema')).toBeNull();
    submit(container);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ bodySchema: null, promptTemplate: 'Changed from server' })
    );
  });

  it('does not offer creator mode for personal triggers', () => {
    const { container } = render({ mode: 'create' });
    expect(container.textContent).not.toContain('Organization bot');
    expect(container.textContent).not.toContain('test-creator');
  });

  it('requires authentication when selecting creator mode for an organization webhook', () => {
    const { container, onSubmit } = render({ mode: 'create', organizationId: 'org-1' });
    expect(
      container.querySelector('[data-container-allocation="organization-bot"]')
    ).not.toBeNull();
    click(container, 'test-creator');
    expect(container.querySelector('#webhookAuthHeader')).not.toBeNull();
    submit(container);
    expect(onSubmit).not.toHaveBeenCalled();
    const header = container.querySelector<HTMLInputElement>('#webhookAuthHeader');
    const secret = container.querySelector<HTMLInputElement>('#webhookAuthSecret');
    if (!header || !secret) throw new Error('authentication inputs missing');
    changeValue(header, 'x-secret');
    changeValue(secret, 'short-secret');
    submit(container);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(container.textContent).toContain('at least 16 characters');
    changeValue(secret, 'shared-secret-0123456789');
    submit(container);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        runAsCreator: true,
        webhookAuth: { enabled: true, header: 'x-secret', secret: 'shared-secret-0123456789' },
      })
    );
  });

  it('passes the canonical Kilo user id, not the provider id, to profile management', () => {
    const { container } = render({ mode: 'create', organizationId: 'org-1' });

    const selector = container.querySelector('[data-current-user-id]');
    expect(selector?.getAttribute('data-current-user-id')).toBe('kilo-user-creator');
    expect(selector?.getAttribute('data-current-user-id')).not.toBe('oauth/github/creator');
  });

  it('shows saved creator mode as immutable when editing', () => {
    const { container, onSubmit } = render({
      organizationId: 'org-1',
      initialData: {
        ...initialData('high', 'scheduled'),
        executionUserId: 'kilo-user-creator',
      },
    });
    expect(
      container
        .querySelector('[data-container-allocation="creator"]')
        ?.getAttribute('data-disabled')
    ).toBe('true');
    expect(container.textContent).toContain('test-creator');
    click(container, 'Organization bot');
    submit(container);
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ runAsCreator: true }));
  });

  it.each(['profile-1', undefined])(
    'preserves another creators profile setting %s without offering replacement profiles',
    profileId => {
      const { container, onSubmit } = render({
        organizationId: 'org-1',
        initialData: {
          ...initialData('high', 'scheduled'),
          executionUserId: 'another-creator',
          profileId,
        },
      });

      expect(container.textContent).not.toContain('select-profile');
      expect(container.textContent).toContain(
        profileId ? 'Saved creator profile (unchanged)' : 'Use defaults'
      );
      expect(container.textContent).toContain('Only the trigger creator can change');
      submit(container);
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ profileId: undefined }));
    }
  );

  it('allows the creator to change their personal profile', () => {
    const { container, onSubmit } = render({
      organizationId: 'org-1',
      initialData: {
        ...initialData('high', 'scheduled'),
        executionUserId: 'kilo-user-creator',
      },
    });

    click(container, 'select-profile');
    submit(container);
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: 'replacement-profile' })
    );
  });

  it.each(['webhook', 'scheduled'] as const)(
    'omits unset legacy %s edit variants, including after catalogue metadata arrives',
    async activationMode => {
      const mounted = render({ initialData: initialData(undefined, activationMode), models: [] });

      act(() => root?.render(createElement(TriggerForm, { ...mounted.allProps, models })));
      submit(mounted.container);
      await act(async () => Promise.resolve());
      expectSubmittedVariantToBeOmitted(mounted.onSubmit);
    }
  );

  it('omits unchanged configured effort, sends selected effort, and clears existing effort to null', async () => {
    const mounted = render({ initialData: initialData('high') });

    submit(mounted.container);
    await act(async () => Promise.resolve());
    expectSubmittedVariantToBeOmitted(mounted.onSubmit);

    click(mounted.container, 'none');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ variant: 'none' }));

    click(mounted.container, 'default');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ variant: null }));
  });

  it.each(['webhook', 'scheduled'] as const)(
    'keeps unset %s create variants omitted and preserves explicit none effort',
    async activationMode => {
      const mounted = render({
        mode: 'create',
        initialData: initialData(undefined, activationMode),
      });

      submit(mounted.container);
      await act(async () => Promise.resolve());
      expectSubmittedVariantToBeOmitted(mounted.onSubmit);

      click(mounted.container, 'none');
      submit(mounted.container);
      await act(async () => Promise.resolve());
      expect(mounted.onSubmit).toHaveBeenLastCalledWith(
        expect.objectContaining({ activationMode, variant: 'none' })
      );
    }
  );

  it('preserves compatible effort, resets incompatible effort, and ignores catalogue refreshes', async () => {
    const mounted = render({});
    expect(mounted.container.querySelector('[data-variant]')?.getAttribute('data-variant')).toBe(
      'high'
    );

    click(mounted.container, 'beta');
    expect(mounted.container.querySelector('[data-variant]')?.getAttribute('data-variant')).toBe(
      'high'
    );

    click(mounted.container, 'beta');
    expect(mounted.container.querySelector('[data-variant]')?.getAttribute('data-variant')).toBe(
      'high'
    );

    act(() => root?.render(createElement(TriggerForm, mounted.allProps)));
    click(mounted.container, 'alpha');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expectSubmittedVariantToBeOmitted(mounted.onSubmit);

    act(() => root?.render(createElement(TriggerForm, { ...mounted.allProps, models: [] })));
    expect(mounted.container.querySelector('[data-variant]')?.getAttribute('data-variant')).toBe(
      'high'
    );

    act(() => root?.render(createElement(TriggerForm, mounted.allProps)));
    click(mounted.container, 'gamma');
    expect(mounted.container.querySelector('[data-variant]')?.getAttribute('data-variant')).toBe(
      'unset'
    );
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ variant: null }));
  });

  it('resets the effort from changed edit initial data and disables effort controls while loading', () => {
    const mounted = render({});
    act(() =>
      root?.render(
        createElement(TriggerForm, { ...mounted.allProps, initialData: initialData('none') })
      )
    );
    expect(mounted.container.querySelector('[data-variant]')?.getAttribute('data-variant')).toBe(
      'none'
    );

    act(() => root?.render(createElement(TriggerForm, { ...mounted.allProps, isLoading: true })));
    expect(mounted.container.querySelector('[data-variant]')?.getAttribute('data-disabled')).toBe(
      'true'
    );
    expect(
      Array.from(mounted.container.querySelectorAll('button')).find(
        item => item.textContent === 'high'
      )
    ).toHaveProperty('disabled', true);
  });
});

describe('TriggerForm sandbox allocation', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function render(props: Partial<TriggerFormProps>) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const onSubmit = jest.fn<TriggerFormProps['onSubmit']>();
    onSubmit.mockResolvedValue(undefined);
    const allProps: TriggerFormProps = {
      mode: 'edit',
      initialData: initialData(),
      repositories: [],
      models,
      onSubmit,
      canSetSandboxAllocation: true,
      sandboxSelection: sandboxCapabilities(),
      ...props,
    };
    act(() => root?.render(createElement(TriggerForm, allProps)));
    return { container: dom.container, onSubmit, allProps };
  }

  it.each(['webhook', 'scheduled'] as const)(
    'omits Automatic and submits a grouped sandbox choice in %s create mode',
    async activationMode => {
      const mounted = render({
        mode: 'create',
        initialData: initialData(undefined, activationMode),
      });
      expect(
        mounted.container
          .querySelector('[data-select-id="sandboxAllocation"]')
          ?.getAttribute('data-container-allocation')
      ).toBe('automatic');
      submit(mounted.container);
      await act(async () => Promise.resolve());
      expectSubmittedSandboxAllocationToBeOmitted(mounted.onSubmit);

      selectSandbox(mounted.container, 'cloudflare-containers-standard-4');
      expect(
        mounted.container
          .querySelector('[data-select-id="sandboxAllocation"]')
          ?.getAttribute('data-container-allocation')
      ).toBe('cloudflare-containers-standard-4');
      submit(mounted.container);
      await act(async () => Promise.resolve());
      expect(mounted.onSubmit).toHaveBeenLastCalledWith(
        expect.objectContaining({
          activationMode,
          sandboxAllocation: 'cloudflare-containers-standard-4',
        })
      );

      selectSandbox(mounted.container, 'automatic');
      submit(mounted.container);
      await act(async () => Promise.resolve());
      expectSubmittedSandboxAllocationToBeOmitted(mounted.onSubmit);
    }
  );

  it('omits an unchanged edit allocation and supports set, clear, and restoring the saved value', async () => {
    const saved = {
      ...initialData(),
      sandboxAllocation: 'aws-ec2-8g' as const,
    };
    const mounted = render({ initialData: saved });

    submit(mounted.container);
    await act(async () => Promise.resolve());
    expectSubmittedSandboxAllocationToBeOmitted(mounted.onSubmit);

    selectSandbox(mounted.container, 'cloudflare-containers-standard-3');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandboxAllocation: 'cloudflare-containers-standard-3' })
    );

    selectSandbox(mounted.container, 'aws-ec2-8g');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expectSubmittedSandboxAllocationToBeOmitted(mounted.onSubmit);

    selectSandbox(mounted.container, 'automatic');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandboxAllocation: null })
    );
  });

  it('hides fresh allocation from ineligible users but preserves a saved allocation and clearing it', async () => {
    const fresh = render({ canSetSandboxAllocation: false });
    expect(fresh.container.querySelector('[data-select-id="sandboxAllocation"]')).toBeNull();

    act(() => root?.unmount());
    const saved = render({
      canSetSandboxAllocation: false,
      initialData: { ...initialData(), sandboxAllocation: 'aws-ec2-8g' },
    });
    expect(saved.container.querySelector('[data-select-id="sandboxAllocation"]')).not.toBeNull();
    selectSandbox(saved.container, 'automatic');
    submit(saved.container);
    await act(async () => Promise.resolve());
    expect(saved.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandboxAllocation: null })
    );
  });

  it('blocks a pending selection after eligibility is revoked until Automatic is restored', async () => {
    const mounted = render({ mode: 'create' });
    selectSandbox(mounted.container, 'cloudflare-containers-standard-3');
    act(() =>
      root?.render(
        createElement(TriggerForm, { ...mounted.allProps, canSetSandboxAllocation: false })
      )
    );
    submit(mounted.container);
    expect(mounted.onSubmit).not.toHaveBeenCalled();

    expect(mounted.container.querySelector('[data-select-id="sandboxAllocation"]')).not.toBeNull();
    selectSandbox(mounted.container, 'automatic');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expectSubmittedSandboxAllocationToBeOmitted(mounted.onSubmit);
  });

  it('marks a pending selection unavailable when capabilities stop offering it', async () => {
    const mounted = render({ mode: 'create' });
    selectSandbox(mounted.container, 'cloudflare-containers-standard-3');
    act(() =>
      root?.render(
        createElement(TriggerForm, {
          ...mounted.allProps,
          sandboxSelection: sandboxCapabilities({
            options: [
              { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-4') },
            ],
          }),
        })
      )
    );

    const unavailable = mounted.container.querySelector<HTMLButtonElement>(
      '[data-select-item="cloudflare-containers-standard-3"]'
    );
    expect(unavailable).not.toBeNull();
    expect(unavailable).toHaveProperty('disabled', true);
    expect(unavailable?.textContent).toContain('(unavailable)');
    expect(mounted.container.textContent).toContain(
      'Selected sandbox is not available. Choose another sandbox or Automatic.'
    );

    submit(mounted.container);
    expect(mounted.onSubmit).not.toHaveBeenCalled();

    selectSandbox(mounted.container, 'cloudflare-containers-standard-4');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandboxAllocation: 'cloudflare-containers-standard-4' })
    );
  });

  it('blocks a pending selection while capabilities are loading and disables the select', async () => {
    const mounted = render({ mode: 'create' });
    selectSandbox(mounted.container, 'cloudflare-containers-standard-4');
    act(() =>
      root?.render(createElement(TriggerForm, { ...mounted.allProps, isLoadingCapabilities: true }))
    );

    const select = mounted.container.querySelector('[data-select-id="sandboxAllocation"]');
    expect(select?.getAttribute('data-disabled')).toBe('true');
    const selectedItem = mounted.container.querySelector<HTMLButtonElement>(
      '[data-select-item="cloudflare-containers-standard-4"]'
    );
    expect(selectedItem).toHaveProperty('disabled', true);

    submit(mounted.container);
    expect(mounted.onSubmit).not.toHaveBeenCalled();

    act(() =>
      root?.render(
        createElement(TriggerForm, { ...mounted.allProps, isLoadingCapabilities: false })
      )
    );
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandboxAllocation: 'cloudflare-containers-standard-4' })
    );
  });

  it.each([false, true])(
    'does not mark a saved sandbox unavailable without capabilities (loading=%s)',
    async isLoadingCapabilities => {
      const mounted = render({
        initialData: { ...initialData(), sandboxAllocation: 'aws-ec2-8g' },
        sandboxSelection: undefined,
        isLoadingCapabilities,
      });

      expect(mounted.container.textContent).not.toContain('(unavailable)');
      expect(mounted.container.textContent).not.toContain('no longer offered');
      if (isLoadingCapabilities) {
        expect(mounted.container.textContent).toContain('Loading sandbox options');
      }
      submit(mounted.container);
      await act(async () => Promise.resolve());
      expectSubmittedSandboxAllocationToBeOmitted(mounted.onSubmit);

      act(() =>
        root?.render(
          createElement(TriggerForm, {
            ...mounted.allProps,
            sandboxSelection: sandboxCapabilities(),
            isLoadingCapabilities: false,
          })
        )
      );
      expect(mounted.container.textContent).not.toContain('no longer offered');
    }
  );

  it('does not mark a saved sandbox unavailable while capabilities are refreshing', () => {
    const mounted = render({
      initialData: { ...initialData(), sandboxAllocation: 'aws-ec2-8g' },
      sandboxSelection: sandboxCapabilities({ options: [] }),
      isLoadingCapabilities: true,
    });

    expect(mounted.container.textContent).not.toContain('(unavailable)');
    expect(mounted.container.textContent).not.toContain('no longer offered');
  });

  it.each([undefined, 'aws-ec2-8g'] as const)(
    'shows a capability error and retry while preserving saved allocation %s',
    async sandboxAllocation => {
      const onRetryCapabilities = jest.fn();
      const mounted = render({
        initialData: { ...initialData(), sandboxAllocation },
        canSetSandboxAllocation: false,
        sandboxSelection: undefined,
        hasCapabilitiesError: true,
        onRetryCapabilities,
      });

      expect(mounted.container.textContent).toContain('Sandbox options could not be loaded.');
      expect(mounted.container.textContent).not.toContain('(unavailable)');
      expect(mounted.container.textContent).not.toContain('no longer offered');
      click(mounted.container, 'Retry sandbox options');
      expect(onRetryCapabilities).toHaveBeenCalledTimes(1);

      submit(mounted.container);
      await act(async () => Promise.resolve());
      expectSubmittedSandboxAllocationToBeOmitted(mounted.onSubmit);

      if (sandboxAllocation) {
        selectSandbox(mounted.container, 'automatic');
        submit(mounted.container);
        await act(async () => Promise.resolve());
        expect(mounted.onSubmit).toHaveBeenLastCalledWith(
          expect.objectContaining({ sandboxAllocation: null })
        );
      }
    }
  );

  it('blocks a changed allocation after a failed capability refresh with cached options', () => {
    const mounted = render({ mode: 'create' });
    selectSandbox(mounted.container, 'aws-ec2-8g');
    act(() =>
      root?.render(createElement(TriggerForm, { ...mounted.allProps, hasCapabilitiesError: true }))
    );

    submit(mounted.container);
    expect(mounted.onSubmit).not.toHaveBeenCalled();
    expect(mounted.container.textContent).toContain('Sandbox options could not be loaded.');
  });

  it('filters choices unavailable for the provider or repository while keeping eligible groups', async () => {
    const mounted = render({
      mode: 'create',
      sandboxSelection: sandboxCapabilities({
        options: [
          { allocation: getSandboxAllocationRequest('cloudflare-containers-standard-3') },
          {
            allocation: getSandboxAllocationRequest('cloudflare-containers-standard-4'),
            unavailableReason: 'Capacity unavailable',
          },
          {
            allocation: getSandboxAllocationRequest('aws-ec2-4g'),
            repositoryUnavailableReason: 'AWS sandboxes support GitHub repositories only',
          },
          {
            allocation: getSandboxAllocationRequest('aws-ec2-8g'),
            unavailableReason: 'AWS is unavailable',
          },
        ],
      }),
    });

    expect(
      mounted.container.querySelector('[data-select-item="cloudflare-containers-standard-3"]')
    ).not.toBeNull();
    expect(
      mounted.container.querySelector('[data-select-item="cloudflare-containers-standard-4"]')
    ).toBeNull();
    expect(mounted.container.querySelector('[data-select-item="aws-ec2-4g"]')).toBeNull();
    expect(mounted.container.querySelector('[data-select-item="aws-ec2-8g"]')).toBeNull();
    expect(mounted.container.textContent).toContain('Cloudflare Containers');
    expect(mounted.container.textContent).not.toContain('AWS');

    selectSandbox(mounted.container, 'cloudflare-containers-standard-3');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandboxAllocation: 'cloudflare-containers-standard-3' })
    );
  });

  it('keeps a saved legacy sandbox displayed, disabled, and unchanged on submit', async () => {
    const mounted = render({
      initialData: { ...initialData(), sandboxAllocation: 'isolated-standard' },
    });

    const legacy = mounted.container.querySelector<HTMLButtonElement>(
      '[data-select-item="isolated-standard"]'
    );
    expect(legacy).not.toBeNull();
    expect(legacy).toHaveProperty('disabled', true);
    expect(legacy?.textContent).toContain('Dedicated Standard (legacy)');
    expect(legacy?.textContent).toContain('(unavailable)');
    expect(
      mounted.container
        .querySelector('[data-select-id="sandboxAllocation"]')
        ?.getAttribute('data-container-allocation')
    ).toBe('isolated-standard');
    expect(mounted.container.textContent).toContain('The saved sandbox is no longer offered.');

    submit(mounted.container);
    await act(async () => Promise.resolve());
    expectSubmittedSandboxAllocationToBeOmitted(mounted.onSubmit);
  });

  it('never offers legacy in create mode and cannot restore it after clearing an edit', async () => {
    const create = render({ mode: 'create' });
    expect(create.container.querySelector('[data-select-item="isolated-standard"]')).toBeNull();

    act(() => root?.unmount());
    const cleared = render({
      initialData: { ...initialData(), sandboxAllocation: 'isolated-standard' },
    });
    selectSandbox(cleared.container, 'automatic');
    submit(cleared.container);
    await act(async () => Promise.resolve());
    expect(cleared.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ sandboxAllocation: null })
    );
    expect(cleared.container.querySelector('[data-select-item="isolated-standard"]')).toBeNull();
  });

  it('notifies the parent when a repository is selected in create mode', () => {
    const onRepositoryChange = jest.fn<(repository: string) => void>();
    const mounted = render({ mode: 'create', onRepositoryChange });

    click(mounted.container, 'select-repository');
    expect(onRepositoryChange).toHaveBeenCalledWith('kilo/other');
  });
});

describe('TriggerForm environments', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function render(props: Partial<TriggerFormProps>) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const onSubmit = jest.fn<TriggerFormProps['onSubmit']>();
    onSubmit.mockResolvedValue(undefined);
    const allProps: TriggerFormProps = {
      mode: 'edit',
      initialData: initialData(),
      repositories: [],
      models,
      onSubmit,
      ...props,
    };
    act(() => root?.render(createElement(TriggerForm, allProps)));
    return { container: dom.container, onSubmit, allProps };
  }

  it('shows a saved selection and keeps an unchanged environment undefined in edit submissions', async () => {
    mockUseCloudAgentEnvironments.mockReturnValue(
      environmentsResult({ data: [githubEnvironment()] })
    );
    const mounted = render({
      initialData: { ...initialData(), environmentId },
    });

    const saved = mounted.container.querySelector(`[data-select-item="${environmentId}"]`);
    expect(saved).not.toBeNull();
    expect(saved?.textContent).toContain('Trigger environment');
    expect(mounted.container.textContent).toContain('Repositories: kilo/cloud');

    submit(mounted.container);
    await act(async () => Promise.resolve());
    expectSubmittedEnvironmentToBeUnchanged(mounted.onSubmit);
  });

  it('keeps an unavailable saved environment disabled and unchanged', async () => {
    const mounted = render({
      initialData: { ...initialData(), environmentId },
    });

    const saved = mounted.container.querySelector<HTMLButtonElement>(
      `[data-select-item="${environmentId}"]`
    );
    expect(saved).not.toBeNull();
    expect(saved).toHaveProperty('disabled', true);
    expect(saved?.textContent).toContain('Saved environment (unavailable)');
    expect(mounted.container.textContent).toContain(
      'The saved environment is no longer available for this repository.'
    );

    submit(mounted.container);
    await act(async () => Promise.resolve());
    expectSubmittedEnvironmentToBeUnchanged(mounted.onSubmit);
  });

  it('submits a changed environment and clears an existing selection to null', async () => {
    mockUseCloudAgentEnvironments.mockReturnValue(
      environmentsResult({
        data: [githubEnvironment(), githubEnvironment({ id: otherEnvironmentId, name: 'Other' })],
      })
    );
    const mounted = render({
      initialData: { ...initialData(), environmentId },
    });

    selectEnvironment(mounted.container, otherEnvironmentId);
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ environmentId: otherEnvironmentId })
    );

    selectEnvironment(mounted.container, 'automatic');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ environmentId: null })
    );
  });

  it('submits a selected environment and explicit no-environment value in create mode', async () => {
    mockUseCloudAgentEnvironments.mockReturnValue(
      environmentsResult({ data: [githubEnvironment()] })
    );
    const mounted = render({ mode: 'create' });

    selectEnvironment(mounted.container, environmentId);
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ environmentId }));

    selectEnvironment(mounted.container, 'automatic');
    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ environmentId: null })
    );
  });

  it('preserves the selected environment when the current repository is reselected', async () => {
    mockUseCloudAgentEnvironments.mockReturnValue(
      environmentsResult({ data: [githubEnvironment()] })
    );
    const mounted = render({ mode: 'create' });

    selectEnvironment(mounted.container, environmentId);
    click(mounted.container, 'reselect-repository');
    expect(
      mounted.container
        .querySelector('[data-select-id="environmentId"]')
        ?.getAttribute('data-container-allocation')
    ).toBe(environmentId);

    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(expect.objectContaining({ environmentId }));
  });

  it('clears the selected environment when the repository changes', async () => {
    mockUseCloudAgentEnvironments.mockReturnValue(
      environmentsResult({ data: [githubEnvironment()] })
    );
    const mounted = render({ mode: 'create' });

    selectEnvironment(mounted.container, environmentId);
    expect(mockUseCloudAgentEnvironments).toHaveBeenLastCalledWith({
      enabled: true,
      organizationId: undefined,
      repository: { platform: 'github', fullName: 'kilo/cloud' },
    });

    click(mounted.container, 'select-repository');
    expect(
      mounted.container
        .querySelector('[data-select-id="environmentId"]')
        ?.getAttribute('data-container-allocation')
    ).toBe('automatic');
    expect(mockUseCloudAgentEnvironments).toHaveBeenLastCalledWith({
      enabled: true,
      organizationId: undefined,
      repository: { platform: 'github', fullName: 'kilo/other' },
    });

    submit(mounted.container);
    await act(async () => Promise.resolve());
    expect(mounted.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ environmentId: null })
    );
  });

  it('queries environments without a repository', () => {
    render({ mode: 'create', initialData: { ...initialData(), githubRepo: '' } });

    expect(mockUseCloudAgentEnvironments).toHaveBeenLastCalledWith({
      enabled: true,
      organizationId: undefined,
      repository: undefined,
    });
  });

  it('queries organization scope independently of runAsCreator', () => {
    const mounted = render({ mode: 'create', organizationId: 'org-1' });

    expect(mockUseCloudAgentEnvironments).toHaveBeenLastCalledWith({
      enabled: true,
      organizationId: 'org-1',
      repository: { platform: 'github', fullName: 'kilo/cloud' },
    });

    click(mounted.container, 'test-creator');
    expect(mockUseCloudAgentEnvironments).toHaveBeenLastCalledWith({
      enabled: true,
      organizationId: 'org-1',
      repository: { platform: 'github', fullName: 'kilo/cloud' },
    });
  });

  it('shows the loading state and disables the environment select', () => {
    mockUseCloudAgentEnvironments.mockReturnValue(
      environmentsResult({ data: undefined, isLoading: true })
    );
    const mounted = render({});

    expect(mounted.container.textContent).toContain('Loading environments...');
    expect(
      mounted.container
        .querySelector('[data-select-id="environmentId"]')
        ?.getAttribute('data-disabled')
    ).toBe('true');
  });

  it('shows only Automatic when no environments match', () => {
    const mounted = render({});

    expect(mounted.container.textContent).toContain(
      'Automatic uses the matching environment when exactly one exists'
    );
    expect(mounted.container.querySelector('[data-select-item="automatic"]')).not.toBeNull();
    expect(mounted.container.querySelector(`[data-select-item="${environmentId}"]`)).toBeNull();
  });

  it('shows the load error and retries', () => {
    mockUseCloudAgentEnvironments.mockReturnValue(
      environmentsResult({ data: undefined, isError: true })
    );
    const mounted = render({});

    expect(mounted.container.textContent).toContain('Environments could not be loaded.');
    click(mounted.container, 'Retry environments');
    expect(environmentsRefetch).toHaveBeenCalledTimes(1);
  });

  it('lists every repository of a multi-repository environment', () => {
    mockUseCloudAgentEnvironments.mockReturnValue(
      environmentsResult({ data: [multiRepositoryEnvironment] })
    );
    const mounted = render({
      initialData: { ...initialData(), environmentId: multiRepositoryEnvironment.id },
    });

    expect(mounted.container.textContent).toContain('Repositories: kilo/cloud, kilo/api');
  });
});

describe('TriggerForm save and invoke', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function render(props: Partial<TriggerFormProps>) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const onSubmit = jest.fn<TriggerFormProps['onSubmit']>().mockResolvedValue(undefined);
    const onSaveAndInvoke = jest.fn<NonNullable<TriggerFormProps['onSaveAndInvoke']>>();
    onSaveAndInvoke.mockResolvedValue(undefined);
    act(() =>
      root?.render(
        createElement(TriggerForm, {
          mode: 'edit',
          initialData: initialData('high', 'scheduled'),
          repositories: [],
          models,
          onSubmit,
          onSaveAndInvoke,
          canSetSandboxAllocation: true,
          sandboxSelection: sandboxCapabilities(),
          ...props,
        })
      )
    );
    return { container: dom.container, onSubmit, onSaveAndInvoke };
  }

  it('blocks running with an unavailable saved environment but still allows saving', async () => {
    const mounted = render({
      initialData: { ...initialData('high', 'scheduled'), environmentId },
    });
    const invokeButton = Array.from(mounted.container.querySelectorAll('button')).find(
      button => button.textContent === 'Save and invoke now'
    );
    expect(invokeButton).toHaveProperty('disabled', true);
    click(mounted.container, 'Save and invoke now');
    await act(async () => Promise.resolve());
    expect(mounted.onSaveAndInvoke).not.toHaveBeenCalled();

    submit(mounted.container);
    await act(async () => Promise.resolve());
    expectSubmittedEnvironmentToBeUnchanged(mounted.onSubmit);
  });

  it.each(['automatic', otherEnvironmentId])(
    'allows running after replacing an unavailable environment with %s',
    async selection => {
      mockUseCloudAgentEnvironments.mockReturnValue(
        environmentsResult({ data: [githubEnvironment({ id: otherEnvironmentId })] })
      );
      const mounted = render({
        initialData: { ...initialData('high', 'scheduled'), environmentId },
      });

      selectEnvironment(mounted.container, selection);
      click(mounted.container, 'Save and invoke now');
      await act(async () => Promise.resolve());

      expect(mounted.onSaveAndInvoke).toHaveBeenCalledWith(
        expect.objectContaining({ environmentId: selection === 'automatic' ? null : selection })
      );
    }
  );

  it.each([{ isLoading: true }, { isError: true }])(
    'does not treat an unconfirmed environment as unavailable with %o',
    async state => {
      mockUseCloudAgentEnvironments.mockReturnValue(
        environmentsResult({ data: undefined, ...state })
      );
      const mounted = render({
        initialData: { ...initialData('high', 'scheduled'), environmentId },
      });

      click(mounted.container, 'Save and invoke now');
      await act(async () => Promise.resolve());

      expect(mounted.onSaveAndInvoke).toHaveBeenCalledTimes(1);
    }
  );

  it('uses current validated scheduled form data with the same omission mapping', async () => {
    const mounted = render({});
    const prompt = mounted.container.querySelector('#promptTemplate');
    if (prompt?.tagName !== 'TEXTAREA') {
      throw new Error('prompt field missing');
    }
    changeValue(prompt as HTMLTextAreaElement, 'Use the current prompt');
    click(mounted.container, 'none');
    selectSandbox(mounted.container, 'cloudflare-containers-standard-4');
    click(mounted.container, 'Save and invoke now');
    await act(async () => Promise.resolve());

    expect(mounted.onSaveAndInvoke).toHaveBeenCalledWith(
      expect.objectContaining({
        promptTemplate: 'Use the current prompt',
        variant: 'none',
        sandboxAllocation: 'cloudflare-containers-standard-4',
      })
    );
  });

  it('only exposes the action for active scheduled edits and blocks duplicate clicks', async () => {
    let resolveSaveAndInvoke: () => void = () => undefined;
    const pending = new Promise<void>(resolve => {
      resolveSaveAndInvoke = resolve;
    });
    const onSaveAndInvoke = jest.fn<NonNullable<TriggerFormProps['onSaveAndInvoke']>>();
    onSaveAndInvoke.mockReturnValue(pending);
    const mounted = render({ onSaveAndInvoke, initialData: initialData('high', 'scheduled') });
    const saveAndInvokeButton = Array.from(mounted.container.querySelectorAll('button')).find(
      button => button.textContent === 'Save and invoke now'
    );
    if (!saveAndInvokeButton) throw new Error('save and invoke button missing');
    act(() => {
      saveAndInvokeButton.click();
      saveAndInvokeButton.click();
    });
    expect(onSaveAndInvoke).toHaveBeenCalledTimes(1);
    await act(async () => resolveSaveAndInvoke());

    act(() => root?.unmount());
    const paused = render({
      initialData: { ...initialData('high', 'scheduled'), isActive: false },
    });
    const pausedButton = Array.from(paused.container.querySelectorAll('button')).find(
      button => button.textContent === 'Save and invoke now'
    );
    expect(pausedButton).toHaveProperty('disabled', true);

    act(() => root?.unmount());
    const webhook = render({ initialData: initialData('high', 'webhook') });
    expect(webhook.container.textContent).not.toContain('Save and invoke now');

    act(() => root?.unmount());
    const create = render({ mode: 'create', initialData: initialData('high', 'scheduled') });
    expect(create.container.textContent).not.toContain('Save and invoke now');
  });

  it('flushes a pending body schema edit and submits the latest valid schema', () => {
    const updatedSchema = {
      type: 'object',
      properties: { name: { type: 'string' } },
      required: ['name'],
      additionalProperties: false,
    };
    const mounted = render({
      initialData: { ...initialData('high', 'webhook'), bodySchema: { type: 'object' } },
    });
    const bodySchema = mounted.container.querySelector('#bodySchema');
    if (bodySchema?.tagName !== 'TEXTAREA') throw new Error('body schema field missing');

    changeValue(bodySchema as HTMLTextAreaElement, JSON.stringify(updatedSchema));
    submit(mounted.container);

    expect(mounted.onSubmit).toHaveBeenCalledTimes(1);
    expect(mounted.onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ bodySchema: updatedSchema })
    );
  });

  it('blocks submission when a pending body schema edit is invalid', () => {
    jest.mocked(toast.error).mockClear();
    const mounted = render({
      initialData: { ...initialData('high', 'webhook'), bodySchema: { type: 'object' } },
    });
    const bodySchema = mounted.container.querySelector('#bodySchema');
    if (bodySchema?.tagName !== 'TEXTAREA') throw new Error('body schema field missing');

    changeValue(bodySchema as HTMLTextAreaElement, '{ invalid');
    submit(mounted.container);

    expect(mounted.onSubmit).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith('Please fix form errors before submitting');
  });

  it('omits isActive when editing another field without toggling activation', () => {
    const { container, onSubmit } = render({ initialData: initialData('high') });
    const prompt = container.querySelector<HTMLTextAreaElement>('#promptTemplate');
    if (!prompt) throw new Error('prompt template missing');
    changeValue(prompt, 'Edited prompt');

    submit(container);

    const [submission] = onSubmit.mock.calls.at(-1) ?? [];
    if (!submission) throw new Error('form submission missing');
    expect(submission.isActive).toBeUndefined();
  });

  it.each([
    [true, false],
    [false, true],
  ])(
    'submits isActive when the toggle changes from %s to %s',
    (initialIsActive, toggledIsActive) => {
      const { container, onSubmit } = render({
        initialData: { ...initialData('high'), isActive: initialIsActive },
      });
      const toggle = container.querySelector<HTMLInputElement>('#isActive');
      if (!toggle) throw new Error('activation toggle missing');
      setCheckbox(toggle, toggledIsActive);

      submit(container);

      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ isActive: toggledIsActive }));
    }
  );
});

describe('TriggerForm webhook authentication', () => {
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
  });

  function render(props: Partial<TriggerFormProps>) {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const onSubmit = jest.fn<TriggerFormProps['onSubmit']>();
    onSubmit.mockResolvedValue(undefined);
    const allProps: TriggerFormProps = {
      mode: 'edit',
      initialData: initialData('high', 'webhook'),
      repositories: [],
      models,
      onSubmit,
      ...props,
    };
    act(() => root?.render(createElement(TriggerForm, allProps)));
    return { container: dom.container, onSubmit, allProps };
  }

  it('omits unchanged authentication in edit submissions', async () => {
    const unauthenticated = render({
      initialData: { ...initialData('high', 'webhook'), webhookAuthConfigured: false },
    });
    submit(unauthenticated.container);
    await act(async () => Promise.resolve());
    const [disabledSubmission] = unauthenticated.onSubmit.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(disabledSubmission as object, 'webhookAuth')).toBe(false);

    act(() => root?.unmount());
    const scheduled = render({
      initialData: {
        ...initialData('high', 'scheduled'),
        webhookAuthConfigured: true,
        webhookAuthHeader: 'x-webhook-secret',
      },
    });
    submit(scheduled.container);
    await act(async () => Promise.resolve());
    const [scheduledSubmission] = scheduled.onSubmit.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(scheduledSubmission as object, 'webhookAuth')).toBe(false);

    act(() => root?.unmount());
    const unchanged = render({
      initialData: {
        ...initialData('high', 'webhook'),
        webhookAuthConfigured: true,
        webhookAuthHeader: 'X-Webhook-Secret',
      },
    });
    submit(unchanged.container);
    await act(async () => Promise.resolve());
    const [unchangedSubmission] = unchanged.onSubmit.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(unchangedSubmission as object, 'webhookAuth')).toBe(false);
  });

  it('sends explicit disable only when authentication was configured', async () => {
    const configured = render({
      initialData: {
        ...initialData('high', 'webhook'),
        webhookAuthConfigured: true,
        webhookAuthHeader: 'x-webhook-secret',
      },
    });
    const toggle = configured.container.querySelector<HTMLInputElement>('#webhookAuthEnabled');
    if (!toggle) throw new Error('webhook auth toggle missing');
    setCheckbox(toggle, false);
    submit(configured.container);
    await act(async () => Promise.resolve());
    expect(configured.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ webhookAuth: { enabled: false } })
    );

    act(() => root?.unmount());
    const unconfigured = render({
      initialData: { ...initialData('high', 'webhook'), webhookAuthConfigured: false },
    });
    submit(unconfigured.container);
    await act(async () => Promise.resolve());
    const [submission] = unconfigured.onSubmit.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(submission as object, 'webhookAuth')).toBe(false);
  });

  it('emits enable, header change, and secret rotation updates', async () => {
    const unconfigured = render({
      initialData: { ...initialData('high', 'webhook'), webhookAuthConfigured: false },
    });
    const toggle = unconfigured.container.querySelector<HTMLInputElement>('#webhookAuthEnabled');
    if (!toggle) throw new Error('webhook auth toggle missing');
    setCheckbox(toggle, true);
    const headerInput =
      unconfigured.container.querySelector<HTMLInputElement>('#webhookAuthHeader');
    const secretInput =
      unconfigured.container.querySelector<HTMLInputElement>('#webhookAuthSecret');
    if (!headerInput || !secretInput) throw new Error('webhook auth inputs missing');
    changeValue(headerInput, 'x-new-header');
    changeValue(secretInput, '0123456789abcdef');
    submit(unconfigured.container);
    await act(async () => Promise.resolve());
    expect(unconfigured.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        webhookAuth: { enabled: true, header: 'x-new-header', secret: '0123456789abcdef' },
      })
    );

    act(() => root?.unmount());
    const configured = render({
      initialData: {
        ...initialData('high', 'webhook'),
        webhookAuthConfigured: true,
        webhookAuthHeader: 'x-webhook-secret',
      },
    });
    const configuredHeader =
      configured.container.querySelector<HTMLInputElement>('#webhookAuthHeader');
    if (!configuredHeader) throw new Error('webhook auth header missing');
    changeValue(configuredHeader, 'x-rotated-header');
    submit(configured.container);
    await act(async () => Promise.resolve());
    expect(configured.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        webhookAuth: { enabled: true, header: 'x-rotated-header' },
      })
    );

    act(() => root?.unmount());
    const rotated = render({
      initialData: {
        ...initialData('high', 'webhook'),
        webhookAuthConfigured: true,
        webhookAuthHeader: 'x-webhook-secret',
      },
    });
    const rotatedSecret = rotated.container.querySelector<HTMLInputElement>('#webhookAuthSecret');
    if (!rotatedSecret) throw new Error('webhook auth secret missing');
    changeValue(rotatedSecret, 'fedcba9876543210');
    submit(rotated.container);
    await act(async () => Promise.resolve());
    expect(rotated.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        webhookAuth: { enabled: true, header: 'x-webhook-secret', secret: 'fedcba9876543210' },
      })
    );
  });

  it('omits authentication after toggling off and back on or resetting changed edit data', async () => {
    const toggled = render({
      initialData: {
        ...initialData('high', 'webhook'),
        webhookAuthConfigured: true,
        webhookAuthHeader: 'x-webhook-secret',
      },
    });
    const toggle = toggled.container.querySelector<HTMLInputElement>('#webhookAuthEnabled');
    if (!toggle) throw new Error('webhook auth toggle missing');
    setCheckbox(toggle, false);
    setCheckbox(toggle, true);
    submit(toggled.container);
    await act(async () => Promise.resolve());
    const [toggledSubmission] = toggled.onSubmit.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(toggledSubmission as object, 'webhookAuth')).toBe(false);

    act(() => root?.unmount());
    const reset = render({
      initialData: { ...initialData('high', 'webhook'), webhookAuthConfigured: false },
    });
    act(() =>
      root?.render(
        createElement(TriggerForm, {
          ...reset.allProps,
          initialData: {
            ...initialData('high', 'webhook'),
            webhookAuthConfigured: true,
            webhookAuthHeader: 'x-webhook-secret',
          },
        })
      )
    );
    submit(reset.container);
    await act(async () => Promise.resolve());
    const [resetSubmission] = reset.onSubmit.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(resetSubmission as object, 'webhookAuth')).toBe(false);
  });

  it('omits authentication when a refetch clears configured auth', async () => {
    const form = render({
      initialData: {
        ...initialData('high', 'webhook'),
        webhookAuthConfigured: true,
        webhookAuthHeader: 'x-webhook-secret',
      },
    });
    act(() =>
      root?.render(
        createElement(TriggerForm, {
          ...form.allProps,
          initialData: { ...initialData('high', 'webhook'), webhookAuthConfigured: false },
        })
      )
    );
    submit(form.container);
    await act(async () => Promise.resolve());
    const [submission] = form.onSubmit.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(submission as object, 'webhookAuth')).toBe(false);
  });

  it('omits authentication when a refetch enables configured auth before the form state commits', async () => {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const onSubmit = jest.fn<TriggerFormProps['onSubmit']>();
    onSubmit.mockResolvedValue(undefined);
    const baseProps: TriggerFormProps = {
      mode: 'edit',
      initialData: { ...initialData('high', 'webhook'), webhookAuthConfigured: false },
      repositories: [],
      models,
      onSubmit,
    };
    let currentInitialData = baseProps.initialData;
    let submitOnNextCommit = false;
    function Probe() {
      React.useEffect(() => {
        if (!submitOnNextCommit) return;
        submitOnNextCommit = false;
        const formElement = dom.container.querySelector('form');
        if (!formElement) throw new Error('form not found');
        formElement.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }, [currentInitialData]);
      return createElement(TriggerForm, { ...baseProps, initialData: currentInitialData });
    }

    act(() => root?.render(createElement(Probe)));
    currentInitialData = {
      ...initialData('high', 'webhook'),
      webhookAuthConfigured: true,
      webhookAuthHeader: 'x-webhook-secret',
    };
    submitOnNextCommit = true;
    act(() => root?.render(createElement(Probe)));
    await act(async () => Promise.resolve());

    const [submission] = onSubmit.mock.calls.at(-1) ?? [];
    expect(Object.hasOwn(submission as object, 'webhookAuth')).toBe(false);
  });

  it('keeps create mode authentication updates', async () => {
    const enabled = render({
      mode: 'create',
      initialData: { ...initialData('high', 'webhook'), webhookAuthConfigured: false },
    });
    const toggle = enabled.container.querySelector<HTMLInputElement>('#webhookAuthEnabled');
    if (!toggle) throw new Error('webhook auth toggle missing');
    setCheckbox(toggle, true);
    const headerInput = enabled.container.querySelector<HTMLInputElement>('#webhookAuthHeader');
    const secretInput = enabled.container.querySelector<HTMLInputElement>('#webhookAuthSecret');
    if (!headerInput || !secretInput) throw new Error('webhook auth inputs missing');
    changeValue(headerInput, 'x-create-header');
    changeValue(secretInput, '0123456789abcdef');
    submit(enabled.container);
    await act(async () => Promise.resolve());
    expect(enabled.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        webhookAuth: {
          enabled: true,
          header: 'x-create-header',
          secret: '0123456789abcdef',
        },
      })
    );

    act(() => root?.unmount());
    const disabled = render({
      mode: 'create',
      initialData: { ...initialData('high', 'scheduled'), webhookAuthConfigured: false },
    });
    submit(disabled.container);
    await act(async () => Promise.resolve());
    expect(disabled.onSubmit).toHaveBeenLastCalledWith(
      expect.objectContaining({ webhookAuth: { enabled: false } })
    );
  });
});

describe('TriggerForm webhook URL copy accessibility', () => {
  const inboundUrl = 'https://example.com/api/webhooks/daily-report';
  let root: Root | undefined;
  let cleanup: (() => void) | undefined;
  let originalNavigator: PropertyDescriptor | undefined;

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanup?.();
    cleanup = undefined;
    jest.useRealTimers();
    if (originalNavigator) {
      Object.defineProperty(globalThis, 'navigator', originalNavigator);
    }
  });

  function installClipboard(writeText: jest.Mock<(url: string) => Promise<void>>) {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
  }

  function render() {
    const dom = installDom();
    cleanup = dom.cleanup;
    root = createRoot(dom.container);
    const onSubmit = jest.fn<TriggerFormProps['onSubmit']>();
    onSubmit.mockResolvedValue(undefined);
    const props: TriggerFormProps = {
      mode: 'edit',
      initialData: initialData('high', 'webhook'),
      repositories: [],
      models,
      inboundUrl,
      onSubmit,
    };
    act(() => root?.render(createElement(TriggerForm, props)));
    return { container: dom.container };
  }

  function getCopyButton(container: HTMLElement) {
    const button = container.querySelector<HTMLButtonElement>('button[title="Copy webhook URL"]');
    if (!button) throw new Error('webhook URL copy button missing');
    return button;
  }

  function getStatus(container: HTMLElement) {
    const status = container.querySelector<HTMLElement>('[role="status"]');
    if (!status) throw new Error('copy status live region missing');
    return status;
  }

  it('exposes an accessible name, decorative hidden icons, and a persistent polite status region', () => {
    const { container } = render();
    const button = getCopyButton(container);

    expect(button.getAttribute('type')).toBe('button');
    expect(button.getAttribute('aria-label')).toBe('Copy webhook URL');
    expect(button.disabled).toBe(false);
    expect(button.getAttribute('tabindex')).toBeNull();
    expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');

    const status = getStatus(container);
    expect(status.getAttribute('aria-live')).toBe('polite');
    expect(status.getAttribute('aria-atomic')).toBe('true');
    expect(status.textContent).toBe('');
  });

  it('announces a successful copy and resets after 2000ms', async () => {
    const writeText = jest.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);
    installClipboard(writeText);
    const { container } = render();
    const button = getCopyButton(container);

    await act(async () => {
      button.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith(inboundUrl);
    expect(button.getAttribute('aria-label')).toBe('Webhook URL copied');
    expect(button.getAttribute('title')).toBe('Webhook URL copied');
    expect(button.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(getStatus(container).textContent).toBe('Webhook URL copied to clipboard');

    act(() => {
      jest.advanceTimersByTime(2000);
    });

    expect(button.getAttribute('aria-label')).toBe('Copy webhook URL');
    expect(getStatus(container).textContent).toBe('');
  });

  it('does not show or announce copied state when the clipboard write fails', async () => {
    const writeText = jest
      .fn<(url: string) => Promise<void>>()
      .mockRejectedValue(new Error('clipboard unavailable'));
    installClipboard(writeText);
    jest.mocked(toast.error).mockClear();
    const { container } = render();
    const button = getCopyButton(container);

    await act(async () => {
      button.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(button.getAttribute('aria-label')).toBe('Copy webhook URL');
    expect(getStatus(container).textContent).toBe('');
    expect(toast.error).toHaveBeenCalledWith('Failed to copy URL');
    expect(jest.getTimerCount()).toBe(0);
  });

  it('clears a pending reset timer when a later copy fails and on unmount', async () => {
    const writeText = jest
      .fn<(url: string) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('clipboard unavailable'));
    installClipboard(writeText);
    const { container } = render();
    const button = getCopyButton(container);

    await act(async () => {
      button.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getStatus(container).textContent).toBe('Webhook URL copied to clipboard');

    await act(async () => {
      button.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(button.getAttribute('aria-label')).toBe('Copy webhook URL');
    expect(getStatus(container).textContent).toBe('');
    expect(jest.getTimerCount()).toBe(0);

    writeText.mockResolvedValueOnce(undefined);
    await act(async () => {
      button.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(jest.getTimerCount()).toBe(1);
    act(() => root?.unmount());
    root = undefined;
    expect(jest.getTimerCount()).toBe(0);
  });

  it('ignores stale overlapping copy outcomes and lets the latest copy own the timer', async () => {
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<void>((_resolve, reject) => {
      rejectFirst = reject;
    });
    const second = Promise.resolve();
    let resolveThird!: () => void;
    const third = new Promise<void>(resolve => {
      resolveThird = resolve;
    });
    const fourth = Promise.reject(new Error('clipboard unavailable'));
    fourth.catch(() => {});
    const writeText = jest
      .fn<(url: string) => Promise<void>>()
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second)
      .mockReturnValueOnce(third)
      .mockReturnValueOnce(fourth);
    installClipboard(writeText);
    const { container } = render();
    const button = getCopyButton(container);

    await act(async () => {
      button.click();
      button.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(2);
    expect(getStatus(container).textContent).toBe('Webhook URL copied to clipboard');
    expect(jest.getTimerCount()).toBe(1);

    await act(async () => {
      rejectFirst(new Error('stale clipboard failure'));
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getStatus(container).textContent).toBe('Webhook URL copied to clipboard');
    expect(jest.getTimerCount()).toBe(1);

    act(() => {
      jest.advanceTimersByTime(2000);
    });
    expect(getStatus(container).textContent).toBe('');

    await act(async () => {
      button.click();
      button.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(4);
    expect(button.getAttribute('aria-label')).toBe('Copy webhook URL');
    expect(jest.getTimerCount()).toBe(0);

    await act(async () => {
      resolveThird();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(button.getAttribute('aria-label')).toBe('Copy webhook URL');
    expect(getStatus(container).textContent).toBe('');
    expect(jest.getTimerCount()).toBe(0);
  });
});
