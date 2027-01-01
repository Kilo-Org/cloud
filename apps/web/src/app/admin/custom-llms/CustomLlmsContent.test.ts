import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';
import type { EditorProps, OnChange } from '@monaco-editor/react';
import { checkDraftProviders } from './draft-providers';

const mockUpsertMutateAsync = jest.fn<Promise<unknown>, [unknown]>();
const mockUpsertReset = jest.fn();
let mockItems: Array<{ public_id: string; definition: Record<string, unknown> }> = [];
let mockProviderSlugs: { existing: string[]; byokOnly: string[] } = {
  existing: ['deepinfra'],
  byokOnly: [],
};
let mockViewerStatus = 'authenticated';
let mockKiloUserId: string | undefined = 'user-1';
let mockViewerAttempt = 'attempt-1';
let mockViewerSession = 'session-1';

jest.mock('@/components/monaco/monaco-react', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Editor: ({ value, onChange, height, defaultLanguage, options }: EditorProps) =>
      ReactActual.createElement('textarea', {
        value,
        onInput: (event: React.InputEvent<HTMLTextAreaElement>) =>
          onChange?.(event.currentTarget.value, {} as Parameters<OnChange>[1]),
        'aria-label': options?.ariaLabel,
        'data-height': height,
        'data-language': defaultLanguage,
        'data-word-suggestions': String(options?.suggest?.showWords ?? true),
      }),
  };
});

jest.mock('./draft-providers', () => {
  const actual = jest.requireActual<{ checkDraftProviders: typeof checkDraftProviders }>(
    './draft-providers'
  );
  return { ...actual, checkDraftProviders: jest.fn(actual.checkDraftProviders) };
});

jest.mock('@/app/admin/api/custom-llms/hooks', () => ({
  useCustomLlms: () => ({ data: { items: mockItems }, isLoading: false }),
  useProviderSlugs: () => ({ data: mockProviderSlugs }),
  useUpsertCustomLlm: () => ({
    mutateAsync: mockUpsertMutateAsync,
    reset: mockUpsertReset,
    isPending: false,
  }),
  useCopyCustomLlm: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeleteCustomLlm: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useSetCustomLlmEnabled: () => ({
    mutateAsync: jest.fn(),
    isPending: false,
    variables: undefined,
  }),
}));

jest.mock('sonner', () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

jest.mock('@/components/ui/dialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  return {
    Dialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
      open ? ReactActual.createElement(ReactActual.Fragment, null, children) : null,
    DialogContent: PassThrough,
    DialogHeader: PassThrough,
    DialogTitle: PassThrough,
    DialogDescription: PassThrough,
    DialogFooter: PassThrough,
    DialogClose: PassThrough,
  };
});

jest.mock('@/components/auth/UtsSessionProvider', () => ({
  useBrowserViewer: () => ({ status: mockViewerStatus, kiloUserId: mockKiloUserId }),
  useUtsBrowserStatus: () => ({
    viewerAttempt: mockViewerAttempt,
    viewerSession: mockViewerSession,
  }),
}));

jest.mock('@/components/ui/alert-dialog', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  const PassThrough = ({ children }: { children?: React.ReactNode }) =>
    ReactActual.createElement(ReactActual.Fragment, null, children);
  return {
    AlertDialog: ({ open, children }: { open?: boolean; children?: React.ReactNode }) =>
      open ? ReactActual.createElement(ReactActual.Fragment, null, children) : null,
    AlertDialogAction: PassThrough,
    AlertDialogCancel: PassThrough,
    AlertDialogContent: PassThrough,
    AlertDialogDescription: PassThrough,
    AlertDialogFooter: PassThrough,
    AlertDialogHeader: PassThrough,
    AlertDialogTitle: PassThrough,
  };
});

// Linkedom dispatches input events but does not emulate the browser change-event plugin.
jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
      ReactActual.createElement('input', { ...props, onInput: onChange }),
  };
});

const VALID_DEFINITION = {
  display_name: 'Test Model',
  context_length: 8192,
  max_completion_tokens: 1024,
  base_url: 'https://api.example.com/v1',
  disable_url_suffix: false,
  organization_ids: [],
  group_ids: [],
};

const PUBLIC_DEFINITION = {
  display_name: 'Test Model',
  context_length: 8192,
  max_completion_tokens: 1024,
  base_url: 'https://api.example.com/v1',
  disable_url_suffix: false,
  public: { inference_providers: ['deepinfra'], description: 'Public model' },
};

async function withEditor(
  run: (container: HTMLElement, rerender: () => Promise<void>) => Promise<void>
) {
  const requireHere = createRequire(__filename);
  const requireNext = createRequire(requireHere.resolve('next/package.json'));
  const { parseHTML } = requireNext('linkedom') as {
    parseHTML: (html: string) => { window: typeof globalThis; document: Document };
  };
  const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>');
  document.oninput = null;
  Object.defineProperty(window.HTMLTextAreaElement.prototype, 'defaultValue', {
    configurable: true,
    get(this: HTMLTextAreaElement) {
      return this.textContent;
    },
    set(this: HTMLTextAreaElement, value: string) {
      this.textContent = value;
    },
  });
  const globals = {
    window,
    document,
    React,
    HTMLElement: window.HTMLElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  try {
    // React DOM probes for input events when loaded, so install the test DOM first.
    const { createRoot } = await import('react-dom/client');
    const { CustomLlmsContent } = await import('./CustomLlmsContent');
    const container = document.getElementById('root');
    if (!container) throw new Error('Missing test root');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(CustomLlmsContent));
      });
      const rerender = async () => {
        await act(async () => {
          root.render(createElement(CustomLlmsContent));
        });
      };
      await run(container, rerender);
    } finally {
      await act(async () => root.unmount());
    }
  } finally {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

function setInput(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
}

function buttonByText(container: HTMLElement, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find(
    candidate => candidate.textContent === text
  );
  if (!button) throw new Error(`Missing button: ${text}`);
  return button;
}

function editorByLabel(container: HTMLElement, label: string): HTMLTextAreaElement {
  const field = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`);
  if (!field) throw new Error(`Missing editor: ${label}`);
  return field;
}

async function openCreateDialog(container: HTMLElement) {
  await act(async () => {
    buttonByText(container, 'Add Custom LLM').click();
  });
}

async function clickSave(container: HTMLElement) {
  await act(async () => {
    buttonByText(container, 'Save').click();
    for (let index = 0; index < 4; index++) await Promise.resolve();
  });
}

beforeEach(() => {
  mockUpsertMutateAsync.mockReset().mockResolvedValue({});
  mockUpsertReset.mockClear();
  mockItems = [];
  mockProviderSlugs = { existing: ['deepinfra'], byokOnly: [] };
  mockViewerStatus = 'authenticated';
  mockKiloUserId = 'user-1';
  mockViewerAttempt = 'attempt-1';
  mockViewerSession = 'session-1';
  (checkDraftProviders as jest.MockedFunction<typeof checkDraftProviders>).mockClear();
});

it('renders labelled Monaco JSON editors', async () => {
  await withEditor(async container => {
    await openCreateDialog(container);

    const credentials = editorByLabel(container, 'Custom LLM credentials JSON');
    const definition = editorByLabel(container, 'Custom LLM definition JSON');

    expect(credentials.getAttribute('data-language')).toBe('json');
    expect(definition.getAttribute('data-language')).toBe('json');
    expect(credentials.getAttribute('data-height')).toBe('160px');
    expect(definition.getAttribute('data-height')).toBe('340px');
    expect(definition.getAttribute('data-word-suggestions')).toBe('false');
  });
});

it('reports invalid JSON syntax and clears the error when the field changes', async () => {
  await withEditor(async container => {
    await openCreateDialog(container);
    const publicId = container.querySelector<HTMLInputElement>('input#public-id');
    const credentials = editorByLabel(container, 'Custom LLM credentials JSON');
    const definition = editorByLabel(container, 'Custom LLM definition JSON');
    if (!publicId) throw new Error('Missing public ID input');

    await act(async () => {
      setInput(publicId, 'acme/test-model');
      setInput(credentials, '{');
      setInput(definition, JSON.stringify(VALID_DEFINITION));
    });
    await clickSave(container);
    expect(container.textContent).toContain('Invalid credentials JSON syntax');
    expect(mockUpsertMutateAsync).not.toHaveBeenCalled();

    await act(async () => {
      setInput(credentials, JSON.stringify({ type: 'api_key', api_key: 'test-key' }));
      setInput(definition, '{');
    });
    expect(container.textContent).not.toContain('Invalid credentials JSON syntax');

    await clickSave(container);
    expect(container.textContent).toContain('Invalid definition JSON syntax');
    expect(mockUpsertMutateAsync).not.toHaveBeenCalled();

    await act(async () => {
      setInput(definition, JSON.stringify(VALID_DEFINITION));
    });
    expect(container.textContent).not.toContain('Invalid definition JSON syntax');
  });
});

it('submits parsed credentials and definition on Save', async () => {
  await withEditor(async container => {
    await openCreateDialog(container);
    const publicId = container.querySelector<HTMLInputElement>('input#public-id');
    const credentials = editorByLabel(container, 'Custom LLM credentials JSON');
    const definition = editorByLabel(container, 'Custom LLM definition JSON');
    if (!publicId) throw new Error('Missing public ID input');

    await act(async () => {
      setInput(publicId, '  acme/test-model  ');
      setInput(credentials, '{"type": "api_key", "api_key": "test-secret"}');
      setInput(definition, JSON.stringify(VALID_DEFINITION, null, 2));
    });
    await clickSave(container);

    expect(mockUpsertMutateAsync).toHaveBeenCalledTimes(1);
    expect(mockUpsertMutateAsync).toHaveBeenCalledWith({
      public_id: 'acme/test-model',
      definition: VALID_DEFINITION,
      credentials: { type: 'api_key', api_key: 'test-secret' },
    });
  });
});

it('does not check draft providers while the editor dialog is closed', async () => {
  const checkDraftProvidersMock = checkDraftProviders as jest.MockedFunction<
    typeof checkDraftProviders
  >;
  await withEditor(async (container, rerender) => {
    expect(container.querySelector('textarea[aria-label="Custom LLM definition JSON"]')).toBeNull();
    expect(checkDraftProvidersMock).not.toHaveBeenCalled();

    await rerender();
    expect(checkDraftProvidersMock).not.toHaveBeenCalled();

    await openCreateDialog(container);
    expect(checkDraftProvidersMock).toHaveBeenCalledTimes(1);
  });
  expect(checkDraftProvidersMock).toHaveBeenCalledTimes(1);
});

it('does not re-check draft providers for unrelated editor field changes while open', async () => {
  const checkDraftProvidersMock = checkDraftProviders as jest.MockedFunction<
    typeof checkDraftProviders
  >;
  await withEditor(async container => {
    await openCreateDialog(container);
    expect(checkDraftProvidersMock).toHaveBeenCalledTimes(1);

    const publicId = container.querySelector<HTMLInputElement>('input#public-id');
    if (!publicId) throw new Error('Missing public ID input');
    await act(async () => {
      setInput(publicId, 'acme/test-model');
    });
    expect(checkDraftProvidersMock).toHaveBeenCalledTimes(1);
  });
});

it('re-checks draft providers when the definition or provider slugs change', async () => {
  const checkDraftProvidersMock = checkDraftProviders as jest.MockedFunction<
    typeof checkDraftProviders
  >;
  await withEditor(async container => {
    await openCreateDialog(container);
    const definition = editorByLabel(container, 'Custom LLM definition JSON');
    const publicId = container.querySelector<HTMLInputElement>('input#public-id');
    if (!publicId) throw new Error('Missing public ID input');
    checkDraftProvidersMock.mockClear();

    const draft = { partner: { inference_provider: 'acme' } };
    await act(async () => {
      setInput(definition, JSON.stringify(draft));
    });
    expect(checkDraftProvidersMock).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('This provider does not exist');
    expect(container.textContent).toContain('acme');

    mockProviderSlugs = { existing: ['deepinfra', 'acme'], byokOnly: [] };
    await act(async () => {
      setInput(publicId, 'acme/test-model');
    });
    expect(checkDraftProvidersMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('This provider does not exist');

    mockProviderSlugs = { existing: ['deepinfra'], byokOnly: ['acme'] };
    await act(async () => {
      setInput(publicId, 'acme/other-model');
    });
    expect(checkDraftProvidersMock).toHaveBeenCalledTimes(3);
    expect(container.textContent).toContain('Custom LLMs cannot use BYOK-only providers');
  });
});

it('retires credential drafts and staged public confirmation on peer-tab sign-out', async () => {
  await withEditor(async container => {
    await openCreateDialog(container);
    const publicId = container.querySelector<HTMLInputElement>('input#public-id');
    const credentials = editorByLabel(container, 'Custom LLM credentials JSON');
    const definition = editorByLabel(container, 'Custom LLM definition JSON');
    if (!publicId) throw new Error('Missing public ID input');

    await act(async () => {
      setInput(publicId, 'acme/test-model');
      setInput(credentials, '{"type": "api_key", "api_key": "secret-key"}');
      setInput(definition, JSON.stringify(PUBLIC_DEFINITION));
    });
    await clickSave(container);
    expect(container.textContent).toContain('Make this custom LLM public?');
    expect(mockUpsertMutateAsync).not.toHaveBeenCalled();
    mockUpsertReset.mockClear();

    await act(async () => {
      const event = new Event('storage');
      Object.defineProperty(event, 'key', { value: 'nextauth.message' });
      Object.defineProperty(event, 'newValue', {
        value: JSON.stringify({ event: 'session', data: { trigger: 'signout' } }),
      });
      window.dispatchEvent(event);
    });

    expect(
      container.querySelector('textarea[aria-label="Custom LLM credentials JSON"]')
    ).toBeNull();
    expect(container.textContent).not.toContain('secret-key');
    expect(container.textContent).not.toContain('Make this custom LLM public?');
    expect(mockUpsertReset).toHaveBeenCalledTimes(1);
  });
});

it('retires credential drafts and staged public confirmation when the viewer changes', async () => {
  await withEditor(async (container, rerender) => {
    await openCreateDialog(container);
    const publicId = container.querySelector<HTMLInputElement>('input#public-id');
    const credentials = editorByLabel(container, 'Custom LLM credentials JSON');
    const definition = editorByLabel(container, 'Custom LLM definition JSON');
    if (!publicId) throw new Error('Missing public ID input');

    await act(async () => {
      setInput(publicId, 'acme/test-model');
      setInput(credentials, '{"type": "api_key", "api_key": "secret-key"}');
      setInput(definition, JSON.stringify(PUBLIC_DEFINITION));
    });
    await clickSave(container);
    expect(container.textContent).toContain('Make this custom LLM public?');
    mockUpsertReset.mockClear();

    mockKiloUserId = 'user-2';
    mockViewerAttempt = 'attempt-2';
    mockViewerSession = 'session-2';
    await rerender();

    expect(
      container.querySelector('textarea[aria-label="Custom LLM credentials JSON"]')
    ).toBeNull();
    expect(container.textContent).not.toContain('secret-key');
    expect(container.textContent).not.toContain('Make this custom LLM public?');
    expect(mockUpsertReset).toHaveBeenCalledTimes(1);
  });
});

it('keeps blank credentials optional when editing an existing custom LLM', async () => {
  mockItems = [{ public_id: 'acme/existing', definition: VALID_DEFINITION }];

  await withEditor(async container => {
    const editButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Edit acme/existing"]'
    );
    if (!editButton) throw new Error('Missing edit button');
    await act(async () => {
      editButton.click();
    });

    const credentials = editorByLabel(container, 'Custom LLM credentials JSON');
    const definition = editorByLabel(container, 'Custom LLM definition JSON');
    expect(credentials.value).toBe('');

    const updatedDefinition = { ...VALID_DEFINITION, display_name: 'Updated Model' };
    await act(async () => {
      setInput(definition, JSON.stringify(updatedDefinition));
    });
    await clickSave(container);

    expect(mockUpsertMutateAsync).toHaveBeenCalledWith({
      public_id: 'acme/existing',
      definition: updatedDefinition,
      credentials: undefined,
    });
  });
});
