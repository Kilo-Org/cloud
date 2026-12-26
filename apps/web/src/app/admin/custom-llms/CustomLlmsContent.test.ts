import { createRequire } from 'node:module';
import React, { act, createElement, type ComponentProps } from 'react';

const mockMonacoEditor = jest.fn();
const mockUpsertMutateAsync = jest.fn<Promise<unknown>, [unknown]>();
let mockItems: Array<{ public_id: string; definition: Record<string, unknown> }> = [];

jest.mock('@monaco-editor/react', () => ({
  __esModule: true,
  default: (...args: unknown[]) => mockMonacoEditor(...args),
}));

jest.mock('@/app/admin/api/custom-llms/hooks', () => ({
  useCustomLlms: () => ({ data: { items: mockItems }, isLoading: false }),
  useProviderSlugs: () => ({ data: { existing: ['deepinfra'], byokOnly: [] } }),
  useUpsertCustomLlm: () => ({ mutateAsync: mockUpsertMutateAsync, isPending: false }),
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

jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: () => null,
  AlertDialogAction: () => null,
  AlertDialogCancel: () => null,
  AlertDialogContent: () => null,
  AlertDialogDescription: () => null,
  AlertDialogFooter: () => null,
  AlertDialogHeader: () => null,
  AlertDialogTitle: () => null,
}));

// Linkedom dispatches input events but does not emulate the browser change-event plugin.
jest.mock('@/components/ui/input', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Input: ({ onChange, ...props }: ComponentProps<'input'>) =>
      ReactActual.createElement('input', { ...props, onInput: onChange }),
  };
});
jest.mock('@/components/ui/textarea', () => {
  const ReactActual = jest.requireActual('react') as typeof React;
  return {
    Textarea: ({ onChange, ...props }: ComponentProps<'textarea'>) =>
      ReactActual.createElement('textarea', { ...props, onInput: onChange }),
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

async function withEditor(run: (container: HTMLElement) => Promise<void>) {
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
      await run(container);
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

function textareaByLabel(container: HTMLElement, label: string): HTMLTextAreaElement {
  const field = container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`);
  if (!field) throw new Error(`Missing textarea: ${label}`);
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
  mockMonacoEditor.mockReset();
  mockUpsertMutateAsync.mockReset().mockResolvedValue({});
  mockItems = [];
});

it('renders accessible JSON textareas without invoking the Monaco editor', async () => {
  await withEditor(async container => {
    await openCreateDialog(container);

    expect(mockMonacoEditor).not.toHaveBeenCalled();

    const credentials = textareaByLabel(container, 'Custom LLM credentials JSON');
    const definition = textareaByLabel(container, 'Custom LLM definition JSON');

    expect(credentials.id).toBe('custom-llm-credentials');
    expect(definition.id).toBe('custom-llm-definition');
    // Linkedom preserves attribute-name casing set by React, unlike browsers.
    expect(credentials.getAttribute('spellCheck')).toBe('false');
    expect(definition.getAttribute('spellCheck')).toBe('false');
    expect(credentials.getAttribute('autoComplete')).toBe('off');
    expect(credentials.getAttribute('autoCapitalize')).toBe('none');
    expect(credentials.getAttribute('data-1p-ignore')).toBe('true');
    expect(credentials.getAttribute('data-lpignore')).toBe('true');
    expect(credentials.getAttribute('data-form-type')).toBe('other');
    expect(credentials.className).toContain('h-40');
    expect(definition.className).toContain('h-[340px]');
    expect(container.querySelector('label[for="custom-llm-credentials"]')?.textContent).toBe(
      'Credentials (JSON)'
    );
    expect(container.querySelector('label[for="custom-llm-definition"]')?.textContent).toBe(
      'Definition (JSON)'
    );
  });
});

it('reports invalid JSON syntax and clears the error when the field changes', async () => {
  await withEditor(async container => {
    await openCreateDialog(container);
    const publicId = container.querySelector<HTMLInputElement>('input#public-id');
    const credentials = textareaByLabel(container, 'Custom LLM credentials JSON');
    const definition = textareaByLabel(container, 'Custom LLM definition JSON');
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
    const credentials = textareaByLabel(container, 'Custom LLM credentials JSON');
    const definition = textareaByLabel(container, 'Custom LLM definition JSON');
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

    expect(mockMonacoEditor).not.toHaveBeenCalled();
    const credentials = textareaByLabel(container, 'Custom LLM credentials JSON');
    const definition = textareaByLabel(container, 'Custom LLM definition JSON');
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
